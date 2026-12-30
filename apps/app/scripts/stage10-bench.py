"""Compare local production builds in fresh Chromium processes. Run from apps/app.

python3 scripts/stage10-bench.py --dist dist --sizes 1000 10000 --repeats 3
python3 scripts/stage10-bench.py --dist dist --mode input --repeats 3
python3 scripts/stage10-bench.py --dist dist --mode edit --sizes 10000 --repeats 3
JSON goes to stdout, progress to stderr. All times are milliseconds. The startup
clock begins at navigation, not at process launch. Frame intervals measure rAF
callbacks during scripted scrolling, not GPU presentation or physical input lag.
"""
import argparse
import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

local_site = runpy.run_path(str(Path(__file__).with_name("stage3-browser.py")))["local_site"]
VIEWPORT = {"width": 1440, "height": 900}
MARKER = "ОРБИТА-ЧЕРНОВИК-729"
EDITOR = ".sn-tiptap-prosemirror[contenteditable=true]"

# The app creates the schema, identity and a valid note. Replace it on a blank
# same-origin page, with no open app subscriptions. Only the oldest note has the
# marker, beyond the preview. Project separate lowercased fields as Dexie does.
SEED = r"""async ({count, large, marker}) => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('silicon-nostalgia-local')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const names = ['notes', 'noteList', 'noteSearch', 'noteOps', 'opHistory']
  const sentences = [
    'На северном участке после дождя вода поднялась на семь сантиметров. Завтра повторим замеры у моста.',
    'В журнале сверить время снимков, номера образцов и координаты каждой точки. Отдельно отметить смену датчика.',
    'The afternoon readings agreed with the reference gauge. Keep the original files alongside the field notes.',
    'Перед выездом проверить запас батареек, зарядить навигатор и распечатать новую схему маршрута.'
  ]
  await new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite')
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error || Error('expected a single synthetic note'))
    const notes = tx.objectStore('notes')
    const request = notes.getAll()
    request.onsuccess = () => {
      if (request.result.length !== 1) return tx.abort()
      const template = request.result[0]
      for (const name of names) tx.objectStore(name).clear()
      for (let i = 0; i < count; i++) {
        const id = 'bench_' + i
        const title = 'Field notes ' + i
        const time = new Date(1700000000000 - i * 60000).toISOString()
        const tags = i % 3 === 1 ? ['Маршрут', 'Sector ' + (i % 17)] : []
        const properties = JSON.stringify({kind:'standard', tags, markers:[],
          status:i % 5 === 2 ? 'review' : 'none'})
        const parts = Array.from({length:large ? 1000 : 3 + i % 3}, (_, j) =>
          (j === 0 ? 'Точка ' + i + '. ' : 'Замер ' + j + '. ') + sentences[(i+j) % 4])
        if (i === count - 1 && !large) parts[parts.length-1] += ' ' + marker
        const body = parts.join(' ')
        const preview = body.slice(0, 180)
        const searchText = body.slice(0, 100000).toLocaleLowerCase()
        const document = JSON.stringify({schemaVersion:1, editor:'tiptap', content:{type:'doc',
          content:parts.map(text => ({type:'paragraph', content:[{type:'text', text}]}))}})
        const row = {...template, id, title, properties, document, preview, searchText,
          updatedAt:time, createdAt:time, syncStatus:'synced', lastOpId:null}
        notes.add(row)
        const {isLocked, parentFolderId, updatedAt, deletedAt, lastOpId, localRevision,
               remoteRevision, baseRemoteRevision, syncStatus} = row
        tx.objectStore('noteList').add({id, title, preview, properties, isLocked, parentFolderId,
          updatedAt, deletedAt, lastOpId, localRevision, remoteRevision, baseRemoteRevision, syncStatus})
        tx.objectStore('noteSearch').add({id, fields:[title.toLocaleLowerCase(), searchText,
          ...tags.map(tag => tag.toLocaleLowerCase())]})
      }
    }
  })
  db.close()
}"""

