"""Desktop round trip with synthetic data. Run from apps/app, on a local-only production build."""
import json
from pathlib import Path
from runpy import run_path
from secrets import token_urlsafe

from playwright.sync_api import sync_playwright

journey = run_path(str(Path(__file__).with_name('stage16-journey.py')))


def exercise(browser, url, lang):
    ru = lang == 'ru'
    context = browser.new_context(viewport=dict(width=1440, height=900), locale=lang,
                                  service_workers='block')
    errors = []
    try:
        page = context.new_page()
        page.set_default_timeout(16000)
        page.on('pageerror', lambda err: errors.append(str(err)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
        settings = json.dumps(dict(locale=lang, theme='platinum' if ru else 'crt'))
        page.add_init_script(f"localStorage.setItem('umbra-silico-settings', JSON.stringify({settings}))")
        page.goto(url)
        key = page.keyboard
        title = page.locator('#sn-editor-title')
        body = page.locator('.sn-tiptap-prosemirror[contenteditable=true]')
        cards = page.locator('.sn-note-card')
        search = page.locator('.sn-note-list-shell input[type=search]')
        create = page.locator('.sn-topbar-actions').get_by_role(
            'button', name='Создать заметку' if ru else 'Create note', exact=True)

        def ready(name):
            page.wait_for_function("""s=>document.querySelector('#sn-editor-title')?.value===s &&
                !!document.querySelector('.sn-tiptap-prosemirror[contenteditable=true]')""", arg=name)

        def note(name):
            create.click()
            ready('')
            title.fill(name)
            title.press('Enter')
            page.wait_for_function("()=>document.activeElement?.matches('.sn-tiptap-prosemirror')")
            key.insert_text(name + ' body')

        def card(name):
            return cards.filter(has=page.get_by_text(name, exact=True)).first

        def open_note(name):
            card(name).click()
            ready(name)

        note('Alpha')
        key.press('Enter')
        table = page.locator('.sn-editor-toolbar').get_by_role(
            'button', name='Таблица' if ru else 'Table', exact=True)
        table.click()
        menu = page.locator('.sn-editor-tools-menu:visible')
        menu.get_by_role('button', name='Вставить таблицу' if ru else 'Insert table', exact=True).click()
        menu.wait_for(state='hidden')
        cells = body.locator('tr').first.locator('td, th')
        cells.nth(2).wait_for()
        for index in range(3):
            if index:
                key.press('Tab')
            key.insert_text('Cell' + str(index))
            assert cells.nth(index).inner_text().strip() == 'Cell' + str(index)
        table.click()
        menu.wait_for()
        key.press('Escape')
        menu.wait_for(state='hidden')
        key.insert_text('x')
        assert 'Cell2x' in cells.nth(2).inner_text()
        page.locator('input[type=file][accept*="image"]').first.set_input_files('public/icons/pwa-icon-192.png')
        body.locator('img').first.wait_for()
        note('Beta')
        note('Gamma')
        key.insert_text(' draft-tail')
        open_note('Alpha')
        assert 'Cell2x' in cells.nth(2).inner_text()
        body.locator('img').first.wait_for()

        # Two selections in one turn prevent a browser wait from hiding a stale response.
        page.evaluate(journey['watch'])
        page.evaluate("""()=>{for(const s of ['Beta','Gamma']){
          [...document.querySelectorAll('.sn-note-card')].find(
            n=>n.querySelector('strong').innerText===s).click()
        }}""")
        ready('Gamma')
        page.wait_for_timeout(400)
        seen = page.evaluate('stopFlow()')
        assert seen[1:] and all(f['sheet'] for f in seen[1:])
        assert all(not f.get('body') or f['body'].startswith(f['title']) for f in seen[1:])
        assert 'Gamma body draft-tail' in body.inner_text() and title.input_value() == 'Gamma'

        search.fill('Alpha')
        page.wait_for_function("()=>document.querySelectorAll('.sn-note-card').length===1")
        open_note('Alpha')
        search.press('Escape')
        card('Beta').wait_for()
        assert 'Cell2x' in cells.nth(2).inner_text()
        for action in ['restore', 'purge']:
            row = page.locator('.sn-note-card-wrap').filter(has=page.get_by_text('Beta', exact=True)).first
            row.hover()
            row.locator('.sn-note-card__actions-trigger').click()
            row.locator('.sn-note-card__menu-danger').click()
            toast = page.locator('.sn-operation-receipt')
            toast.wait_for()
            if action == 'restore':
                # Geometry only. Simulate a second notice without failing a real
                # write. Failure delivery and retry have separate Vitest coverage.
                failure = ('Не удалось сохранить последние изменения в предыдущей заметке.' if ru
                           else 'The latest changes to the previous note could not be saved.')
                for w, h in [(1440,900), (320,640), (390,844), (844,390), (1440,900)]:
                    page.set_viewport_size(dict(width=w, height=h))
                    page.wait_for_function('''n=>!!document.querySelector('.sn-tab-bar') === n''', arg=w<960)
                    assert toast.evaluate('''(receipt,text)=>{
                      const second=receipt.cloneNode(true)
                      second.querySelector('span').textContent=text
                      second.querySelectorAll('button:not(:last-child)').forEach(n=>n.remove())
                      receipt.after(second)
                      try {
                        const a=receipt.getBoundingClientRect(), b=second.getBoundingClientRect()
                        const bar=document.querySelector('.sn-tab-bar')
                        return a.height>0 && b.height>0 && a.bottom<b.top && a.left>=0 &&
                          b.right<=innerWidth && b.bottom<=(bar?.getBoundingClientRect().top ?? innerHeight)
                      } finally { second.remove() }
                    }''',failure)
            toast.locator('button').nth(1).click()
            trash = page.locator('.sn-trash-row').first
            trash.wait_for()
            if action == 'restore':
                trash.locator('button').first.click()
            else:
                trash.locator('.sn-mini-button--danger').click()
                page.locator('dialog[open]').wait_for()
                assert not toast.is_visible()
                page.locator('.sn-confirm-dialog__actions button').last.click()
                trash.wait_for(state='detached')
            toast.wait_for(state='detached')
            if not search.is_visible():
                page.locator('.sn-note-list-shell .sn-panel-heading__actions button').first.click()
            search.wait_for()
        open_note('Gamma')
        assert 'Gamma body draft-tail' in body.inner_text()
        page.locator('.sn-topbar-actions').get_by_role('button', name=(
            'Заблокировать выбранную заметку' if ru else 'Lock selected note'), exact=True).click()
        label = page.locator('.sn-note-fingerprint')
        label.wait_for()
        for w, h in [(320,640),(390,844),(1440,900)]:
            page.set_viewport_size(dict(width=w, height=h))
            label.scroll_into_view_if_needed()
            assert label.text_content() == 'AES-GCM · ' + (
                'Шифрование на устройстве' if ru else 'On-device encryption')
            assert label.evaluate("e=>e.getBoundingClientRect().right<=innerWidth")
        # Ephemeral local vault, never export, log or capture key material.
        password = token_urlsafe(24)
        fields = page.locator('.sn-lock-form input[type=password]')
        fields.first.fill(password)
        fields.last.fill(password)
        page.locator('.sn-lock-form button[type=submit]').click()
        panel = page.locator('.sn-recovery-panel')
        panel.locator('input[type=checkbox]').check()
        panel.locator('.sn-modal-actions button').click()
        panel.wait_for(state='detached')
        page.wait_for_function("()=>!document.body.innerText.includes('draft-tail')")
        page.reload()
        card('Alpha').wait_for()
        assert 'draft-tail' not in page.locator('body').text_content()
        assert not card('Beta').count()
        open_note('Alpha')
        assert 'Cell2x' in cells.nth(2).inner_text()
        body.locator('img').first.wait_for()
        assert not errors, errors
        print(json.dumps(dict(locale=lang, table=True, image=True, savedDraft=True,
                              rapidSwitchFrames=len(seen)-1, search=True, restore=True,
                              purge=True, twoNoticeLayout=True, lockAndReload=True)),flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    with journey['site'](str(Path('dist').resolve())) as url, sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for locale in ['ru','en']:
                exercise(browser, url, locale)
        finally:
            browser.close()
