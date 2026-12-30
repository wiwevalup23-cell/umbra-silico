"""From apps/app: python3 scripts/stage10-visual.py baseline|after|effects --dist dist --out /tmp/umbra-visual"""
import argparse
import hashlib
import json
import runpy
from pathlib import Path

from PIL import Image, ImageChops, ImageStat
from playwright.sync_api import sync_playwright

local_site = runpy.run_path(str(Path(__file__).with_name('stage3-browser.py')))['local_site']
SIZES = [(1440, 900), (820, 1000), (390, 844)]
SEED = """async ([count, ru]) => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('silicon-nostalgia-local')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise((resolve, reject) => {
    const names = ['notes','noteOps','noteList','noteSearch','opHistory']
    const tx = db.transaction(names, 'readwrite'), read = tx.objectStore('notes').getAll()
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error || Error('expected one synthetic template'))
    read.onsuccess = () => {
      if (read.result.length !== 1) return tx.abort()
      for (const name of names) tx.objectStore(name).clear()
      for (let i = 0; i < count; i++) {
        const title = (ru ? 'Мастерская ' : 'Workshop ') + i
        const text = title + (i % 3 ? (ru ? ' · Материалы и план встречи.' : ' · Materials and meeting notes.').repeat(4) : '')
        const tags = i % 2 ? (ru ? ['архив','план','идеи'] : ['archive','plan','ideas']) : []
        const time = new Date(1700000000000 - i * 60000).toISOString()
        const row = {...read.result[0], id:'visual_'+i, title, createdAt:time, updatedAt:time,
          lastOpId:null, syncStatus:'synced', searchText:text.toLowerCase(), preview:text.slice(0,120),
          properties:JSON.stringify({status:'none',tags}),
          document:JSON.stringify({schemaVersion:1,editor:'tiptap',content:{type:'doc',
            content:[{type:'paragraph',content:[{type:'text',text}]}]}})}
        const {document,searchText,encryption,encryptedPayload,...meta} = row
        tx.objectStore('notes').add(row)
        tx.objectStore('noteList').add(meta)
        tx.objectStore('noteSearch').add({id:row.id,fields:[title.toLowerCase(),searchText,...tags]})
      }
    }
  })
  db.close()
}"""
SETTLE = """async () => {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}"""


def prepare(page, url, lang, theme, count):
    page.set_default_timeout(30000)
    settings = json.dumps({'locale': lang, 'theme': theme})
    page.add_init_script(f"localStorage.setItem('umbra-silico-settings', JSON.stringify({settings}))")
    page.goto(url)
    create = 'Создать заметку' if lang == 'ru' else 'Create note'
    page.locator(f'button[aria-label="{create}"]').first.click()
    page.wait_for_selector('.sn-tiptap-prosemirror')
    page.evaluate(SEED, [count, lang == 'ru'])
    page.reload()
    page.locator('.sn-note-card').nth(1).wait_for(state='attached')
    tab = page.locator('.sn-tab-bar__tab').first
    if tab.is_visible():
        tab.click()
    search = page.locator('.sn-note-list-shell input[type=search]')
    search.wait_for()
    assert search.get_attribute('aria-label') == ('Поиск во всех заметках' if lang == 'ru' else 'Search all notes')
    assert page.evaluate("document.documentElement.dataset.theme || 'platinum'") == theme
    if not tab.is_visible():
        first = page.locator('.sn-note-card').first
        first.press('Enter')
        page.wait_for_function("title => document.querySelector('#sn-editor-title')?.value === title",
                               arg=first.locator('strong').inner_text())
        page.wait_for_selector('.sn-tiptap-prosemirror[contenteditable=true]')
    page.mouse.move(0, 0)
    page.evaluate(SETTLE)


def difference(before, after, path):
    with Image.open(before) as old, Image.open(after) as new:
        assert old.size == new.size
        rgb = ImageChops.difference(old.convert('RGB'), new.convert('RGB'))
    r, g, b = rgb.split()
    peak = ImageChops.lighter(r, ImageChops.lighter(g, b))
    hist = peak.histogram()
    rgb.point(lambda v: min(v * 4, 255)).save(path)
    return dict(changedPx=sum(hist[1:]), over8Pct=round(100 * sum(hist[9:]) / sum(hist), 5),
                meanAbsRGB=round(sum(ImageStat.Stat(rgb).mean) / 3, 5), bbox=peak.getbbox())


