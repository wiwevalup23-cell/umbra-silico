"""Verify the first idle load and Ctrl+Home on a blank line in isolated Chromium."""
import argparse
import json
from pathlib import Path
from runpy import run_path

from playwright.sync_api import sync_playwright

journey = run_path(str(Path(__file__).with_name("stage16-journey.py")))
site = journey["site"]


def exercise(browser, url, lang):
    context = browser.new_context(viewport=dict(width=1280, height=720), locale=lang,
                                  service_workers="block", reduced_motion="reduce")
    try:
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
        page.add_init_script("localStorage.setItem('umbra-silico-settings', JSON.stringify({locale:'"
                             + lang + "'}))")
        page.add_init_script(journey["empty_clock"])
        page.goto(url)
        page.locator(".sn-empty-player").wait_for(state="attached")
        page.wait_for_function("() => performance.getEntriesByName('empty-frame').length === 1")
        page.wait_for_timeout(3000)
        delay = page.evaluate(journey["editor_delay"])
        page.evaluate("""() => document.addEventListener('click',
            () => performance.mark('create-click'), {once: true, capture: true})""")
        page.locator(".sn-topbar-actions").get_by_role(
            "button", name="Создать заметку" if lang == "ru" else "Create note", exact=True).click()
        body = page.locator(".sn-tiptap-prosemirror[contenteditable=true]")
        page.wait_for_function("() => document.activeElement?.matches('.sn-tiptap-prosemirror')")
        focus_ms = round(page.evaluate("performance.now()-performance.getEntriesByName('create-click')[0].startTime"))
        body.evaluate("""e => {
          e.editor.commands.setContent('<p></p>' + '<p>line</p>'.repeat(100))
          e.editor.commands.focus('end')
        }""")
        page.keyboard.press("Control+End")
        page.wait_for_function("() => document.querySelector('.sn-editor-panel').scrollTop > 100")
        page.keyboard.press("Control+Home")
        page.wait_for_function("() => document.querySelector('.sn-tiptap-prosemirror').editor.state.selection.from === 1")
        page.wait_for_timeout(250)
        caret = body.evaluate("""e => {
          const first = e.editor.view.coordsAtPos(1)
          const toolbar = document.querySelector('.sn-editor-toolbar').getBoundingClientRect()
          return {gap: Math.round(first.top - toolbar.bottom),
                  height: getSelection().getRangeAt(0).getBoundingClientRect().height}
        }""")
        page.keyboard.insert_text("First")
        assert body.locator("p").first.inner_text() == "First"
        assert not errors, errors
        return dict(locale=lang, preloadDelayMs=delay, clickToFocusMs=focus_ms, **caret)
    finally:
        context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    args = parser.parse_args()
    with site(str(args.dist.resolve())) as url, sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            results = [exercise(browser, url, lang) for lang in ("ru", "en")]
            print(json.dumps(results), flush=True)
            assert all(r["preloadDelayMs"] is not None and r["preloadDelayMs"] >= 350 and r["gap"] >= 0 for r in results)
        finally:
            browser.close()