# Start each measurement on the trusted event in the renderer. A switched title
# alone is insufficient: the new editable paragraph must also be present.
OBSERVE = r"""(() => {
  const cards = document.getElementsByClassName('sn-note-card')
  const title = i => 'Field notes ' + i
  const ready = i => document.getElementById('sn-editor-title')?.value === title(i)
    && document.querySelector('.sn-tiptap-prosemirror[contenteditable=true]')
         ?.firstElementChild?.textContent.startsWith('Точка ' + i + '. ')
  const sample = window.bench = {switchMs:[]}
  let expected = 0, clicked, searched
  document.addEventListener('click', event => {
    const card = event.target.closest('.sn-note-card')
    if (!card) return
    expected = Number(card.querySelector('strong').textContent.split(' ').pop())
    clicked = performance.now()
  }, true)
  document.addEventListener('input', event => {
    if (event.target.matches('.sn-note-list-shell input[type=search]') && event.target.value)
      searched = performance.now()
  }, true)
  new MutationObserver(() => {
    if (sample.shellMs === undefined && document.querySelector('.sn-note-list-shell'))
      sample.shellMs = performance.now()
    if (expected !== null && ready(expected)) {
      const now = performance.now()
      if (clicked === undefined) sample.editorMs = now
      else sample.switchMs.push(now - clicked)
      expected = null
    }
    if (searched !== undefined && cards.length === 1 &&
        cards[0].querySelector('strong').textContent === title(sample.last) &&
        !document.querySelector('.sn-note-list[aria-busy=true]')) {
      sample.searchBodyMs = performance.now() - searched
      searched = undefined
    }
  }).observe(document, {childList:true, subtree:true, attributes:true, characterData:true})
})()"""

# Count live nodes outside the timed scroll loop. CDP's document-wide count
# also includes detached nodes which depend on the timing of garbage collection.
DOM = """() => {
  let nodes = 1
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL)
  while (walker.nextNode()) nodes++
  return {nodes, elements:document.getElementsByTagName('*').length,
    cards:document.getElementsByClassName('sn-note-card').length}
}"""

SCROLL = """async list => {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const start = list.scrollTop
  const step = Math.min(90, (list.scrollHeight - list.clientHeight - start) / 60)
  if (step <= 0) throw Error('fixture does not overflow the list')
  const intervals = []
  await frame()
  let previous = performance.now()
  for (let i = 1; i <= 60; i++) {
    list.scrollTop = start + i * step
    await frame()
    const now = performance.now()
    intervals.push(now - previous)
    previous = now
  }
  const pixels = list.scrollTop - start
  if (pixels <= 0) throw Error('scroll did not advance')
  return {pixels, frameIntervalsMs:intervals, fps:60000 / intervals.reduce((a,b) => a+b),
    p95Ms:[...intervals].sort((a,b) => a-b)[56], over25Ms:intervals.filter(t => t > 25).length}
}"""

# Both content-visibility and measured virtual rows can change the scroll
# extent as the last items are rendered. Require two consecutive visible frames.
EDGE = """async (list, index) => {
  const start = performance.now()
  const cards = list.getElementsByClassName('sn-note-card')
  let stable = 0
  for (let i = 0; i < 90; i++) {
    list.scrollTop = index ? list.scrollHeight : 0
    await new Promise(resolve => requestAnimationFrame(resolve))
    const node = cards[index ? cards.length - 1 : 0]
    const bounds = list.getBoundingClientRect()
    const rect = node?.getBoundingClientRect()
    const gap = index ? list.scrollHeight - list.clientHeight - list.scrollTop : list.scrollTop
    const visible = rect && rect.bottom > bounds.top && rect.top < bounds.bottom && rect.height > 0
    stable = visible && Math.abs(gap) <= 1 &&
      node.querySelector('strong').textContent === 'Field notes ' + index ? stable + 1 : 0
    if (stable === 2) return {visible:true, index, scrollTop:list.scrollTop,
      cards:cards.length, elapsedMs:performance.now() - start}
  }
  throw Error('could not reach note ' + index)
}"""