def capture(page, args, name):
    page.evaluate(SETTLE)
    path = args.out / args.mode / (name + '.png')
    page.screenshot(path=path, animations='disabled', caret='hide')
    result = page.evaluate("""() => {
      const visible = node => node.clientWidth && node.clientHeight
      const panels = [...document.querySelectorAll('html,.sn-workspace,.sn-note-list,.sn-editor-paper')]
      const buttons = [...document.querySelectorAll('button:enabled')].filter(n => {
        const r = n.getBoundingClientRect()
        return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
      })
      return {overflow:panels.filter(n => visible(n) && n.scrollWidth > n.clientWidth+1)
          .map(n => [n.className || n.tagName,n.scrollWidth-n.clientWidth]),
        unnamed:buttons.filter(n => visible(n) && !(n.innerText.trim() || n.ariaLabel ||
          n.title || n.hasAttribute('aria-labelledby'))).map(n => n.className),
        mounted:document.querySelectorAll('.sn-note-card').length}
    }""")
    if args.mode == 'after':
        result['diff'] = difference(args.out/'baseline'/path.name, path, args.out/'diff'/path.name)
    return result


# Check computed values during the scroll event, before any idle timer can fire.
SCROLL_STYLE = """async list => {
  const row = list.querySelector('li[data-row-index="3"] .sn-note-card')
  const active = list.querySelector('.sn-note-card[aria-pressed=true]')
  const shadows = () => [row, active].map(el => getComputedStyle(el).boxShadow)
  const deadline = performance.now() + 5000
  const frame = () => new Promise((resolve, reject) => requestAnimationFrame(() => {
    if (performance.now() > deadline) reject(Error('Scroll state did not settle'))
    else resolve()
  }))
  const settle = async () => {
    while (list.hasAttribute('data-scrolling')) await frame()
    await frame()
    await Promise.all([row, active].flatMap(el => el.getAnimations().map(a => a.finished.catch(() => {}))))
  }
  await settle()
  const before = shadows()
  const during = new Promise(resolve => list.addEventListener('scroll', () => {
    resolve({marked:list.hasAttribute('data-scrolling'), shadows:shadows()})
  }, {once:true}))
  list.scrollTop += 36
  const motion = await Promise.race([during, new Promise((_, reject) =>
      setTimeout(() => reject(Error('No scroll event')), 5000))])
  await settle()
  const after = shadows()
  return {mounted:row.isConnected && active.isConnected, marked:motion.marked,
          reduced:before[0] !== motion.shadows[0], activeStable:before[1] === motion.shadows[1],
          restored:before.every((value, i) => value === after[i])}
}"""


def exercise(page, args, name):
    cards = page.locator('.sn-note-card')
    heights = [round(card.bounding_box()['height']) for card in (cards.first, cards.nth(1), cards.nth(2))]
    assert len(set(heights)) > 1, heights
    target = cards.nth(1)
    title = target.locator('strong').inner_text()
    assert title in target.get_attribute('aria-label') and target.is_enabled()
    target.focus()
    page.keyboard.press('Tab')
    menu = page.locator('.sn-note-card__actions-trigger:focus')
    assert title in menu.get_attribute('aria-label') and menu.is_enabled()
    page.keyboard.press('Enter')
    page.locator('.sn-note-card__menu [role=menuitem]').first.click(trial=True)
    page.keyboard.press('Escape')
    page.locator('.sn-note-card__menu').wait_for(state='hidden')
    target.focus()
    listing = capture(page, args, name + '-list')
    assert target.evaluate('n => n === document.activeElement')
    page.keyboard.press('Enter')
    page.wait_for_function("""title => document.querySelector('#sn-editor-title')?.value === title &&
        document.querySelector('.sn-tiptap-prosemirror')?.textContent.startsWith(title)""", arg=title)
    editor = page.locator('.sn-tiptap-prosemirror[contenteditable=true]')
    editor.wait_for()
    assert page.locator('#sn-editor-title').is_editable()
    editor.focus()
    page.keyboard.press('End')
    assert editor.evaluate('n => n === document.activeElement && n.contains(getSelection().anchorNode)')
    editing = capture(page, args, name + '-editor')
    tab = page.locator('.sn-tab-bar__tab').first
    if tab.is_visible():
        tab.press('Enter')
    target.wait_for()
    assert target.get_attribute('aria-pressed') == 'true'
    result = dict(heights=heights, list=listing, editor=editing)
    if args.check_scroll:
        observed = page.locator('.sn-note-list').evaluate(SCROLL_STYLE)
        assert all(observed[k] for k in ('mounted', 'marked', 'activeStable', 'restored')), observed
        assert observed['reduced'] == (page.viewport_size['width'] >= 960), observed
        result['scrollStyle'] = observed
    return result


