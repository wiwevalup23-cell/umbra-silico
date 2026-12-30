"""Run from apps/app on Linux. No production build, user profile or server needed."""
import argparse
from collections import Counter
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import time

IDENTIFIER = 'app.umbra.stage9native'
TARGET = Path('node_modules/.umbra-stage9-target').resolve()
VITE = """
import { build } from 'vite'
import { resolve } from 'node:path'
await build({
  configFile: false, envDir: false, publicDir: false,
  resolve: { alias: { '@': resolve('src') } },
  build: {
    outDir: process.argv[1], emptyOutDir: false, target: 'safari16',
    rollupOptions: {
      input: resolve('scripts/stage9-native.ts'),
      output: { entryFileNames: 'native.js' },
    },
  },
})
"""


def prepare(root, warmup):
    dist = root / 'dist'
    dist.mkdir()
    if not warmup:
        subprocess.run(['node', '--input-type=module', '-e', VITE, str(dist)], check=True)
    (dist / 'index.html').write_text(
        '<!doctype html><meta charset="utf-8"><title>Stage 9 native probe</title>'
        + ('' if warmup else '<script type="module" src="/native.js"></script>'))
    src = root / 'src-tauri'
    src.mkdir()
    for name in ('Cargo.toml', 'Cargo.lock', 'build.rs'):
        shutil.copy2(Path('src-tauri') / name, src)
    for name in ('capabilities', 'icons', 'src'):
        shutil.copytree(Path('src-tauri') / name, src / name)
    # Only the instrumented copy closes itself after writing its result.
    capability = src / 'capabilities' / 'default.json'
    scope = json.loads(capability.read_text())
    scope['permissions'].append('core:window:allow-close')
    capability.write_text(json.dumps(scope))
    config = json.loads(Path('src-tauri/tauri.conf.json').read_text())
    config['identifier'] = IDENTIFIER
    config['plugins']['sql']['preload'] = []
    config['build'] = {'frontendDist': '../dist'}
    (src / 'tauri.conf.json').write_text(json.dumps(config))
    return src


def verify_disk(path, expected_notes, expected_ops):
    # Read-only, independent verification. Compare each physical reference count
    # with the set of unique page ids owned by every note and retained operation.
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as conn:
        if conn.execute('pragma integrity_check').fetchall() != [('ok',)]:
            raise RuntimeError(f'Integrity failure in {path.name}')
        docs = [json.loads(row[0]) for row in conn.execute('select document from notes')]
        ops = [json.loads(row[0])['note']['document'] for row in conn.execute('select payload from note_ops')]
        if (len(docs), len(ops)) != (expected_notes, expected_ops):
            raise RuntimeError(f'Unexpected note or history count in {path.name}')
        owners = Counter(key for document in docs + ops for key in set(document.get('ids', [])))
        persisted = dict(conn.execute('select id, refs from chat_pages'))
        if not owners or dict(owners) != persisted:
            raise RuntimeError(f'Incorrect page ownership in {path.name}')
        return {'integrity': 'ok', 'notes': len(docs), 'ops': len(ops),
                'pages': len(persisted), 'refs': sum(persisted.values())}


def desktop(root):
    env = dict(PATH=os.environ['PATH'], LANG='C.UTF-8', GDK_BACKEND='x11',
               LIBGL_ALWAYS_SOFTWARE='1', WEBKIT_DISABLE_DMABUF_RENDERER='1',
               WEBKIT_A11Y_BUS_ADDRESS='', NO_AT_BRIDGE='1',
               GSETTINGS_BACKEND='memory', GIO_USE_VFS='local', MESA_SHADER_CACHE_DISABLE='true')
    for name in ('HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
                 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR'):
        (root / name).mkdir(mode=0o700)
        env[name] = str(root / name)
    result = root / 'XDG_DATA_HOME' / IDENTIFIER / 'images' / 'stage9-result.json'
    config = root / 'XDG_CONFIG_HOME' / IDENTIFIER
    command = ['xvfb-run', '-a', 'dbus-run-session', '--', str(TARGET / 'debug/umbra-silico')]
    with subprocess.Popen(command, env=env, cwd=root, start_new_session=True) as app:
        try:
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                status = app.poll()
                if status is not None and not result.exists():
                    raise RuntimeError(f'Tauri exited before report ({status})')
                if result.exists():
                    try:
                        report = json.loads(result.read_text())
                    except json.JSONDecodeError:
                        continue  # A single small file is being written by the WebView.
                    if not report.get('ok'):
                        raise RuntimeError(json.dumps(report, ensure_ascii=False))
                    if app.wait(timeout=18) != 0:
                        raise RuntimeError('Unclean IPC probe shutdown')
                    report['windowClosed'] = True
                    report['source'] = verify_disk(config / 'stage9-source.db', 10, 21)
                    report['restored'] = verify_disk(config / 'stage9-restored.db', 10, 0)
                    print(json.dumps(report, ensure_ascii=False), flush=True)
                    return
                time.sleep(0.25)
            raise RuntimeError('Timed out waiting for the isolated Tauri WebView')
        finally:
            if app.poll() is None:
                os.killpg(app.pid, signal.SIGTERM)
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(app.pid, signal.SIGKILL)
                    app.wait()
            time.sleep(0.5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--warmup', action='store_true', help='Compile offline only, without launching Tauri')
    args = parser.parse_args()
    if Path.cwd() != Path(__file__).resolve().parents[1]:
        parser.error('Run from apps/app')
    with tempfile.TemporaryDirectory(prefix='umbra-stage9-native-') as directory:
        root = Path(directory).resolve()
        src = prepare(root, args.warmup)
        build = os.environ.copy()
        build.pop('TAURI_CONFIG', None)
        build.update(CARGO_TARGET_DIR=str(TARGET), CARGO_PROFILE_DEV_DEBUG='0',
                     CARGO_BUILD_JOBS='1', CARGO_INCREMENTAL='0')
        try:
            subprocess.run(['cargo', 'build', '--locked', '--offline', '--features',
                            'tauri/custom-protocol'], cwd=src, env=build, check=True)
            if not args.warmup:
                desktop(root)
        finally:
            # Never leave an instrumented application in the worktree cache.
            subprocess.run(['cargo', 'clean', '--offline', '-p', 'umbra-silico'],
                           cwd=src, env=build, check=True)


if __name__ == '__main__':
    main()
