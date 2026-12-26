# Отчёт Gemini Neon · Umbra Silico, этап 1.1 (N1–N3)

- **Ветка:** `codex/stage1.1-neon`
- **Рабочая копия:** `$HOME/.codex/worktrees/umbra-stage1.1-neon/umbra silico`
- **Базовый SHA (`codex/stage1.1-base`):** `4f63e7ef1618184487e84aa4a6f68ba3966928e9`
- **Коммиты кода:**
  - `b085c8ec3254e8909d14bd99616f370a6a56d62c` (`b085c8e`) — `fix(editor): stop autosave retries on close and protect unsaved drafts` (N1)
  - `15a3f3d57a0813804681c69d578bd11a18975bac` (`15a3f3d`) — `fix(pwa): deduplicate Workbox precache via globIgnores without dropping assets` (N2)
  - `047c8b46280041cbcf7489cd12c40ccb0ec5ae60` (`047c8b4`) — `test(pwa): verify unaltered service worker offline lifecycle and subpath builds` (N3)

---

## 1. Исходное воспроизведение (до правок на `4f63e7e`)

1. **N1 (автосохранение и размонтирование редактора):**
   - В `src/test/stage1-1-neon.test.tsx` до правок воспроизведены два отказа:
     - При переключении с заметки A на заметку B и отказе финального `flush()` старый размонтированный `NoteEditor` оставлял активные таймеры (`debounced-autosave.ts` бесконечно взводил `armTimer(retryDelayMs)` в `catch`).
     - В связке с реальным `DefaultNoteRepository` (Dexie) при ошибке записи → блокировке заметки (`lockNote`, размонтирование редактора) → последующей разблокировке (`unlockNoteForSession`) старый таймер оставался активным и получал возможность перезаписать новую сессию устаревшим черновиком.
   - При переходе на другую заметку, домой, в корзину, папку или к блокировке `App.tsx` немедленно размонтировал `EditorShell` до завершения сохранения; при отказе финальной записи пользователь терял правку без предупреждения.
2. **N2 (конфликт precache PWA):**
   - На исходной сборке `4f63e7e` файл `dist/sw.js` содержал **140 записей на 113 уникальных URL** (`6 737.55 KiB`), включая **27 дублей**, из которых **9 пар имели конфликтующие ревизии** (`null` от `globPatterns` против MD5-ревизии от `includeAssets`): `assets/player-bg.webp`, `assets/mac-hello-1984.svg`, `assets/fons/canvas.png`, `assets/fons/canvas1.png` и пять `assets/fons/*.webp`. Тест `src/test/stage1-1-pwa.test.ts` упал на базе с перечислением всех 9 конфликтов.

---

## 2. Выполненные изменения

### N1 · Безопасное завершение автосохранения и защита несохранённой правки
- **Файлы:** `apps/app/src/ui/editor/debounced-autosave.ts`, `apps/app/src/ui/editor/NoteEditor.tsx`, `apps/app/src/ui/editor/EditorShell.tsx`, `apps/app/src/ui/editor/index.ts`, `apps/app/src/app/App.tsx`, `apps/app/src/app/WorkspaceDialogs.tsx`, `apps/app/src/shared/i18n/en.ts`, `apps/app/src/shared/i18n/ru.ts`, `apps/app/src/test/editor-autosave.test.ts`, `apps/app/src/test/stage1-1-neon.test.tsx`.
- **Жизненный цикл `createDebouncedAutosave`:**
  - Добавлены `activate()`, `close(): Promise<boolean>`, `flushNow(): Promise<boolean>`, `getStatus()` и счётчик `generation` для безопасного `cancel()` поверх уже идущей записи.
  - Пока редактор открыт (`!closed`), сохранены прежние повторы с backoff (`800 мс → 30 с`), обновление статуса и дозапись правок, сделанных во время активного сохранения.
  - После `close()` таймеры очищаются, новые `schedule()` игнорируются, выполняется не более одной финальной попытки (включая дозапись правки, попавшей до `close()` при успехе текущей), а при ошибке `armTimer` **не взводится**, черновик освобождается из памяти и вызывается `onError(error, { closed: true, value })`.
  - В `NoteEditor` эффект жизненного цикла вызывает `activate()` на монтировании и `close()` в cleanup, поэтому проход `StrictMode` (mount → cleanup → remount) сохраняет автоповторы открытого редактора, а реальное закрытие/размонтирование останавливает все таймеры.
  - Автосохранения и сброс `lastWrittenRevisionRef`/содержимого дополнительно привязаны к `note.id`, а колбэки `useEditor` и `insertImageFiles` читают актуальные ref-ссылки — корректно работает и стандартный `EditorShell` (`key={note.id}`), и прямая смена `note.id` без `key`.
