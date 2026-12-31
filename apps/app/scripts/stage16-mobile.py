"""Mobile acceptance, run from apps/app against a local production build."""
import argparse
import json
from pathlib import Path
from runpy import run_path

from playwright.sync_api import sync_playwright

site = run_path(str(Path(__file__).with_name('stage3-browser.py')))['local_site']
BODY = '.sn-tiptap-prosemirror[contenteditable=true]'
HIT = """node => {
    const b = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(b.x+b.width/2, b.y+b.height/2))
}"""


def phone(browser, url, out, width, height, lang, theme):
    key = f'{width}-{lang}'
    errors = []
    context = browser.new_context(viewport=dict(width=width, height=height), has_touch=True,
                                  locale='en-US' if lang == 'ru' else 'ru-RU',
                                  service_workers='block', reduced_motion='reduce')
    try:
        page = context.new_page()
        page.set_default_timeout(15000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
        settings = json.dumps(dict(locale=lang, theme=theme))
        page.add_init_script(f"localStorage.setItem('umbra-silico-settings', JSON.stringify({settings}))")
        page.goto(url)
        tabs = page.locator('.sn-tab-bar__tab')
        create = page.get_by_role('button', name='Создать заметку' if lang == 'ru' else 'Create note',
                                  exact=True).first
        title = page.locator('#sn-editor-title')
        body = page.locator(BODY)

        def shot(suffix):
            page.screenshot(path=out / f'{key}-{suffix}.png', animations='disabled', caret='hide')

        def note(name):
            create.tap()
            page.wait_for_function("() => document.querySelector('#sn-editor-title')?.value === ''")
            title.fill(name)
            title.press('Enter')
            page.wait_for_function("() => document.activeElement?.matches('.sn-tiptap-prosemirror')")
            page.keyboard.insert_text('Meeting notes · Материалы')
            page.keyboard.press('Control+s')

        note('Project title ' * 25)
        assert title.evaluate('n=>n.scrollTop===0 && n.value.length>250')
        paper_width = body.bounding_box()['width']
        assert paper_width >= width * .8, paper_width
        if width == 320:
            page.keyboard.press('Enter')
            page.locator('input[type=file][accept*="image"]').first.set_input_files('public/icons/pwa-icon-192.png')
            body.locator('img').first.wait_for()
            buttons = page.locator('.sn-image-block__toolbar button')
            for i in [0, 2, 3, 1]:
                button = buttons.nth(i)
                button.scroll_into_view_if_needed()
                assert button.evaluate(HIT)
                button.tap()
                assert button.get_attribute('aria-pressed') == 'true'
                assert page.locator('.sn-image-lightbox').count() == 0
            edges = page.locator('.sn-image-block__resize-handle')
            assert edges.count() == 2
            assert edges.evaluate_all("""a=>a.every(n=>{
              const r=n.getBoundingClientRect(),b=n.parentElement.getBoundingClientRect()
              return Math.min(Math.abs(r.x+r.width/2-b.left),Math.abs(r.x+r.width/2-b.right))<3
            })""")
            shot('image')
        note('Second')
        page.set_viewport_size(dict(width=844, height=390))
        tabs.first.tap()
        cards = page.locator('.sn-note-card')
        cards.nth(1).wait_for()
        footer = page.locator('.sn-library-footer__button')
        assert footer.evaluate(HIT)
        assert cards.nth(0).evaluate(HIT) and cards.nth(1).evaluate(HIT)
        shot('landscape')
        page.set_viewport_size(dict(width=width, height=height))
        tabs.nth(2).tap()
        page.locator('.sn-inspector .sn-panel-heading__actions button').first.tap()
        group = page.locator('.sn-settings-tabs')
        group.wait_for()
        assert group.evaluate("""g=>{
          const b=g.getBoundingClientRect()
          return b.x>=0 && b.right<=innerWidth && [...g.children].every(c=>{
            const r=c.getBoundingClientRect()
            return r.bottom<=b.bottom+1 && r.y>=b.y-1 && r.left>=b.left-1 && r.right<=b.right+1
          })
        }""")
        shot('settings')
        page.keyboard.press('Escape')
        tabs.first.tap()
        for purge in [False, True]:
            page.locator('.sn-note-card__actions-trigger').first.tap()
            page.locator('.sn-note-card__menu-danger').first.tap()
            toast = page.locator('.sn-operation-receipt')
            toast.wait_for()
            assert toast.bounding_box()['y'] + toast.bounding_box()['height'] <= tabs.first.bounding_box()['y']
            for index in (1, 2, 0):
                assert tabs.nth(index).evaluate(HIT)
                tabs.nth(index).tap()
                assert tabs.nth(index).get_attribute('aria-current') == 'page'
            shot('receipt')
            toast.locator('button').nth(1).tap()
            trash = page.locator('.sn-trash-row').first
            trash.wait_for()
            date = trash.locator('time').inner_text()
            assert trash.locator('time').evaluate("""(n,lang)=>n.innerText.includes(
              new Intl.DateTimeFormat(lang,{day:'2-digit', month:'short',year:'numeric'})
                .format(new Date(n.dateTime)))""", lang)
            if purge:
                trash.locator('.sn-mini-button--danger').tap()
                page.locator('.sn-confirm-dialog__actions button').last.tap()
                trash.wait_for(state='detached')
            else:
                trash.locator('button').first.tap()
                cards.nth(1).wait_for()
            toast.wait_for(state='detached')
        assert not errors, errors
        return dict(size=width, lang=lang, theme=theme, textWidth=paper_width, date=date)
    except Exception:
        shot('failure')
        raise
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=Path('dist'))
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with site(str(args.dist.resolve())) as url, sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for w, h in [(320, 640), (390, 844)]:
                for locale, theme in [('en', 'platinum'), ('ru', 'crt')]:
                    print(json.dumps(phone(browser, url, args.out, w, h, locale, theme),
                                     ensure_ascii=False), flush=True)
        finally:
            browser.close()
