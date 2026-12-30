"""Alternate two local builds against the same seeded IndexedDB library.

From apps/app: python3 scripts/stage10-paired.py --before /tmp/baseline --after dist
Each sample starts a fresh, offline-only Chromium process. No service workers,
nonlocal requests or writes to the user's profile. Output is JSON Lines.
"""
import argparse
import hashlib
import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

trace = runpy.run_path(str(Path(__file__).with_name('stage10-trace.py')))
bench = trace['bench']


def probe(pw, profile, url, build, size):
    page = bench['open_page'](pw.chromium, profile, url)
    errors = []
    try:
        page.on('pageerror', lambda exc: errors.append(str(exc)))
        page.add_init_script(trace['TRACE'])
        page.add_init_script(bench['OBSERVE'])
        page.goto(url)
        page.wait_for_function('() => bench.editorMs !== undefined')
        page.evaluate("""async () => {
          await document.fonts.ready
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        }""")
        page.locator('.sn-note-card').nth(1).wait_for()
        startup = page.evaluate(r"""() => ({
          events: startupTrace,
          entry: document.querySelector('script[type=module][src]').getAttribute('src'),
          browser: navigator.userAgent,
          playerAssets: performance.getEntriesByType('resource')
            .filter(r => /player-warm-cut[.]png|hello-smooth[.]svg/.test(r.name))
            .map(r => r.name.split('/').pop()),
          chunks: performance.getEntriesByType('resource')
            .filter(r => /\/(editor|index|document|browser-stores)-.*[.]js$/.test(r.name))
            .map(r => [r.name.split('/').pop(), Math.round(r.startTime), Math.round(r.responseEnd)])
        })""")
        index = (build / 'index.html').read_bytes()
        if startup['entry'].encode() not in index:
            raise RuntimeError('Unexpected build served')
        listing = bench['measure_list'](page, size)
        if errors:
            raise RuntimeError(errors)
        return dict(indexSha256=hashlib.sha256(index).hexdigest(), **startup,
                    **page.evaluate('window.bench'), **listing)
    finally:
        page.context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--before', type=Path, required=True)
    parser.add_argument('--after', type=Path, default=Path('dist'))
    parser.add_argument('--sizes', type=int, nargs='+', default=[10000])
    parser.add_argument('--pairs', type=int, default=4)
    args = parser.parse_args()
    builds = {'before': args.before.resolve(), 'after': args.after.resolve()}
    if args.pairs < 2 or min(args.sizes) < 100:
        parser.error('Need at least two pairs and 100 rows')
    with TemporaryDirectory(prefix='umbra-paired-') as tmp, sync_playwright() as pw:
        current = Path(tmp) / 'current'
        current.symlink_to(builds['before'], target_is_directory=True)
        with bench['local_site'](str(current)) as url:
            for size in args.sizes:
                with TemporaryDirectory(dir=tmp) as profile:
                    bench['seed_profile'](pw.chromium, profile, url, size, False)
                    for i in range(args.pairs):
                        order = ('before', 'after') if i % 2 == 0 else ('after', 'before')
                        for variant in order:
                            print(f'{size} notes, pair {i+1}/{args.pairs}: {variant}', file=sys.stderr)
                            # Switch only the temporary link. The preceding browser
                            # has exited and both builds keep the same loopback origin.
                            target = Path(tmp) / 'next'
                            target.symlink_to(builds[variant], target_is_directory=True)
                            target.replace(current)
                            result = probe(pw, profile, url, builds[variant], size)
                            print(json.dumps(dict(pair=i+1, variant=variant, notes=size,
                                                  **result)), flush=True)


if __name__ == '__main__':
    main()
