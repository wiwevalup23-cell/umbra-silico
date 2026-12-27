"""Run from apps/app after a local-only production build. Needs Playwright Chromium."""
import json
import statistics
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


# The timer starts at navigation. Count actual IndexedDB requests through
# workspace publication, including the four completed migration checks.
observe = """() => {
    let requests = 0
    for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype]) {
        for (const method of ['get', 'getKey', 'getAll', 'getAllKeys', 'openCursor',
                              'openKeyCursor', 'count', 'put', 'add', 'clear', 'delete']) {
            const original = proto[method]
            if (!original) continue
            proto[method] = function(...args) {
                requests++
                return original.apply(this, args)
            }
        }
    }
    window.sample = {}
    const observer = new MutationObserver(() => {
        if (!sample.shellMs && document.querySelector('.sn-note-list-shell')) {
            sample.shellMs = performance.now()
            sample.requests = requests
        }
        if (document.querySelector('.sn-tiptap-prosemirror[contenteditable=true]')) {
            sample.editorMs = performance.now()
            observer.disconnect()
        }
    })
    observer.observe(document, {subtree:true, childList:true, attributes:true})
}"""

seed = """async count => {
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('silicon-nostalgia-local')
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
    await new Promise((resolve, reject) => {
        const tx = db.transaction(['notes','noteOps','noteList','noteSearch','opHistory'], 'readwrite')
        const notes = tx.objectStore('notes')
        const read = notes.getAll()
        read.onsuccess = () => {
            if (read.result.length !== 1) return tx.abort()
            const template = read.result[0]
            notes.clear()
            for (const name of ['noteOps','noteList','noteSearch','opHistory']) tx.objectStore(name).clear()
            for (let i=0; i<count; ++i) {
                const time = new Date(1700000000000 + i).toISOString()
                const row = {...template, id:'bench_'+i, title:'Synthetic note '+i,
                    createdAt:time, updatedAt:time, syncStatus:'synced', lastOpId:null}
                notes.add(row)
                const {document, searchText, encryption, encryptedPayload, ...meta} = row
                tx.objectStore('noteList').add(meta)
                tx.objectStore('noteSearch').add({id: row.id, fields: [row.title.toLocaleLowerCase()]})
            }
        }
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error || Error('expected a single seed note'))
    })
    db.close()
}"""


def measure(browser, url, count):
    with tempfile.TemporaryDirectory(prefix="umbra-stage2-") as profile:
        def launch():
            context = browser.launch_persistent_context(
                profile, headless=True, service_workers="block", locale="en",
                viewport={"width": 1440, "height": 900},
            )
            context.route("**/*", lambda route: route.continue_()
                          if route.request.url.startswith(url) else route.abort())
            return context

        setup = launch()
        try:
            page = setup.pages[0]
            page.goto(url)
            page.locator('button[aria-label="Create note"]').first.click()
            page.wait_for_selector(".sn-tiptap-prosemirror")
            page.evaluate(seed, count)
        finally:
            setup.close()

        samples = []
        for _ in range(3):
            context = launch()
            try:
                page = context.pages[0]
                page.add_init_script("(" + observe + ")()")
                page.goto(url)
                page.wait_for_function("() => sample.shellMs")
                if count:
                    page.wait_for_function("() => sample.editorMs")
                    assert page.locator(".sn-note-card").count() == count
                samples.append(page.evaluate("() => window.sample"))
            finally:
                context.close()
        return {"notes": count, "samples": samples,
                "median": {k: round(statistics.median(s[k] for s in samples), 2)
                           for k in samples[0]}}


if __name__ == "__main__":
    dist = Path("dist").resolve()
    assert (dist / "index.html").is_file()
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(dist))) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/"
            with sync_playwright() as playwright:
                for size in [0, 100, 1000]:
                    print(json.dumps(measure(playwright.chromium, url, size)), flush=True)
        finally:
            server.shutdown()
            thread.join()