# Only the input scenario instruments serialization. Observe the natural
# debounce and the actual write transaction, without forcing save or blur.
INPUT = """(root, {token, paragraphs, trackReads}) => {
  if (root.querySelectorAll('p').length !== paragraphs) throw Error('unexpected document length')
  const data = window.inputBench = {keys:[], stringifyMs:[], documentToJsonMs:[], longTasksMs:[]}
  if (trackReads) {
    data.metadataReads = []
    for (const source of [IDBObjectStore, IDBIndex]) {
      for (const method of ['get', 'getAll', 'getAllKeys', 'openCursor', 'openKeyCursor']) {
        const read = source.prototype[method]
        source.prototype[method] = function(...args) {
          const req = read.apply(this, args)
          const store = this.objectStore ?? this
          if (store.name === 'noteList' && store.transaction.mode === 'readonly') {
            req.addEventListener('success', () => {
              data.metadataReads.push({method, rows:Array.isArray(req.result)
                ? req.result.length : Number(req.result != null)})
            })
          }
          return req
        }
      }
    }
  }
  const observer = new MutationObserver(() => {
    if (!document.querySelector('.sn-note-card__preview')?.textContent.includes(token)) return
    data.lastKeyToPreviewMs = performance.now() - data.keys.at(-1).start
    observer.disconnect()
  })
  observer.observe(document.querySelector('.sn-note-list'), {childList:true, characterData:true, subtree:true})
  new PerformanceObserver(list => {
    for (const task of list.getEntries()) data.longTasksMs.push(task.duration)
  }).observe({type:'longtask'})
  root.addEventListener('beforeinput', () => {
    const key = {start:performance.now()}
    data.keys.push(key)
    requestAnimationFrame(() => {
      key.toFrameMs = performance.now() - key.start
      requestAnimationFrame(() => { key.toSecondFrameMs = performance.now() - key.start })
    })
  }, true)
  root.addEventListener('input', () => {
    const key = data.keys.at(-1)
    if (key) key.toInputMs = performance.now() - key.start
  }, true)
  const proto = root.editor?.state.doc.constructor.prototype
  data.proseMirrorHook = !!proto
  if (proto) {
    const toJSON = proto.toJSON
    proto.toJSON = function(...args) {
      if (this.type.name !== 'doc') return toJSON.apply(this, args)
      const start = performance.now()
      const result = toJSON.apply(this, args)
      data.documentToJsonMs.push(performance.now() - start)
      return result
    }
  }
  const stringify = JSON.stringify
  JSON.stringify = function(value, ...args) {
    if (value?.editor !== 'tiptap' && value?.type !== 'doc' && value?.kind !== 'note.snapshot')
      return stringify(value, ...args)
    const start = performance.now()
    const result = stringify(value, ...args)
    data.stringifyMs.push(performance.now() - start)
    return result
  }
  for (const name of ['put', 'add']) {
    const original = IDBObjectStore.prototype[name]
    IDBObjectStore.prototype[name] = function(row, ...args) {
      const request = original.call(this, row, ...args)
      if (this.name === 'notes' && row?.id === 'bench_0' && row.document?.includes(token)) {
        const last = data.keys.at(-1).start
        data.lastKeyToWriteMs = performance.now() - last
        this.transaction.addEventListener('complete', () => {
          data.lastKeyToCommitMs = performance.now() - last
        }, {once:true})
      }
      return request
    }
  }
}"""

VERIFY_SAVE = """async ({token, paragraphs}) => {
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const db = await read(indexedDB.open('silicon-nostalgia-local'))
  const tx = db.transaction(['notes', 'noteOps'])
  const [note, ops] = await Promise.all([read(tx.objectStore('notes').get('bench_0')),
    read(tx.objectStore('noteOps').getAll())])
  db.close()
  const op = ops.find(row => row.opId === note.lastOpId && row.noteId === note.id)
  const body = JSON.parse(note.document).content.content
  const history = op && JSON.parse(op.payload).note.document.content.content
  for (const blocks of [body, history]) {
    if (blocks?.length !== paragraphs || !blocks[0].content[0].text.startsWith(token))
      throw Error('missing typed prefix or truncated note in IndexedDB')
  }
  return {...inputBench, paragraphs:body.length, operations:ops.length, revision:note.localRevision}
}"""


