"""Trace startup dependencies on the same synthetic profile as stage10-bench.py."""
import argparse
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

bench = runpy.run_path(str(Path(__file__).with_name("stage10-bench.py")))
TRACE = """(() => {
  const events = window.startupTrace = []
  const record = name => events.push([name, Math.round(performance.now())])
  for (const source of [IDBObjectStore, IDBIndex]) {
    for (const method of ['get', 'getAll', 'getAllKeys', 'openKeyCursor', 'openCursor', 'count']) {
      const original = source.prototype[method]
      source.prototype[method] = function(...args) {
        const name = (this.objectStore ? this.objectStore.name + '.' : '') + this.name + '.' + method
        const request = original.apply(this, args)
        if (events.length < 120) {
          record(name)
          request.addEventListener('success', () => record('end ' + name), {once:true})
        }
        return request
      }
    }
  }
  const pending = new Set(['.sn-note-list-shell','.sn-note-card','.sn-tiptap-prosemirror'])
  new MutationObserver(() => {
    for (const name of pending) if (document.querySelector(name)) {
      pending.delete(name)
      record(name)
    }
  }).observe(document, {subtree:true, childList:true})
})()"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=Path('dist'))
    parser.add_argument('--size', type=int, default=10000)
    parser.add_argument('--repeats', type=int, default=2)
    args = parser.parse_args()
    with bench['local_site'](str(args.dist.resolve())) as url, sync_playwright() as pw, \
            TemporaryDirectory(prefix='umbra-trace-') as profile:
        bench['seed_profile'](pw.chromium, profile, url, args.size, False)
        for _ in range(args.repeats):
            page = bench['open_page'](pw.chromium, profile, url)
            try:
                page.add_init_script(TRACE)
                page.goto(url)
                page.locator(bench['EDITOR']).wait_for()
                page.locator('.sn-note-card').nth(1).wait_for()
                report = page.evaluate("""() => ({
                    events: startupTrace,
                    editorChunk: performance.getEntriesByType('resource')
                      .filter(item => item.name.includes('/editor-'))
                      .map(item => [Math.round(item.startTime), Math.round(item.responseEnd)])
                })""")
                print(json.dumps(report), flush=True)
            finally:
                page.context.close()


if __name__ == '__main__':
    main()
