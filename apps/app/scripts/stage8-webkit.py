"""Linux smoke test. Run with /usr/bin/python3 after a local-only build in apps/app."""
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time

# Only the scratch copy gets this UI driver. A second message proves the first
# one was durably stored and rendered again after a full page reload.
DRIVER = r"""
(async () => {
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const get = async selector => {
    for (let i=0; i<120; i++) {
      const node = document.querySelector(selector)
      if (node) return node
      await wait(100)
    }
    throw Error(selector)
  }
  const send = async (text) => {
    const field = await get('.sn-chat-composer .ProseMirror')
    field.focus()
    document.execCommand('insertText', false, text)
    ;(await get('.sn-chat-composer__send:not(:disabled)')).click()
    for (let i=0; i<100; i++) {
      if ([...document.querySelectorAll('[data-message-id]')].some(n=>n.innerText.includes(text))) return
      await wait(100)
    }
    throw Error('missing message')
  }
  await get('.sn-note-list-shell')
  if (!sessionStorage.getItem('stage8')) {
    ;(await get('.sn-empty-actions button:nth-child(2)')).click()
    ;(await get('button[data-template="chat"]')).click()
    await send('Синтетика 1')
    sessionStorage.setItem('stage8', 'reload')
    location.reload()
  } else {
    ;(await get('.sn-note-card')).click()
    const first = await get('[data-message-id]')
    if (!first.innerText.includes('Синтетика 1')) throw Error('reload')
    await send('Синтетика 2')
    document.title='STAGE8_OK'
    // Close the isolated desktop window through Tauri. Let the external
    // verifier finish its read before the UI process leaves its main loop.
    if (window.__TAURI_INTERNALS__) {
      await wait(2500)
      await window.__TAURI_INTERNALS__.invoke('plugin:window|close', {label:'main'})
    }
  }
})().catch(e=>{document.title='STAGE8_FAIL '+String(e);console.error(e)})
"""