- **Защита последней правки до размонтирования (`App.tsx`, `WorkspaceDialogs.tsx`):**
  - В `EditorShellApi` добавлены `hasPendingChanges()`, `flushPendingChanges()` и `discardPendingChanges()` (контракты `onChangeDocument(noteId, document): Promise<number>` и `onChangeTitle(noteId, title): Promise<number>` не изменены).
  - Переходы в `App.tsx` (смена заметки, главная, корзина, выбор папки, создание заметки, открытие закрытой заметки, блокировка активной заметки, удаление активной заметки в корзину, открытие истории) сначала вызывают `flushPendingChanges()` при наличии несохранённой правки. При отказе редактор **не закрывается**, черновик остаётся в памяти, а `WorkspaceDialogs` показывает локализованный (RU/EN) диалог с вариантами: **Остаться**, **Повторить сохранение** (фокус по умолчанию) и **Уйти без сохранения** (с отменой отложенных записей).
  - Внутри открытого `NoteEditor` при `autosaveState === 'error'` показывается заметное предупреждение `role="alert"` с кнопкой повтора, а на `beforeunload` срабатывает стандартное предупреждение браузера. При неожиданном размонтировании (например, внешняя блокировка/удаление) выводится уведомление без вывода содержимого заметки.
  - **Приватность закрытых заметок:** несохранённый черновик никуда не пишется в `localStorage`/`sessionStorage`/IndexedDB; проверено тестом, что открытый текст закрытой заметки не попадает в Web Storage и бэкап, а после `lockNote` → `unlockNoteForSession` закрытый редактор не вмешивается в новую сессию.

### N2 · Устранение конфликта precache PWA без потери ресурсов
- **Файлы:** `apps/app/vite.config.ts`, `apps/app/src/test/stage1-1-pwa.test.ts`.
- В `workbox.globIgnores` добавлены пути из `includeAssets` (`favicon.svg`, `manifest.webmanifest`, `assets/fons/*`, `assets/mac-hello-1984.svg`, `assets/player-bg.webp`, `fonts/*`, `icons/*`) вместе со служебными исключениями (`**/node_modules/**/*`, `sw.js`, `workbox-*.js`), при этом `includeAssets` сохранён целиком.
- Итог на production-сборке: **`113` записей на `113` уникальных URL (`4 138.79 KiB`)**, **0 дублей**, **0 конфликтующих ревизий**, сохранены все **6 JPG-фонов** в `assets/fons/*.jpg`, все шрифты, иконки, `manifest.webmanifest`, `favicon.svg`, ленивые чанки редактора/чата и CSS/шрифты KaTeX; `sw.js` и `workbox-*.js` в precache не попадают.
- Тест `src/test/stage1-1-pwa.test.ts` автоматически собирает во временных каталогах как корневой вариант (`/`), так и вариант с `VITE_BASE_PATH=/umbra/`, проверяет чистоту precache и отсутствие TipTap/ProseMirror/KaTeX CSS в начальном статическом графе импортов.

### N3 · Проверка реального неизменённого `dist/sw.js` в Chromium
- **Файлы:** `apps/app/scripts/stage1-1-pwa.mjs` (новый), `apps/app/scripts/stage1-neon.mjs`.
- Из `scripts/stage1-neon.mjs` полностью удалён обход конфликта (`deduplicateSw` / `deduplicateSwText` / `deduplicatedSwOffline`) и жёсткий путь конкретного пользователя к Python; теперь используется `PLAYWRIGHT_PYTHON || PYTHON || 'python3'`, а конфликт ревизий или пустой кэш ломают проверку ошибкой.
- Новый стенд `scripts/stage1-1-pwa.mjs` (порт по умолчанию `5185`, без подмены `sw.js` и без опоры на один `ready`) проверяет на неизменённом `dist/sw.js`:
  1. **Аудит манифестов и графа импортов** для трёх реальных сборок: корневой Build 1 (`113/113`, 0 дублей, 0 конфликтов, 6 JPG), корневой Build 2 с изменённым `index.html` (`indexRevision`: `b44b9f7c…` → `93a3c1d2…`) и subpath-сборки `VITE_BASE_PATH=/umbra/` (`navigateFallback: "/umbra/index.html"`).
  2. **Чистая установка (RU) + «сначала редактор → офлайн → чат»:** в Cache Storage реально записано `113` записей (`workbox-precache-v2`), `pwaRegistered="true"`, `pwaOfflineReady="true"`; импортирована PNG-картинка и формула `$$E=mc^2$$`; при `set_offline(True)` после перезагрузки работают заметка, формула (`mathmlPosition: "absolute"`, `KaTeX_Main`, `KaTeX_Math`), импортированная картинка (`naturalWidth > 0`), fetch фонового JPG (`status: 200`, `11 883 Б`) и открытие нового чата с формулой офлайн.
  3. **Чистая установка (EN) + «сначала чат → офлайн → редактор»:** до открытия `katexRulesBeforeOpen = 1`; прямой запуск чата, перезагрузка офлайн и последующее создание заметки в редакторе с формулой работают без ошибок.
  4. **Узкий экран (`390×844`) в RU и EN:** `.sn-tab-bar`, `Ctrl+K` / `Escape`, создание заметки с формулой, офлайн-перезагрузка и переход из списка в редактор.
  5. **Обновление между двумя сборками на одном origin (`127.0.0.1:5185`):** Build 1 → горячая замена корня на Build 2 → `reg.update()` с автоматическим `autoUpdate`-обновлением SW и заменой ревизии `index.html` в кэше (`113` записей) → офлайн-перезагрузка отдаёт Build 2 (`meta[name="x-umbra-build"]="v2-update-check"`, `navigator.onLine === false`).
  6. **`VITE_BASE_PATH=/umbra/`:** регистрация `http://127.0.0.1:5185/umbra/sw.js` со scope `/umbra/`, `113` записей в кэше, 0 ответов `4xx/5xx`, офлайн-перезагрузка `/umbra/` с формулой, шрифтами KaTeX и эмблемой (`naturalWidth > 0`).

