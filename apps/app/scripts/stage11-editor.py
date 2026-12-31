"""Cold create and touch/keyboard regression. Run against a local production build."""
import argparse
import json
from pathlib import Path
from runpy import run_path
from playwright.sync_api import sync_playwright

local_site = run_path(str(Path(__file__).with_name("stage3-browser.py")))["local_site"]
body = ".sn-tiptap-prosemirror[contenteditable=true]"


def check(browser, url, width, height):
    errors = []
    context = browser.new_context(viewport=dict(width=width, height=height), has_touch=True,
                                  locale="en", service_workers="block")
    try:
        page = context.new_page()
        page.route("**/*", lambda route: route.continue_()
                   if route.request.url.startswith(url) else route.abort())
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url)
        create = page.locator('button[aria-label="Create note"]').first
        create.wait_for()
        page.evaluate("""() => {
          window.times = {}
          document.addEventListener("click", () => {
            const start = performance.now()
            const tick = () => {
              const node = document.querySelector(".sn-tiptap-prosemirror[contenteditable=true]")
              if (node?.offsetHeight) times.ready ??= performance.now() - start
              if (node && node === document.activeElement) times.focus = performance.now() - start
              else if (performance.now() - start < 12000) requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          }, {once:true, capture:true})
        }""")
        create.tap()
        editor = page.locator(body)
        try:
            page.wait_for_function("() => !!times.focus", timeout=14000)
        except Exception:
            if errors:
                raise AssertionError(errors)
            raise
        keyboard = page.keyboard
        states = []

        def record(step):
            state = editor.evaluate("""e => ({
                empty:e.editor.state.selection.empty, focused:document.activeElement===e,
                active:document.activeElement.tagName, selected:getSelection().toString(),
                text:e.innerText
            })""")
            states.append(dict(step=step, **state))
            return state

        keyboard.insert_text("Book the room.")
        for delay in [0, 450]:
            keyboard.press("Enter")
            keyboard.insert_text("Bring projector")
            keyboard.press("Shift+Home")
            assert record("selected")["selected"] == "Bring projector"
            page.locator(".sn-editor-toolbar").get_by_role("button", name="Bold", exact=True).tap()
            record("bold")
            if delay:
                page.wait_for_timeout(delay)
            keyboard.press("End")
            end = record("end")
            assert end["focused"] and end["empty"], states
            keyboard.press("Enter")
            keyboard.press("Control+b")
            keyboard.insert_text("Quorum")
            assert "Bring projector" in record("typed")["text"]
        keyboard.press("Control+s")
        page.wait_for_function("""async () => {
          const db = await new Promise(resolve => {
            const req = indexedDB.open('silicon-nostalgia-local')
            req.onsuccess = () => resolve(req.result)
          })
          try {
            const rows = await new Promise(resolve => {
              const q = db.transaction('notes').objectStore('notes').getAll()
              q.onsuccess = () => resolve(q.result)
            })
            return rows[0]?.document.split('Bring projector').length === 3
          } finally { db.close() }
        }""")
        times = page.evaluate("times")
        page.reload()
        tabs = page.locator(".sn-tab-bar__tab")
        page.locator('.sn-note-list-shell').wait_for(state='attached')
        if width < 960:
            tabs.nth(1).tap()
        editor.wait_for()
        assert record("reload")["text"].count("Bring projector") == 2, states
        assert not errors, errors
        return dict(width=width, timesMs=times, states=states)
    finally:
        context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    args = parser.parse_args()
    with local_site(str(args.dist.resolve())) as site, sync_playwright() as pw:
        chromium = pw.chromium.launch()
        try:
            for size in [(390, 844), (1440, 900)]:
                print(json.dumps(check(chromium, site, *size)), flush=True)
        finally:
            chromium.close()
