"""Exercise a paged chat through real import and browser storage, using generated HTML."""
import json
import runpy
import shutil
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

site = runpy.run_path(str(Path(__file__).with_name("stage3-browser.py")))["local_site"]


def fixture(path):
    (path.parent / 'photos').mkdir()
    shutil.copyfile('public/icons/pwa-icon-192.png', path.parent / 'photos' / 'fixture.png')
    rows = []
    for i in range(250):
        text = 'Дальний якорь' if i == 0 else f'Synthetic message {i}'
        image = '<a class="photo_wrap" href="photos/fixture.png"></a>' if i == 0 else ''
        rows.append(f'''<div class="message default clearfix" id="message{1000+i}">
          <div class="body"><div class="date details" title="10.09.2025 12:{i//60:02}:{i%60:02} GMT+03:00"></div>
          <div class="from_name">Self</div><div class="text">{text}</div>{image}</div></div>''')
    path.write_text('<html><meta charset="UTF-8"><body><div class="page_header"><div class="text bold">Synthetic feed</div></div>'
                    + '<div class="history">' + ''.join(rows) + '</div></body></html>', encoding="utf-8")


def check(browser, url, folder, locale, width):
    context = browser.new_context(locale=locale, viewport={'width': width, 'height': 844}, service_workers="block")
    try:
        page = context.new_page()
        page.set_default_timeout(20000)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url) else route.abort())
        page.goto(url)
        page.locator('.sn-note-list-shell').wait_for(state='attached')
        page.keyboard.press('Control+k')
        page.locator('.sn-quick-switcher button[id$="action-template"]').click()
        page.locator('[data-template="telegram-import"]').click()
        page.locator('.sn-telegram-import input[type=file]').set_input_files(folder)
        page.locator('.sn-telegram-import select').select_option('Self')
        page.locator('.sn-telegram-import__actions .sn-btn--primary').click()
        page.locator('.sn-telegram-import__result .sn-btn--primary').click()
        def count(n):
            page.wait_for_function("n => document.querySelectorAll('[data-message-id]').length===n", arg=n)
        count(100)
        # Append with the old image outside the loaded window. Saving a partial
        # document would either lose the first page or tombstone its attachment.
        composer = page.locator('.sn-chat-composer .ProseMirror')
        composer.click()
        page.keyboard.type('After paging')
        page.keyboard.press('Enter')
        page.get_by_text("After paging", exact=True).first.wait_for()
        page.wait_for_function("() => [...document.querySelectorAll('[data-message-id]')].some(n=>n.innerText.includes('After paging'))")
        page.reload()
        page.locator('.sn-note-list-shell').wait_for(state='attached')
        if not page.locator('.sn-chat-shell').count():
            page.locator('.sn-note-card').first.click()
        count(100)
        assert 'After paging' in page.locator('[data-message-id]').last.inner_text()
        page.locator('.sn-chat-feed__earlier').press('Enter')
        count(200)
        page.locator('.sn-chat-titlebar__tools-trigger').click()
        search = page.locator('.sn-chat-tools input[type=search]')
        search.fill('ЯКОРЬ')
        count(1)
        assert 'Дальний якорь' in page.locator('[data-message-id]').inner_text()
        name = page.locator('.sn-chat-titlebar__title')
        name.fill('Renamed feed')
        name.press('Enter')
        page.wait_for_function("""() => document.querySelector('.sn-note-card strong')
          ?.textContent === 'Renamed feed'""")
        count(1)
        if not search.count():
            page.locator('.sn-chat-titlebar__tools-trigger').click()
        assert search.input_value() == 'ЯКОРЬ'
        assert 'Дальний якорь' in page.locator('[data-message-id]').inner_text()
        search.fill('')
        search.press('Escape')
        count(200)
        page.locator('.sn-chat-feed__earlier').click()
        count(251)
        assert 'Дальний якорь' in page.locator('[data-message-id]').first.inner_text()
        page.locator('[data-message-id]').first.scroll_into_view_if_needed()
        image = page.locator('[data-message-id]').first.locator('img').first
        image.wait_for()
        assert image.evaluate('async n => { await n.decode(); return n.naturalWidth > 0 }')
        assert not errors, errors
        print(json.dumps(dict(locale=locale, width=width, imported=250, reopened=251, oldImageDecoded=True, renameSearch=True, errors=errors)), flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='umbra-chat-fixture-') as directory:
        fixture(Path(directory) / 'messages.html')
        with site(str(Path('dist').resolve())) as url, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                for language in ['ru', 'en']:
                    for size in [1440, 390]:
                        check(browser, url, directory, language, size)
            finally:
                browser.close()
