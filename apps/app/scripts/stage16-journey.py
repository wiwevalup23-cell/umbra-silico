"""UI handoff through create, draft save, switch and return. Chromium only, no external requests."""
import argparse
import json
from pathlib import Path
from runpy import run_path

from playwright.sync_api import sync_playwright

site = run_path(str(Path(__file__).with_name("stage3-browser.py")))["local_site"]

# A slow page.goto can return after the idle hint has already started.
# Compare the resource clock with the empty surface in the same document.
empty_clock = """{
    const observer = new MutationObserver(() => {
        if (document.querySelector('.sn-empty-player')) {
            observer.disconnect()
            requestAnimationFrame(() => performance.mark('empty-frame'))
        }
    })
    observer.observe(document, {childList: true, subtree: true})
}"""
editor_delay = """() => {
    const frame = performance.getEntriesByName('empty-frame')[0]
    const resource = performance.getEntriesByType('resource').find(r => r.name.includes('/editor-'))
    return resource ? resource.startTime - frame.startTime : null
}"""

watch = """() => {
    let start=0; const frames=[]
    let id
    function tick() {
      const visible=s=>[...document.querySelectorAll(s)].find(n=>n.offsetHeight)
      const title=visible('#sn-editor-title')
      const body=visible('.sn-tiptap-prosemirror[contenteditable=true]')
      frames.push({ms:Math.round(performance.now()-start),
                   sheet:!!visible('.sn-editor-paper-sheet'),
                   pending:!!visible('.sn-editor-loading'),
                   rail:visible('.sn-rail--inspector span')?.innerText,
                   title:title?.value, focus:!!body && body===document.activeElement,
                   body:body?.innerText.slice(0,10)})
      id=requestAnimationFrame(tick)
    }
    document.addEventListener('click', ()=>{start=performance.now();tick()}, {capture:true, once:true})
    window.stopFlow=()=>{cancelAnimationFrame(id);return frames}
}"""


def exercise(browser, url, out, width, height, locale, theme):
    narrow = width < 960
    key = f'{width}-{locale}'
    errors = []
    context = browser.new_context(viewport=dict(width=width, height=height), has_touch=narrow,
                                  locale=locale, service_workers='block')
    page = context.new_page()
    try:
        page.set_default_timeout(18000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
        page.add_init_script("localStorage.setItem('umbra-silico-settings',JSON.stringify(" +
                             json.dumps(dict(locale=locale, theme=theme)) + "))")
        page.add_init_script(empty_clock)
        page.goto(url)
        create = page.locator('.sn-topbar-actions').get_by_role('button', name=(
            'Создать заметку' if locale == 'ru' else 'Create note'), exact=True)
        title = page.locator('#sn-editor-title')
        body = page.locator('.sn-tiptap-prosemirror[contenteditable=true]')
        tabs = page.locator('.sn-tab-bar__tab')
        page.locator('.sn-empty-player').wait_for(state='attached')
        page.wait_for_function("() => performance.getEntriesByName('empty-frame').length === 1")
        page.wait_for_timeout(350)
        delay = page.evaluate(editor_delay)
        assert delay is None or delay >= 350, delay
        data = {}
        def click(node):
            node.tap() if narrow else node.click()

        def create_note(name):
            page.evaluate(watch)
            click(create)
            page.wait_for_function("""()=>document.querySelector('#sn-editor-title')?.value==='' &&
                                      document.activeElement?.matches('.sn-tiptap-prosemirror')""")
            page.keyboard.insert_text(name+' text')
            page.wait_for_function("s=>document.querySelector('.sn-tiptap-prosemirror')?.innerText.includes(s)", arg=name)
            page.wait_for_timeout(120)
            series = page.evaluate("stopFlow()")
            data[name] = series
            assert not any(f['pending'] and f.get('body') for f in series)
            title.fill(name)
            title.press('Enter')
            page.wait_for_function("()=>document.activeElement?.matches('.sn-tiptap-prosemirror')")

        create_note('Long')
        body.press('Control+End')
        page.keyboard.insert_text(' Long paragraph, text for a reading position. ' * 180)
        page.keyboard.press('Control+s')
        port = page.locator('.sn-editor-paper' if narrow else '.sn-editor-panel')
        port.evaluate("n=>n.scrollTop=787")
        page.wait_for_function("s=>document.querySelector(s)?.scrollTop>750",
                               arg='.sn-editor-paper' if narrow else '.sn-editor-panel')
        page.wait_for_timeout(260)
        saved = port.evaluate("n=>n.scrollTop")
        create_note('Short')
        body.press('Control+End')
        page.keyboard.insert_text(' saved last')
        for name in ['Long', 'Short', 'Long']:
            if narrow:
                click(tabs.first)
            card = page.locator('.sn-note-card').filter(has=page.get_by_text(name, exact=True)).first
            page.evaluate(watch)
            click(card)
            page.wait_for_function("""name=>document.querySelector('#sn-editor-title')?.value===name &&
              document.querySelector('.sn-tiptap-prosemirror')?.innerText.startsWith(name)""", arg=name)
            page.wait_for_timeout(260)
            series=page.evaluate('stopFlow()')
            data.setdefault('switches', []).append(series)
            after = series[1:]
            assert after and all(f['sheet'] for f in after), series[:12]
            assert len({f.get('rail') for f in after if f.get('rail')}) <= 1, series
            assert not any(f.get('body') and f['pending'] for f in after)
            if name == 'Long':
                restored = port.evaluate("n=>n.scrollTop")
                assert abs(restored-saved)<=2, (saved, restored)
            else:
                assert 'saved last' in body.inner_text()
        data['position'] = [saved,restored]
        page.screenshot(path=out / f'{key}.png')
        assert not errors, errors
        result=dict(width=width,locale=locale,position=data['position'])
        for name in ['Long','Short']:
            frames=data[name][1:]
            result[name]=dict(feedbackMs=next((f['ms'] for f in frames if f['pending'] or
                                                f.get('title')==''),None),
                              bodyMs=next((f['ms'] for f in frames if f.get('title')=='' and
                                           f.get('body') is not None),None),
                              focusMs=next((f['ms'] for f in frames if f['focus'] and f.get('title')==''),None))
        print(json.dumps(result),flush=True)
    except Exception:
        page.screenshot(path=out / f'{key}-failure.png')
        raise
    finally:
        if 'data' in locals():
            (out / f'{key}.json').write_text(json.dumps(data,ensure_ascii=False))
        context.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist',type=Path,default=Path('dist'))
    parser.add_argument('--out',type=Path,required=True)
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with site(str(args.dist.resolve())) as url,sync_playwright() as pw:
        browser=pw.chromium.launch()
        try:
            for case in [(1440,900,'ru','platinum'),(390,844,'en','crt'),(820,1000,'ru','crt')]:
                exercise(browser,url,args.out,*case)
        finally:
            browser.close()