def open_page(chromium, profile, url):
    context = chromium.launch_persistent_context(
        profile, headless=True, locale="en", viewport=VIEWPORT, service_workers="block",
        args=["--disable-background-networking", "--disable-component-update",
              "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    )
    try:
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(url) else route.abort())
        # No WebSocket is needed for these production builds.
        if hasattr(context, "route_web_socket"):
            context.route_web_socket("**/*", lambda socket: socket.close())
        else:
            context.add_init_script("window.WebSocket = class { constructor() { throw Error('offline') } }")
        page = context.pages[0]
        page.set_default_timeout(90000)
        return page
    except Exception:
        context.close()
        raise


def seed_profile(chromium, profile, url, count, large):
    page = open_page(chromium, profile, url)
    try:
        page.goto(url)
        page.locator('button[aria-label="Create note"]').first.click()
        page.locator(EDITOR).wait_for()
        blank = url + "__seed__"
        page.route(blank, lambda route: route.fulfill(content_type="text/html", body="<title>Seed</title>"))
        page.goto(blank)
        page.evaluate(SEED, dict(count=count, large=large, marker=MARKER))
    finally:
        page.context.close()


def measure_list(page, count):
    listing = page.locator(".sn-note-list")
    cards = listing.locator(".sn-note-card")
    page.evaluate("last => { bench.last = last }", count - 1)
    cards.nth(1).wait_for()
    initial = page.evaluate(DOM)
    for step, index in enumerate((1, 0, 1), 1):
        cards.nth(index).click()
        page.wait_for_function("n => bench.switchMs.length === n", arg=step)
    scroll = listing.evaluate(SCROLL)
    end = listing.evaluate(EDGE, count - 1)
    top = listing.evaluate(EDGE, 0)
    after = page.evaluate(DOM)
    search = page.locator(".sn-note-list-shell input[type=search]")
    search.fill(MARKER)
    page.wait_for_function("() => bench.searchBodyMs !== undefined")
    search.press("Escape")
    page.wait_for_function("""() => !document.querySelector('.sn-search-status')
      && document.getElementsByClassName('sn-note-card').length > 1""")
    if not search.evaluate("node => !node.value && node === document.activeElement"):
        raise RuntimeError("Search clear lost keyboard focus")
    return dict(initial=initial, afterScroll=after, scroll=scroll, lastRow=end, firstRow=top)


def measure_input(page, paragraphs=1000, track_reads=False):
    token = "pico729x"
    editor = page.locator(EDITOR)
    editor.focus()
    page.keyboard.press("Control+Home")
    settings = dict(token=token, paragraphs=paragraphs, trackReads=track_reads)
    editor.evaluate(INPUT, settings)
    page.keyboard.type(token, delay=55)
    page.wait_for_function("() => inputBench.lastKeyToCommitMs !== undefined", timeout=15000)
    page.wait_for_function("() => inputBench.lastKeyToPreviewMs !== undefined", timeout=30000)
    result = page.evaluate(VERIFY_SAVE, settings)
    if len(result["keys"]) != len(token):
        raise RuntimeError("Unexpected number of input events")
    if track_reads and (result['operations'] != 1 or not result['metadataReads']):
        raise RuntimeError('Expected one persisted operation and an observed metadata refresh')
    return dict(input=result)


def measure(chromium, profile, url, count, large, first=False, edit=False):
    page = open_page(chromium, profile, url)
    errors = []
    try:
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script(OBSERVE)
        page.goto(url)
        page.wait_for_function("() => bench.editorMs !== undefined")
        page.evaluate("""async () => {
          await document.fonts.ready
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        }""")
        if edit:
            # Distinguish editing an already published list from racing startup.
            page.locator('.sn-note-card').nth(1).wait_for()
            details = measure_input(page, 3, track_reads=True)
        else:
            details = measure_input(page, 3 if first else 1000) if large or first else measure_list(page, count)
        if errors:
            raise RuntimeError(errors)
        return dict(browser=page.evaluate("navigator.userAgent"), **page.evaluate("window.bench"), **details)
    finally:
        page.context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    parser.add_argument("--sizes", type=int, nargs="+", default=[1000, 10000])
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--mode", choices=["list", "input", "first", "edit"], default="list",
                        help="input uses one note with 1000 paragraphs, ignoring --sizes")
    args = parser.parse_args()
    if not (args.dist / "index.html").is_file():
        parser.error("--dist must contain a production index.html")
    large = args.mode == "input"
    if args.repeats < 1 or (not large and min(args.sizes) < 20):
        parser.error("use at least one repeat and at least 20 notes for scrolling")

    report = dict(dist=str(args.dist), mode=args.mode, viewport=VIEWPORT, repeats=args.repeats,
                  units="ms", samples=[])
    with local_site(str(args.dist.resolve())) as url, sync_playwright() as pw:
        for count in ([1] if large else args.sizes):
            with TemporaryDirectory(prefix="umbra-bench-") as root:
                for repeat in range(1, args.repeats + 1):
                    print(f"{args.mode} {count} notes, run {repeat}/{args.repeats}", file=sys.stderr)
                    # List probes are read-only. Input changes the document, so
                    # each repeat needs its own freshly seeded profile.
                    edits = args.mode != "list"
                    profile = str(Path(root) / str(repeat if edits else 0))
                    if edits or repeat == 1:
                        seed_profile(pw.chromium, profile, url, count, large)
                    sample = measure(pw.chromium, profile, url, count, large,
                                     first=args.mode == 'first', edit=args.mode == 'edit')
                    report["samples"].append(dict(notes=count, repeat=repeat, **sample))
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
