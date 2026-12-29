"""Run from apps/app with Python Playwright and local, synthetic data only."""
import argparse
import json
import runpy
import shutil
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

startup = runpy.run_path(str(Path(__file__).with_name('stage2-browser.py')))


@contextmanager
def local_site(directory):
    handler = partial(startup['Handler'], directory=directory)
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/'
        finally:
            server.shutdown()
            thread.join()


def bench(browser):
    with tempfile.TemporaryDirectory(prefix='umbra-list-') as out:
        subprocess.run(['node', 'scripts/stage3-list.mjs', out], check=True)
        with local_site(out) as url:
            for _ in range(5):
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                try:
                    page.route('**/*', lambda route: route.continue_()
                               if route.request.url.startswith(url) else route.abort())
                    page.goto(url)
                    assert page.evaluate('document.styleSheets[0]?.cssRules.length > 0')
                    page.wait_for_function('() => !!window.measure')
                    results = [page.evaluate('name => window.measure(name)', action)
                               for action in ['mount', 'parent', 'select', 'edit']]
                    print(json.dumps(results), flush=True)
                finally:
                    page.close()


def exercise(browser, url, locale, mobile):
    size = {'width': 390, 'height': 844} if mobile else {'width': 1440, 'height': 900}
    context = browser.new_context(viewport=size, locale=locale, service_workers='block')
    try:
        page = context.new_page()
        page.set_default_timeout(15000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/*', lambda route: route.continue_()
                   if route.request.url.startswith(url) else route.abort())
        page.goto(url)
        ru = locale == 'ru'
        create = 'Создать заметку' if ru else 'Create note'
        page.locator(f'button[aria-label="{create}"]').first.click()
        page.wait_for_selector('.sn-tiptap-prosemirror')
        # Empty notes deliberately focus the editor on mount. A populated
        # note lets us also check that selecting a row retains desktop focus.
        if not mobile:
            page.locator('.sn-tiptap-prosemirror').click()
            page.keyboard.type('Synthetic text')
            page.keyboard.press('Control+s')
            page.wait_for_function("""() => document.querySelector('.sn-note-card__preview')
              ?.textContent.includes('Synthetic text')""")
        page.evaluate(startup['seed'], 1000)
        page.reload()
        def wait_for_window():
            page.wait_for_function("""() => {
              const count = document.querySelectorAll('.sn-note-card').length
              return count > 1 && count < 100 && !!document.querySelector('li[aria-setsize="1000"]')
            }""")
        wait_for_window()
        cards = page.locator('.sn-note-card')
        listing = page.locator('.sn-note-list')
        search = page.locator('.sn-note-list-shell input[type=search]')
        assert search.get_attribute('aria-label') == ('Поиск во всех заметках' if ru else 'Search all notes')

        def wait_title(title):
            page.wait_for_function("title => document.querySelector('#sn-editor-title')?.value === title",
                                   arg=title)

        def show_list():
            if mobile:
                page.locator('.sn-tab-bar__tab').first.click()
            search.wait_for()

        # Reach a real, distant card by keyboard. An editor update must not
        # replace the list DOM node, reset scrolling or lose desktop focus.
        listing.evaluate('node => node.scrollTop = node.scrollHeight / 2')
        page.wait_for_function("""() => [...document.querySelectorAll('li[aria-posinset]')].some(row => {
          const pos = Number(row.getAttribute('aria-posinset'))
          return pos > 450 && pos < 550
        })""")
        center = listing.evaluate("""list => {
          const top = list.getBoundingClientRect().top + list.clientHeight / 2
          const row = [...list.querySelectorAll('li[aria-posinset]')].find(
            el => el.getBoundingClientRect().top >= top)
          return Number(row.getAttribute('aria-posinset'))
        }""")
        assert 450 < center < 550, center
        target = listing.locator(f'li[aria-posinset="{center}"] .sn-note-card')
        target.scroll_into_view_if_needed()
        target.focus()
        selected = target.locator('strong').text_content()
        assert selected and selected.startswith('Synthetic note ')
        pos = listing.evaluate('node => node.scrollTop')
        assert pos > 0
        assert target.evaluate('node => node === document.activeElement')
        target.press('Enter')
        wait_title(selected)
        if mobile:
            page.wait_for_function("() => document.activeElement.matches('.sn-tiptap-prosemirror')")
        show_list()
        if not mobile:
            assert target.evaluate('node => node === document.activeElement')
            assert abs(listing.evaluate('node => node.scrollTop') - pos) < 3
        assert target.get_attribute('aria-pressed') == 'true'
        target.press('End')
        last = listing.locator('li[aria-posinset="1000"] .sn-note-card')
        page.wait_for_function("""() => document.activeElement.matches('li[aria-posinset="1000"] .sn-note-card')""")
        assert last.evaluate('node => node === document.activeElement')
        last.press('Home')
        page.wait_for_function("""() => document.activeElement.matches('li[aria-posinset="1"] .sn-note-card')""")
        page.keyboard.press('Tab')
        page.keyboard.press('Shift+Tab')
        assert cards.first.evaluate('node => node === document.activeElement')

        search.fill('Synthetic note 842')
        page.wait_for_function("""() => document.querySelectorAll('.sn-note-card').length === 1
          && document.querySelector('.sn-note-card strong').textContent === 'Synthetic note 842'""")
        context_label = page.locator('.sn-search-context')
        context_label.wait_for()
        assert selected in context_label.inner_text()
        page.keyboard.press('Control+k')
        switcher = page.locator('#quick-switcher-search')
        switcher.fill('Synthetic note 713')
        page.locator('.sn-quick-switcher [role=option]').filter(has_text='Synthetic note 713').first.wait_for()
        switcher.press('Enter')
        wait_title('Synthetic note 713')
        show_list()
        assert 'Synthetic note 713' in context_label.inner_text()
        search.press('Escape')
        wait_for_window()
        assert search.input_value() == '' and search.evaluate('node => node === document.activeElement')
        assert context_label.count() == 0

        create_folder = 'Новая папка верхнего уровня' if ru else 'New root folder'
        page.get_by_role('button', name=create_folder, exact=True).click()
        name = page.locator('dialog form input')
        name.fill('Archive')
        name.press('Enter')
        folder = page.locator('.sn-folder-tree__row').filter(has_text='Archive')
        folder.wait_for()
        undo = page.locator('.sn-operation-receipt').get_by_role(
            'button', name='Отменить' if ru else 'Undo', exact=True)

        def check_move():
            page.wait_for_function("count => document.querySelector('.sn-folder-tree__row .sn-folder-tree__count')?.textContent === count", arg='1')
            undo.click()
            page.wait_for_function("count => document.querySelector('.sn-folder-tree__row .sn-folder-tree__count')?.textContent === count", arg='0')
            undo.wait_for(state='detached')

        # Move via keyboard and menu, then exercise native drag and drop.
        first = page.locator('.sn-note-card-wrap').first
        first.locator('.sn-note-card__actions-trigger').press('Enter')
        first.get_by_role('menuitem').first.press('Enter')
        page.locator('.sn-move-folder-list button').filter(has_text='Archive').press('Enter')
        check_move()
        if not mobile:
            first.scroll_into_view_if_needed()
            first.drag_to(folder)
            check_move()
        wait_for_window()
        assert 1 < cards.count() < 100
        assert not errors, errors
        print(json.dumps({'locale': locale, 'viewport': size, 'cards': cards.count(),
                          'searchEscape': True, 'switcherOutsideFilter': True,
                          'keyboardMoveUndo': True, 'scrollFocus': True, 'dragUndo': None if mobile else True}), flush=True)
    except Exception:
        print(json.dumps({'locale': locale, 'viewport': size, 'errors': errors,
                          'active': page.locator('.sn-note-card[aria-pressed=true] strong').all_text_contents(),
                          'editor': page.locator('#sn-editor-title').evaluate_all('nodes => nodes.map(n => n.value)'),
                          'focus': page.evaluate('document.activeElement.className')}), flush=True)
        raise
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--bench', action='store_true')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        with playwright.chromium.launch() as browser:
            if args.bench:
                bench(browser)
            else:
                # A rebuild can replace a lazy chunk while a test is navigating.
                # Serve one immutable set of production files for all four runs.
                with tempfile.TemporaryDirectory(prefix='umbra-stage3-dist-') as tmp:
                    snapshot = shutil.copytree('dist', Path(tmp) / 'dist')
                    with local_site(snapshot) as origin:
                        for lang in ['en', 'ru']:
                            for narrow in [False, True]:
                                exercise(browser, origin, lang, narrow)
