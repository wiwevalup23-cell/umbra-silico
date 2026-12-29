use serde::Deserialize;
use serde_json::Value as JsonValue;
use tauri::{LogicalSize, Manager, State, WebviewWindow};
use tauri_plugin_sql::{DbInstances, DbPool};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlTransactionStatement {
    query: String,
    #[serde(default)]
    bind_values: Vec<JsonValue>,
}

#[tauri::command]
async fn execute_sqlite_transaction(
    db_instances: State<'_, DbInstances>,
    db: String,
    statements: Vec<SqlTransactionStatement>,
) -> Result<(), String> {
    let instances = db_instances.0.read().await;
    let db_pool = instances
        .get(&db)
        .ok_or_else(|| format!("Database not loaded: {db}"))?;
    let DbPool::Sqlite(pool) = db_pool;
    let mut transaction = pool.begin().await.map_err(|error| error.to_string())?;

    for statement in statements {
        let mut query = sqlx::query(&statement.query);

        for value in statement.bind_values {
            if value.is_null() {
                query = query.bind(None::<JsonValue>);
            } else if let Some(value) = value.as_str() {
                query = query.bind(value.to_owned());
            } else if let Some(value) = value.as_i64() {
                query = query.bind(value);
            } else if let Some(value) = value.as_f64() {
                query = query.bind(value);
            } else {
                query = query.bind(value);
            }
        }

        query
            .execute(&mut *transaction)
            .await
            .map_err(|error| error.to_string())?;
    }

    transaction
        .commit()
        .await
        .map_err(|error| error.to_string())
}

/// WebKitGTK 2.52 aborts the web process when the caret moves inside
/// non-Latin-1 text (any Cyrillic note) while an AT-SPI client such as Orca
/// is listening: `AccessibilityObjectAtspi::selectionChanged` indexes its
/// UTF-16 → UTF-8 offset table without a bounds check. An empty bus address
/// keeps the page off the accessibility bus. `UMBRA_SILICO_A11Y=1` opts back in.
#[cfg(target_os = "linux")]
fn keep_webkit_off_accessibility_bus() {
    if std::env::var_os("WEBKIT_A11Y_BUS_ADDRESS").is_none()
        && std::env::var_os("UMBRA_SILICO_A11Y").is_none()
    {
        std::env::set_var("WEBKIT_A11Y_BUS_ADDRESS", "");
    }
}

/// wry leaves a dead web view blank, so a crashed page reloads from the
/// database instead. A crash within 10 s of the last reload is left alone
/// to avoid a crash-reload loop.
#[cfg(target_os = "linux")]
fn reload_after_web_process_crash(window: &WebviewWindow) -> tauri::Result<()> {
    use std::cell::Cell;
    use std::time::{Duration, Instant};
    use webkit2gtk::WebViewExt;

    window.with_webview(|webview| {
        let last_reload = Cell::new(None::<Instant>);
        webview
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                let recently = last_reload
                    .get()
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(10));
                eprintln!("Umbra Silico: web process terminated ({reason:?})");
                if !recently {
                    last_reload.set(Some(Instant::now()));
                    view.reload();
                }
            });
    })
}

/// The configured 1200×820 window is taller than a 1920×1080 laptop panel at
/// 125 % (1536×864 logical, minus the top bar), which pushed the bottom of the
/// library and the editor off screen.
fn fit_window_to_monitor(window: &WebviewWindow) -> tauri::Result<()> {
    const MARGIN: f64 = 96.0;

    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let screen = monitor.size().to_logical::<f64>(monitor.scale_factor());
    let size = window.inner_size()?.to_logical::<f64>(window.scale_factor()?);
    let width = size.width.min(screen.width - MARGIN);
    let height = size.height.min(screen.height - MARGIN);

    if width < size.width || height < size.height {
        window.set_size(LogicalSize::new(width, height))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    keep_webkit_off_accessibility_bus();

    let builder = tauri::Builder::default();

    // A second launch raises the open window instead of starting another
    // instance on the same SQLite database.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    builder
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![execute_sqlite_transaction])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = fit_window_to_monitor(&window) {
                    eprintln!("Umbra Silico: could not fit the window: {error}");
                }
                #[cfg(target_os = "linux")]
                if let Err(error) = reload_after_web_process_crash(&window) {
                    eprintln!("Umbra Silico: could not watch the web process: {error}");
                }
                window.show()?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Umbra Silico");
}