# Paired diagnostic only. Frame intervals and renderer main-thread time are not GPU timings.
def effects(page, runs):
    session = page.context.new_cdp_session(page)
    session.send('Performance.enable')

    def timings():
        return {m['name']: m['value'] for m in session.send('Performance.getMetrics')['metrics']
                if m['name'] in ('TaskDuration', 'LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration')}

    # These overrides are injected only into the isolated measurement tab.
    # Visibility preserves geometry so that scroll distances remain comparable.
    variants = [
        ('normal', ''),
        ('shadowsOff', '*,*::before,*::after{box-shadow:none!important;text-shadow:none!important}'),
        ('filtersOff', '*,*::before,*::after{filter:none!important;backdrop-filter:none!important}'),
        ('motionOff', '*,*::before,*::after{animation:none!important;transition:none!important}'),
        ('cardSvgHidden', '.sn-note-list svg{visibility:hidden!important}'),
        ('cardContentsHidden', '.sn-note-card-wrap *{visibility:hidden!important}'),
    ]
    events, done, samples = [], [], []
    session.on('Tracing.dataCollected', lambda packet: events.extend(packet['value']))
    session.on('Tracing.tracingComplete', lambda _: done.append(True))
    for i in range(runs):
        order = variants[i*2 % len(variants):] + variants[:i*2 % len(variants)]
        for variant, rule in order:
            style = page.add_style_tag(content=rule) if rule else None
            page.locator('.sn-note-list').evaluate('n => n.scrollTop = 0')
            page.evaluate(SETTLE)
            events.clear()
            done.clear()
            session.send('Tracing.start', dict(categories='devtools.timeline', transferMode='ReportEvents'))
            start = timings()
            sample = page.locator('.sn-note-list').evaluate("""async n => {
              const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
              const deltas = []
              let last = await frame()
              for (let i = 1; i <= 60; i++) {
                n.scrollTop = i*48
                const now = await frame()
                deltas.push(now-last)
                last = now
              }
              deltas.sort((a,b) => a-b)
              return {p50Ms:deltas[29],p95Ms:deltas[56],over20Ms:deltas.filter(d=>d>20).length,
                fps:60000/deltas.reduce((a,b)=>a+b),scrollTop:n.scrollTop}
            }""")
            sample['rendererMs'] = {k: round(1000*(v-start[k]), 3) for k, v in timings().items()}
            assert sample['scrollTop'] > 0
            session.send('Tracing.end')
            for _ in range(200):
                if done:
                    break
                page.wait_for_timeout(25)
            if not done:
                raise RuntimeError('Missing end of Chromium timeline')
            # Sum CPU event durations, not the elapsed time of the GPU.
            sample['timelineMs'] = {
                label: round(sum(e.get('dur', 0) for e in events if e.get('name') == label) / 1000, 3)
                for label in ['Paint', 'PrePaint', 'RasterTask']
            }
            samples.append(dict(run=i+1, variant=variant, **sample))
            if style:
                style.evaluate('n => n.remove()')
    return samples


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['baseline', 'after', 'effects'])
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--runs', type=int, default=3)
    parser.add_argument('--count', type=int, default=1000)
    parser.add_argument('--check-scroll', action='store_true', help='Verify active and idle card shadows')
    args = parser.parse_args()
    args.out, args.dist = args.out.resolve(), args.dist.resolve()
    if any((p/'.git').exists() for p in [args.out, *args.out.parents]) or args.out.is_relative_to(args.dist):
        parser.error('--out must be outside Git and dist')
    if args.count < 100 or args.runs < 1:
        parser.error('need at least 100 rows and one run')
    diagnostic = args.mode == 'effects'
    report = dict(count=args.count, indexSha256=hashlib.sha256((args.dist/'index.html').read_bytes()).hexdigest(),
                  cases={})
    (args.out/args.mode).mkdir(parents=True, exist_ok=True)
    if args.mode == 'after':
        (args.out/'diff').mkdir(exist_ok=True)
        baseline = json.loads((args.out/'baseline.json').read_text())
        assert baseline['count'] == args.count and len(baseline['cases']) == 12
    failed = []
    with sync_playwright() as pw, pw.chromium.launch(args=['--disable-background-networking']) as browser, \
            local_site(args.dist) as url:
        report['chromium'] = browser.version
        if args.mode == 'after':
            assert baseline['chromium'] == browser.version
        for width, height in SIZES[:1] if diagnostic else SIZES:
            for lang in ['ru'] if diagnostic else ['ru', 'en']:
                for theme in ['platinum', 'crt']:
                    name = f'{lang}-{theme}-{width}x{height}'
                    print(name, flush=True)
                    with browser.new_context(viewport=dict(width=width, height=height), locale=lang,
                                             timezone_id='Europe/Moscow', service_workers='block') as context:
                        context.route('**/*', lambda route: route.continue_()
                                      if route.request.url.startswith(url) else route.abort())
                        context.route_web_socket('**/*', lambda ws: ws.close())
                        page = context.new_page()
                        errors = []
                        page.on('pageerror', lambda exc: errors.append(str(exc)))
                        prepare(page, url, lang, theme, args.count)
                        case = effects(page, args.runs) if diagnostic else exercise(page, args, name)
                        assert not errors, errors
                        report['cases'][name] = case
                        if not diagnostic and any(case[v]['overflow'] or case[v]['unnamed'] for v in ['list','editor']):
                            failed.append(name)
                        (args.out/(args.mode+'.json')).write_text(json.dumps(report, indent=2))
    if failed:
        raise SystemExit(f'Check overflow or button names in {args.mode}.json: {failed}')


if __name__ == '__main__':
    main()