def browser(dist):
    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('WebKit2', '4.1')
    from gi.repository import Gtk, GLib, WebKit2
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread
    class Local(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(Local, directory=dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        view = WebKit2.WebView.new_with_context(WebKit2.WebContext.new_ephemeral())
        window = Gtk.Window()
        window.set_default_size(1200, 800)
        window.add(view)
        window.show_all()
        def title_changed(webview, _):
            if (webview.get_title() or '').startswith('STAGE8_'):
                Gtk.main_quit()
        view.connect('notify::title', title_changed)
        view.load_uri(f'http://127.0.0.1:{server.server_port}/')
        GLib.timeout_add_seconds(50, Gtk.main_quit)
        Gtk.main()
        server.shutdown()
        assert view.get_title() == 'STAGE8_OK', view.get_title()
        print(json.dumps({'engine': 'WebKitGTK', 'reloaded': True, 'sent': 2}))


def web_processes(pid):
    # Follow descendants of this test application only. Hold pidfds across
    # closing the window so a recycled PID cannot affect the result.
    pending, visited, processes = [pid], set(), []
    while pending:
        child = pending.pop()
        if child in visited:
            continue
        visited.add(child)
        path = Path('/proc') / str(child)
        try:
            if (path / 'comm').read_text().strip().startswith('WebKitWebProces'):
                processes.append(os.pidfd_open(child))
            for children in (path / 'task').glob('*/children'):
                pending.extend(map(int, children.read_text().split()))
        except (FileNotFoundError, ProcessLookupError):
            continue
    return processes


def desktop(binary):
    # Never look outside the newly allocated XDG root.
    with subprocess.Popen([binary]) as app:
        snapshot = None
        try:
            for _ in range(110):
                if app.poll() is not None:
                    raise RuntimeError(f'Unexpected exit {app.returncode}')
                time.sleep(0.5)
                paths = list(Path(os.environ['XDG_CONFIG_HOME']).rglob('silicon-nostalgia.db'))
                if len(paths) != 1:
                    continue
                try:
                    with sqlite3.connect(paths[0].as_uri() + '?mode=ro', uri=True) as db:
                        snapshot = db.execute('select count(*),sum(refs) from chat_pages').fetchone()
                        data = db.execute("""select data, refs from chat_pages where
                            id = (select json_extract(document, '$.ids[0]') from notes limit 1)""").fetchone()
                        if data and 'Синтетика 2' in data[0]:
                            assert 'Синтетика 1' in data[0] and len(json.loads(data[0])) == 2
                            assert data[1] == 2 and snapshot == (2, 3), snapshot
                            assert db.execute('pragma integrity_check').fetchone() == ('ok',)
                            # Keep D-Bus, Xvfb and the private XDG tree alive
                            # until the web process has finished shutting down.
                            import select
                            handles = web_processes(app.pid)
                            try:
                                if not handles:
                                    raise RuntimeError('No test WebKit child to verify')
                                if app.wait(timeout=18) != 0:
                                    raise RuntimeError('Unclean Tauri shutdown')
                                for fd in handles:
                                    if not select.select([fd], [], [], 6)[0]:
                                        # Never leave a stuck renderer to trip WebKit's
                                        # crash watchdog. This descriptor belongs to
                                        # our test window, never a desktop application.
                                        try:
                                            signal.pidfd_send_signal(fd, signal.SIGTERM)
                                        except ProcessLookupError:
                                            pass
                                        raise RuntimeError('WebKit outlived the test window')
                            finally:
                                for fd in handles:
                                    os.close(fd)
                            print(json.dumps({'engine':'Tauri', 'pages':2, 'refs':3,
                                              'reloaded':True, 'sent':2, 'integrity':'ok',
                                              'windowClosed':True, 'webProcessesExited':len(handles)}))
                            return
                except sqlite3.OperationalError as err:
                    snapshot = str(err)
            raise RuntimeError(f'Native timeout, last page counts {snapshot}')
        finally:
            if app.poll() is None:
                app.terminate()
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()


def run(mode):
    assert mode in ('browser', 'native')
    with tempfile.TemporaryDirectory(prefix='umbra-stage8-') as folder:
        root = Path(folder)
        env = os.environ.copy()
        for key in ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
                    'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR']:
            (root / key).mkdir(mode=0o700)
            env[key] = str(root / key)
        for key in ['DBUS_SESSION_BUS_ADDRESS', 'WAYLAND_DISPLAY', 'DISPLAY', 'XAUTHORITY']:
            env.pop(key, None)
        env.update(GDK_BACKEND='x11', LIBGL_ALWAYS_SOFTWARE='1', WEBKIT_A11Y_BUS_ADDRESS='',
                   NO_AT_BRIDGE='1', GSETTINGS_BACKEND='memory', GIO_USE_VFS='local',
                   MESA_SHADER_CACHE_DISABLE='true')
        # Xvfb offers no hardware display buffer. Avoid passing buffers
        # between Mesa and a virtual X11 surface in this private test only.
        env['WEBKIT_DISABLE_DMABUF_RENDERER'] = '1'
        dist = root / 'dist'
        shutil.copytree('dist', dist)
        index = dist / 'index.html'
        index.write_text(index.read_text().replace('</body>', '<script src="/driver.js" defer></script></body>'))
        (dist / 'driver.js').write_text(DRIVER)
        target = dist
        if mode == 'native':
            src = root / 'src-tauri'
            src.mkdir()
            for name in ['Cargo.toml', 'Cargo.lock', 'build.rs', 'tauri.conf.json']:
                shutil.copy2(Path('src-tauri') / name, src)
            for name in ['capabilities', 'icons', 'src']:
                shutil.copytree(Path('src-tauri') / name, src / name)
            # Only this temporary, instrumented build grants the driver
            # permission to request a normal window close.
            capability = src / 'capabilities' / 'default.json'
            scope = json.loads(capability.read_text())
            scope['permissions'].append('core:window:allow-close')
            capability.write_text(json.dumps(scope))
            cache = Path('node_modules/.umbra-stage9-target').resolve()
            build = os.environ.copy()
            build.update(CARGO_TARGET_DIR=str(cache), CARGO_PROFILE_DEV_DEBUG='0',
                         CARGO_BUILD_JOBS='1', CARGO_INCREMENTAL='0')
            subprocess.run(['cargo', 'build', '--locked', '--offline', '--features',
                            'tauri/custom-protocol'], cwd=src, env=build, check=True)
            target = cache / 'debug' / 'umbra-silico'
        try:
            trial = subprocess.run(
                ['xvfb-run', '-a', 'dbus-run-session', '--', sys.executable,
                 __file__, '_isolated', mode, str(target)],
                env=env, timeout=90, stderr=subprocess.PIPE, text=True,
            )
            if trial.returncode or "WebProcess didn't exit" in trial.stderr or "web process terminated" in trial.stderr:
                sys.stderr.write(trial.stderr)
                raise RuntimeError('Isolated UI or shutdown verification failed')
        finally:
            # Remove the instrumented executable, retaining only compiled dependencies.
            if mode == 'native':
                subprocess.run(['cargo', 'clean', '--offline', '-p', 'umbra-silico'],
                               cwd=src, env=build, check=True)
            # Let the last WebKit helper exit before removing its XDG directories.
            time.sleep(0.5)


if __name__ == '__main__':
    if sys.argv[1:2] == ['_isolated']:
        assert Path(os.environ['HOME']).parent.name.startswith('umbra-stage8-')
        (browser if sys.argv[2] == 'browser' else desktop)(sys.argv[3])
    else:
        run(sys.argv[1])
