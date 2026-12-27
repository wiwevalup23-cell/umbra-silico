"""Run from apps/app with Python Playwright and local, synthetic data only."""
import argparse
import json
import runpy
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


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--bench', action='store_true', required=True)
    args = parser.parse_args()
    with sync_playwright() as playwright:
        with playwright.chromium.launch() as browser:
            bench(browser)