---

## 3. Команды и результаты проверок

Среда: Node `v24.13.1`, Vite `8.1.3`, Chromium `131.0.6778.33` (через Python Playwright из `python3`), порт `5185`, синтетические данные и изолированные временные профили.

| Проверка | Команда | Результат |
|---|---|---|
| Границы этапа | `python3 papers/stage-1.1/check_scope.py neon` | PASS (14 файлов кода/тестов + отчёт = 15; все в `scope:neon`) |
| Whitespace/diff | `git diff --check 4f63e7e HEAD` и `git diff --cached --check` | PASS (0 замечаний) |
| TypeScript | `npm run check` | PASS (0 ошибок) |
| Линтеры и границы | `npm run lint` (`oxlint && eslint .`) | PASS (0 ошибок, 0 предупреждений, 307 файлов) |
| Профильные тесты N1–N3 | `npm run test:run -- --maxWorkers=2 editor-autosave editor-incoming-document editor-audit-regressions editor-save-payload pwa-readiness stage1-neon stage1-1-neon stage1-1-pwa` | PASS (9/9 файлов, 65/65 тестов) |
| Полный набор тестов | `npm run test:run -- --maxWorkers=2` | PASS (69/69 файлов, 562/562 тестов) |
| Production-сборка | `npm run build` | PASS (788 мс, `dist/sw.js`: 113 записей, 0 конфликтов) |
| Браузерная проверка N3 | `node scripts/stage1-1-pwa.mjs --port 5185` | PASS (все 5 сценариев + 3 аудита сборок) |
| Обновлённый стенд этапа 1 | `node scripts/stage1-neon.mjs --port 5185 --skip-build --verify-n3` | PASS (`realDistPwaOffline`: 113 записей, редактор и чат офлайн) |

---

## 4. Ограничения, пропуски и риски

- **Пропущено по правилам этапа:** нативный запуск Tauri/WebKitGTK, боевой Supabase, реальные заметки и бэкапы не использовались.
- **Браузерная зависимость стенда:** `scripts/stage1-1-pwa.mjs` и `scripts/stage1-neon.mjs` запускают Chromium через Python Playwright (`PLAYWRIGHT_PYTHON` / `PYTHON` / `python3`), так как `playwright` не входит в `package.json` (зависимости не менялись).
- **Закрытие вкладки/окна (`beforeunload`):** браузер показывает подтверждение при наличии несохранённой правки, но мгновенное аварийное завершение процесса до окончания асинхронной записи в IndexedDB/SQLite по-прежнему может оборвать сохранение.
- **Контракты и совместимость с Codex:** сигнатуры `onChangeTitle(noteId, title): Promise<number>`, `onChangeDocument(noteId, document): Promise<number>` и `syncViewModel.refreshPendingOperations()` сохранены; слой данных и синхронизация не затрагивались.
- **Предупреждения сборки (исходные):** остались прежние предупреждения Vite о размере чанков `>500 kB`, одновременном статическом/динамическом импорте `BackupPanel` и возрасте `caniuse-lite`.

---

## 5. Откат и вопросы для ревью Codex

- **Выборочный откат по задачам (в отдельной ветке):**
  - `git revert 047c8b4` (N3 — скрипты браузерной проверки)
  - `git revert 15a3f3d` (N2 — `vite.config.ts` и тест precache)
  - `git revert b085c8e` (N1 — завершение автосохранения и диалог защиты черновика)
- **Вопросы для перекрёстного ревью Codex:**
  1. Проверь взаимодействие `runWithSavedEditor` в `App.tsx` и `close()` в `debounced-autosave.ts` со сценариями `C1` (запоздалое подтверждение сервера и параллельное редактирование/блокировка), чтобы исключить ложное срабатывание диалога несохранённых правок при нормальной синхронизации.
  2. Проверь в `vite.config.ts` полноту `workbox.globIgnores` относительно `includeAssets` (все 113 уникальных ресурсов, включая 6 JPG-фонов в `assets/fons/*`).
