"""Replay the two wheel sequences from the UI audit; run from apps/app."""
import argparse
import base64
from io import BytesIO
import json
from pathlib import Path
from runpy import run_path

from PIL import Image
from playwright.sync_api import sync_playwright

visual = run_path(str(Path(__file__).with_name('stage10-visual.py')))
steps = [85,105,140,300,480,720,1150,1450,1720,2250,2000,1700,1560,1250,850,480,120,
         -450,-1150,-1600,-740,-100]
film = [110,220,460,880,1250,1710,2050,2300,1725,1240,-1560,-1900]


def measure(browser, url, size, out):
    context = browser.new_context(viewport=dict(width=1280, height=760), locale='ru',
                                  service_workers='block')
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
        page.add_init_script("""localStorage.setItem('umbra-silico-settings',
                              JSON.stringify({locale:'ru', theme:'platinum'}))""")
        page.goto(url)
        page.locator('button[aria-label="Создать заметку"]').first.click()
        page.locator('.sn-tiptap-prosemirror').wait_for()
        page.evaluate(visual['SEED'], [size, True])
        page.reload()
        page.locator('.sn-note-card').nth(1).wait_for()
        page.locator('.sn-tiptap-prosemirror').wait_for()
        listing = page.locator('.sn-note-list')
        listing.hover()
        page.evaluate(visual['SETTLE'])
        listing.evaluate("""list => {
          let frame
          const samples=[]
          const tick=()=>{
            const b=list.getBoundingClientRect()
            const rows=[...list.querySelectorAll('li[data-row-index]')]
            const visible=rows.filter(row=>{
              const rect=row.getBoundingClientRect()
              return rect.bottom>b.top && rect.top<b.bottom
            })
            samples.push([performance.now(), list.scrollTop, visible.length, rows.length])
            frame=requestAnimationFrame(tick)
          }
          tick()
          window.endFrames=()=>{cancelAnimationFrame(frame); return samples}
        }""")
        for y in steps:
            page.mouse.wheel(0, y)
            page.wait_for_timeout(45)
        page.wait_for_timeout(510)
        samples = page.evaluate('endFrames()')
        assert max(s[1] for s in samples)>5000
        listing.evaluate('e=>e.scrollTop=0')
        page.wait_for_timeout(350)
        box = listing.bounding_box()
        session = context.new_cdp_session(page)
        stills = []

        acknowledged = 0

        def capture(event):
            nonlocal acknowledged
            # Sending a synchronous CDP command may yield to another callback.
            # Keep arrival order and drain the acknowledgements before detach.
            stills.append(event['data'])
            session.send('Page.screencastFrameAck', {'sessionId':event['sessionId']})
            acknowledged += 1

        session.on('Page.screencastFrame', capture)
        session.send('Page.startScreencast', dict(format='jpeg', quality=83, everyNthFrame=1))
        page.wait_for_timeout(280)
        for y in film:
            page.mouse.wheel(0, y)
            page.wait_for_timeout(125)
        page.wait_for_timeout(560)
        session.send('Page.stopScreencast')
        session.remove_listener('Page.screencastFrame', capture)
        for _ in range(100):
            if acknowledged == len(stills):
                break
            page.wait_for_timeout(20)
        assert acknowledged == len(stills), (acknowledged, len(stills))
        session.detach()
        counts = []
        x, y, w, h = [round(box[k]) for k in ['x','y','width','height']]
        for bits in stills:
            with Image.open(BytesIO(base64.b64decode(bits))) as image:
                assert image.size == (1280, 760)
                pixels = image.load()
                counts.append(sum(max(pixels[i,k]) < 160 for i in range(x+18,x+w-20,2)
                                  for k in range(y+12,y+h-12,2)))
        assert len(counts) >= 4
        (out / f'wheel-{size}.jpg').write_bytes(base64.b64decode(stills[counts.index(min(counts))]))
        picked = listing.evaluate("""list=>{
          const r=list.getBoundingClientRect()
          const row=[...list.querySelectorAll('li[data-row-index]')].find(n=>{
            const b=n.getBoundingClientRect()
            return b.top>=r.y && b.bottom<=r.bottom
          })
          return row.querySelector('strong').innerText
        }""")
        page.get_by_text(picked, exact=True).first.click()
        page.wait_for_function("v=>document.querySelector('#sn-editor-title')?.value===v",arg=picked)
        body = page.locator('.sn-tiptap-prosemirror')
        body.press('Control+End')
        page.keyboard.insert_text(' · Сверить')
        page.keyboard.press('Control+s')
        show = page.locator('.sn-show-current')
        show.wait_for()
        assert listing.evaluate('l=>l.scrollTop') > 1000
        show.press('Enter')
        page.wait_for_function("()=>document.activeElement?.matches('.sn-note-card[aria-pressed=true]')")
        page.wait_for_function("()=>document.querySelector('.sn-note-list').scrollTop < 5")
        result = dict(notes=size, sampled=len(samples), empty=sum(s[2]==0 for s in samples),
                      maxRows=max(s[3] for s in samples), frames=len(counts), acknowledged=acknowledged,
                      blank=sum(n<6 for n in counts), minPixels=min(counts), returnToCurrent=True)
        print(json.dumps(result), flush=True)
        (out / f'wheel-{size}.json').write_text(json.dumps(dict(samples=samples, pixels=counts,
                                                               summary=result)))
        assert not errors, errors
        assert result['empty']==result['blank']==0 and result['maxRows']<100, result
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=Path('dist'))
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--sizes', type=int, nargs='+', default=[1000, 10000])
    args=parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with visual['local_site'](str(args.dist.resolve())) as url, sync_playwright() as pw:
        browser=pw.chromium.launch()
        try:
            for size in args.sizes:
                measure(browser, url, size, args.out)
        finally:
            browser.close()
