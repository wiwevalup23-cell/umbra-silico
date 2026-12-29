"""Real Chromium upgrade and cold-start comparisons. Pass the old checkout's apps/app."""
import json
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
from time import perf_counter

from playwright.sync_api import sync_playwright

current = runpy.run_path(str(Path(__file__).with_name("stage3-browser.py")))
site = current['local_site']


def setup(browser, url, count, seed):
    context = browser.new_context(viewport={'width': 1440, 'height': 900},
                                  locale='en', service_workers='block')
    context.route('**/*', lambda route: route.continue_()
                  if route.request.url.startswith(url) else route.abort())
    page = context.new_page()
    page.set_default_timeout(60000)
    page.goto(url)
    page.locator('button[aria-label="Create note"]').first.click()
    page.wait_for_selector('.sn-tiptap-prosemirror')
    page.evaluate(seed, count)
    return context, page


def verify(page, count):
    page.wait_for_function("""n => {
      const rows = document.querySelectorAll('.sn-note-card')
      return rows.length === n || (rows.length > 1 && rows.length < 100 &&
        Number(rows[0].closest('li').getAttribute('aria-setsize')) === n)
    }""", arg=count)
    page.wait_for_selector('.sn-tiptap-prosemirror')
    metrics = page.context.new_cdp_session(page)
    try:
        heap = metrics.send('Runtime.getHeapUsage')['usedSize']
    finally:
        metrics.detach()
    title = 'Synthetic note ' + str(count - 1)
    start = perf_counter()
    search = page.locator('.sn-note-list-shell input[type=search]')
    search.fill(title)
    page.wait_for_function("""title => document.querySelectorAll('.sn-note-card').length === 1 &&
        document.querySelector('.sn-note-card strong')?.textContent === title""", arg=title)
    search_ms = (perf_counter() - start) * 1000
    search.press('Escape')
    page.wait_for_function("""n => {
      const rows = document.querySelectorAll('.sn-note-card')
      return rows.length === n || (rows.length > 1 && rows.length < 100 &&
        Number(rows[0].closest('li').getAttribute('aria-setsize')) === n)
    }""", arg=count)
    assert search.evaluate("node => node === document.activeElement")
    return dict(notes=count, heapMiB=round(heap / 2 ** 20, 1), searchMs=round(search_ms, 1))


def upgrade(browser, previous, base):
    with tempfile.TemporaryDirectory(prefix='umbra-upgrade-') as tmp:
        active = Path(tmp) / 'app'
        shutil.copytree(previous / 'dist', active)
        with site(str(active)) as url:
            ctx, page = setup(browser, url, 1000, base['seed'])
            try:
                page.goto('about:blank')
                active.rename(Path(tmp) / 'old')
                shutil.copytree('dist', active)
                page.goto(url)
                result = verify(page, 1000)
                page.reload()
                verify(page, 1000)
                result['stores'] = page.evaluate("""async () => {
                  const db = await new Promise((ok,fail)=>{
                    const req=indexedDB.open('silicon-nostalgia-local')
                    req.onsuccess=()=>ok(req.result); req.onerror=()=>fail(req.error)
                  })
                  const names=['notes','noteSearch','noteList','chatPages','chatRefs','opHistory']
                  const tx=db.transaction(names)
                  const counts=await Promise.all(names.map(name=>new Promise((ok,fail)=>{
                    const r=tx.objectStore(name).count()
                    r.onsuccess=()=>ok(r.result); r.onerror=()=>fail(r.error)
                  })))
                  db.close()
                  return counts
                }""")
                assert result['stores'] == [1000, 1000, 1000, 0, 0, 0], result
                print(json.dumps(dict(scenario='upgrade', **result)), flush=True)
            finally:
                ctx.close()


if __name__ == '__main__':
    previous = Path(sys.argv[1]).resolve()
    base = runpy.run_path(str(previous / 'scripts/stage2-browser.py'))
    with sync_playwright() as pw:
        if 'upgrade' in sys.argv[2:]:
            with pw.chromium.launch(headless=True) as browser:
                upgrade(browser, previous, base)
        for label, dist, script in [('base', previous / 'dist', base),
                                    ('final', Path('dist').resolve(), current['startup'])]:
            with site(str(dist)) as url:
                if 'startup' in sys.argv[2:]:
                    for n in [0, 100, 1000]:
                        print(json.dumps(dict(scenario='startup', version=label,
                                              **script['measure'](pw.chromium, url, n))), flush=True)
                if 'large' in sys.argv[2:]:
                    with pw.chromium.launch(headless=True) as browser:
                        for n in [5000, 10000]:
                            ctx, tab = setup(browser, url, n, script['seed'])
                            try:
                                tab.add_init_script('(' + script['observe'] + ')()')
                                tab.reload()
                                stats = verify(tab, n)
                                print(json.dumps(dict(scenario='large', version=label, **stats,
                                                      **tab.evaluate('window.sample'))), flush=True)
                            finally:
                                ctx.close()
