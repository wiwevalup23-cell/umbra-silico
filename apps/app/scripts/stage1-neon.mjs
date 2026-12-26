import { execFile, execFileSync } from 'node:child_process'
import console from 'node:console'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { build as viteBuild } from 'vite'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(scriptDir, '..')
const distDir = path.join(appDir, 'dist')

const mimeTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.webmanifest', 'application/manifest+json'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
])

function parseArgs(argv) {
  const args = {
    out: null,
    port: 5175,
    skipBuild: false,
    verifyN3: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--out' && argv[i + 1]) {
      args.out = argv[++i]
    } else if (token === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]) || 5175
    } else if (token === '--skip-build') {
      args.skipBuild = true
    } else if (token === '--verify-n3') {
      args.verifyN3 = true
    }
  }

  return args
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

function round(value, digits = 2) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function summarizeSeries(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    median: round(median(sorted)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    runs: values.map((v) => round(v)),
  }
}

function gzipSize(buffer) {
  return zlib.gzipSync(buffer, { level: 9 }).length
}

function normalizeDistAsset(ref) {
  return ref.replace(/^\//, '').replace(/^\.\//, '')
}

function collectStaticJsImports(relPath, visited = new Set()) {
  if (visited.has(relPath)) {
    return visited
  }
  const fullPath = path.join(distDir, relPath)
  if (!fs.existsSync(fullPath)) {
    return visited
  }
  visited.add(relPath)
  const source = fs.readFileSync(fullPath, 'utf8')
  const staticImportPattern =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]|import\s*['"](\.[^'"]+\.js)['"]/g
  let match
  while ((match = staticImportPattern.exec(source)) !== null) {
    const specifier = match[1] ?? match[2]
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(relPath), specifier),
    )
    collectStaticJsImports(resolved, visited)
  }
  return visited
}

function analyzeBundle() {
  const htmlPath = path.join(distDir, 'index.html')
  const html = fs.readFileSync(htmlPath, 'utf8')
  const entryScripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) =>
    normalizeDistAsset(m[1]),
  )
  const modulePreloads = [
    ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+\.js)"/g),
  ].map((m) => normalizeDistAsset(m[1]))
  const initialStyles = [
    ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/g),
  ].map((m) => normalizeDistAsset(m[1]))

  const initialJsSet = new Set()
  for (const ref of [...entryScripts, ...modulePreloads]) {
    collectStaticJsImports(ref, initialJsSet)
  }
  const initialCssSet = new Set(initialStyles)

  const assetsDir = path.join(distDir, 'assets')
  const allAssetFiles = fs
    .readdirSync(assetsDir)
    .filter((name) => name.endsWith('.js') || name.endsWith('.css'))
    .map((name) => `assets/${name}`)
    .sort()

  const runtimeMarkers = [
    ['tiptap-runtime', /TextStyleKit|getStyleProperty|tiptap-prosemirror|TipTap|@tiptap/],
    ['prosemirror', /prosemirror/i],
    ['katex-css', /\.katex-mathml|\.katex\s*\{/],
    ['katex-runtime', /katex-mathml|KaTeX_Main/],
    ['Dexie', /\bDexie\b/],
    ['supabase', /supabase/i],
  ]

  function inspectAsset(relPath) {
    const buf = fs.readFileSync(path.join(distDir, relPath))
    const text = buf.toString('utf8')
    const markers = runtimeMarkers
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name)
    return {
      file: relPath,
      bytes: buf.length,
      gzipBytes: gzipSize(buf),
      markers,
    }
  }

  const entryJs = entryScripts.map(inspectAsset)
  const initialStaticJs = [...initialJsSet].sort().map(inspectAsset)
  const initialCss = [...initialCssSet].sort().map(inspectAsset)
  const deferredJs = allAssetFiles
    .filter((f) => f.endsWith('.js') && !initialJsSet.has(f))
    .map(inspectAsset)
  const deferredCss = allAssetFiles
    .filter((f) => f.endsWith('.css') && !initialCssSet.has(f))
    .map(inspectAsset)

  const sum = (items, key) => items.reduce((acc, item) => acc + item[key], 0)

  const swInfo = inspectSwManifest()
  const swText = swInfo.swText ?? ''
  const swPrecacheMatches = {
    hasSw: swInfo.hasSw,
    totalEntries: swInfo.entries.length,
    conflictingDuplicateUrls: swInfo.conflictingDuplicates.map((d) => d.url),
    cachesCss: [...initialCss, ...deferredCss].every((c) => swText.includes(c.file)),
    cachesKatexFonts: swText.includes('KaTeX_Main-Regular'),
    cachesEditorChunk: deferredJs
      .filter((c) => c.file.includes('editor') || c.file.includes('chat'))
      .every((c) => swText.includes(c.file)),
  }

  return {
    entryJs,
    initialStaticJs,
    initialStaticJsTotals: {
      bytes: sum(initialStaticJs, 'bytes'),
      gzipBytes: sum(initialStaticJs, 'gzipBytes'),
    },
    initialCss,
    initialCssTotals: {
      bytes: sum(initialCss, 'bytes'),
      gzipBytes: sum(initialCss, 'gzipBytes'),
    },
    deferredJs,
    deferredJsTotals: {
      bytes: sum(deferredJs, 'bytes'),
      gzipBytes: sum(deferredJs, 'gzipBytes'),
    },
    deferredCss,
    deferredCssTotals: {
      bytes: sum(deferredCss, 'bytes'),
      gzipBytes: sum(deferredCss, 'gzipBytes'),
    },
    initialStaticMarkers: [
      ...new Set([
        ...initialStaticJs.flatMap((x) => x.markers),
        ...initialCss.flatMap((x) => x.markers),
      ]),
    ],
    swPrecacheMatches,
  }
}

function inspectSwManifest() {
  const swPath = path.join(distDir, 'sw.js')
  if (!fs.existsSync(swPath)) {
    return { hasSw: false, conflictingDuplicates: [], entries: [] }
  }
  const swText = fs.readFileSync(swPath, 'utf8')
  const match = swText.match(/precacheAndRoute\((\[[\s\S]*?\]),\{\}\)/)
  if (!match) {
    return { hasSw: true, conflictingDuplicates: [], entries: [] }
  }
  const entries = JSON.parse(
    match[1].replace(/([{,])(\s*)(url|revision):/g, '$1$2"$3":'),
  )
  const byUrl = new Map()
  for (const entry of entries) {
    const revs = byUrl.get(entry.url) ?? []
    revs.push(entry.revision)
    byUrl.set(entry.url, revs)
  }
  const conflictingDuplicates = []
  for (const [url, revs] of byUrl) {
    if (new Set(revs).size > 1) {
      conflictingDuplicates.push({ url, revisions: revs })
    }
  }
  return { hasSw: true, conflictingDuplicates, entries, swText }
}

function deduplicateSwText(swText) {
  return swText.replace(
    /precacheAndRoute\((\[[\s\S]*?\]),\{\}\)/,
    (_full, rawArray) => {
      const entries = JSON.parse(
        rawArray.replace(/([{,])(\s*)(url|revision):/g, '$1$2"$3":'),
      )
      const deduped = new Map()
      for (const entry of entries) {
        const existing = deduped.get(entry.url)
        if (!existing || (existing.revision === null && entry.revision !== null)) {
          deduped.set(entry.url, entry)
        }
      }
      return `precacheAndRoute(${JSON.stringify([...deduped.values()])},{})`
    },
  )
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.closeAllConnections?.()
    server.close(resolve)
  })
}

function startStaticServer(rootDir, port, options = {}) {
  const { deduplicateSw = false } = options
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new globalThis.URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '')
      if (!rel) {
        rel = 'index.html'
      }
      let filePath = path.join(rootDir, rel)
      if (!filePath.startsWith(rootDir)) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(rootDir, 'index.html')
      }
      const ext = path.extname(filePath).toLowerCase()
      res.setHeader('Content-Type', mimeTypes.get(ext) ?? 'application/octet-stream')
      res.setHeader('Cache-Control', 'no-store')
      if (deduplicateSw && rel === 'sw.js') {
        res.end(deduplicateSwText(fs.readFileSync(filePath, 'utf8')))
        return
      }
      fs.createReadStream(filePath).pipe(res)
    })
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

async function buildListHarness(outDir) {
  await viteBuild({
    configFile: path.join(appDir, 'vite.config.ts'),
    root: appDir,
    logLevel: 'silent',
    build: {
      emptyOutDir: true,
      outDir,
      rollupOptions: {
        input: path.join(scriptDir, 'stage1-neon-list.html'),
      },
    },
  })
}

function runPythonPlaywright(pythonCode, payload) {
  const pyBin = fs.existsSync('/home/sega/miniconda3/bin/python')
    ? '/home/sega/miniconda3/bin/python'
    : 'python3'
  return new Promise((resolve, reject) => {
    execFile(
      pyBin,
      ['-c', pythonCode],
      {
        encoding: 'utf8',
        env: { ...process.env, STAGE1_PAYLOAD: JSON.stringify(payload) },
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${error.message}\n${stderr}`))
          return
        }
        const marker = 'STAGE1_PY_RESULT:'
        const line = stdout
          .split('\n')
          .find((entry) => entry.startsWith(marker))
        if (!line) {
          reject(new Error(`Playwright helper returned no marker:\n${stdout}\n${stderr}`))
          return
        }
        resolve(JSON.parse(line.slice(marker.length)))
      },
    )
  })
}

async function runChromiumListBenchmark(port) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'umbra-stage1-neon-list-'))
  try {
    await buildListHarness(tempRoot)
    const server = await startStaticServer(tempRoot, port)
    try {
      const pyScript = `
import json, os, tempfile
from playwright.sync_api import sync_playwright

cfg = json.loads(os.environ["STAGE1_PAYLOAD"])
port = cfg["port"]
warmups = cfg["warmups"]
runs = cfg["runs"]
results = {}

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    version = browser.version
    for locale in ["ru", "en"]:
        context = browser.new_context(locale=locale, viewport={"width": 1280, "height": 840})
        page = context.new_page()
        url = f"http://127.0.0.1:{port}/scripts/stage1-neon-list.html?locale={locale}&count=1000"
        page.goto(url, wait_until="networkidle")
        page.wait_for_function("() => Boolean(window.__STAGE1_LIST__ && window.__STAGE1_LIST__.ready)")
        card_count = page.evaluate("() => document.querySelectorAll('.sn-note-card').length")
        for _ in range(warmups):
            page.evaluate("() => window.__STAGE1_LIST__.updateFirstRow()")
        commit_runs = []
        frame_runs = []
        for _ in range(runs):
            m = page.evaluate("() => window.__STAGE1_LIST__.updateFirstRow()")
            commit_runs.append(m["reactCommitMs"])
            frame_runs.append(m["frameMs"])
        results[locale] = {
            "cardCount": card_count,
            "commitRuns": commit_runs,
            "frameRuns": frame_runs,
        }
        context.close()
    browser.close()

print("STAGE1_PY_RESULT:" + json.dumps({"chromiumVersion": version, "results": results}))
`
      const raw = await runPythonPlaywright(pyScript, { port, warmups: 3, runs: 9 })
      return {
        chromiumVersion: raw.chromiumVersion,
        warmups: 3,
        measuredRuns: 9,
        ru: {
          cardCount: raw.results.ru.cardCount,
          reactCommitMs: summarizeSeries(raw.results.ru.commitRuns),
          frameToPaintMs: summarizeSeries(raw.results.ru.frameRuns),
        },
        en: {
          cardCount: raw.results.en.cardCount,
          reactCommitMs: summarizeSeries(raw.results.en.commitRuns),
          frameToPaintMs: summarizeSeries(raw.results.en.frameRuns),
        },
      }
    } finally {
      await closeServer(server)
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function runChromiumAppOpenAndN3(port, verifyN3) {
  const server = await startStaticServer(distDir, port)
  try {
    const pyScript = `
import json, os, tempfile, time
from playwright.sync_api import sync_playwright

cfg = json.loads(os.environ["STAGE1_PAYLOAD"])
port = cfg["port"]
verify_n3 = cfg["verifyN3"]
warmups = cfg["warmups"]
runs = cfg["runs"]

open_shell_ms = []
dcl_ms = []
load_ms = []
first_run_network = None
n3_report = None

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    version = browser.version
    url = f"http://127.0.0.1:{port}/"

    for idx in range(warmups + runs):
        context = browser.new_context(locale="ru", viewport={"width": 1280, "height": 840})
        page = context.new_page()
        js_reqs = []
        css_reqs = []
        def on_response(resp):
            u = resp.url
            if "/assets/" in u:
                body = resp.body()
                entry = {"url": u.split("/")[-1], "bytes": len(body), "status": resp.status}
                if u.endswith(".js"):
                    js_reqs.append(entry)
                elif u.endswith(".css"):
                    css_reqs.append(entry)
        if idx == warmups:
            page.on("response", on_response)
        t0 = time.perf_counter()
        page.goto(url, wait_until="load")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        shell_elapsed = (time.perf_counter() - t0) * 1000.0
        nav = page.evaluate("""() => {
            const e = performance.getEntriesByType('navigation')[0];
            return e ? { dcl: e.domContentLoadedEventEnd, load: e.loadEventEnd } : { dcl: 0, load: 0 };
        }""")
        if idx >= warmups:
            open_shell_ms.append(shell_elapsed)
            dcl_ms.append(nav["dcl"])
            load_ms.append(nav["load"])
        if idx == warmups:
            first_run_network = {
                "initialJsRequests": js_reqs,
                "initialCssRequests": css_reqs,
            }
        context.close()

    if verify_n3:
        n3_report = {}

        def seed_and_check_first_open(mode):
            context = browser.new_context(locale="ru", viewport={"width": 1280, "height": 840})
            page = context.new_page()
            loaded_css = []
            page.on("response", lambda r: loaded_css.append(r.url.split("/")[-1]) if r.url.endswith(".css") else None)
            page.goto(url, wait_until="networkidle")
            page.wait_for_selector(".sn-note-list-shell", timeout=15000)
            css_before_open = list(loaded_css)
            katex_rules_before = page.evaluate("""() => {
                let count = 0;
                for (const sheet of document.styleSheets) {
                    try {
                        for (const rule of sheet.cssRules) {
                            if (rule.cssText && rule.cssText.includes('.katex')) count++;
                        }
                    } catch {}
                }
                return count;
            }""")
            # Seed one note with formula + one chat with formula via IndexedDB or UI
            # Using UI: click create note or open templates -> chat
            if mode == "editor-first":
                page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
                page.wait_for_selector(".ProseMirror", timeout=15000)
            else:
                page.keyboard.press("Control+k")
                page.wait_for_selector(".sn-quick-switcher", timeout=10000)
                page.locator('.sn-quick-switcher button[id$="action-template"]').click()
                page.wait_for_selector(".sn-template-picker", timeout=10000)
                page.locator('button[data-template="chat"]').click()
                page.wait_for_selector(".sn-chat-shell", timeout=15000)
            page.wait_for_timeout(400)
            katex_rules_after = page.evaluate("""() => {
                let count = 0;
                for (const sheet of document.styleSheets) {
                    try {
                        for (const rule of sheet.cssRules) {
                            if (rule.cssText && rule.cssText.includes('.katex')) count++;
                        }
                    } catch {}
                }
                return count;
            }""")
            # Render an actual inline formula in the opened surface to verify KaTeX CSS & font styling
            if mode == "editor-first":
                page.locator('.ProseMirror').click()
                page.keyboard.type("Formula $$E=mc^2$$ ")
                page.wait_for_selector(".ProseMirror .katex", timeout=10000)
            else:
                page.locator('.sn-chat-composer .ProseMirror').click()
                page.keyboard.type("Check $$E=mc^2$$ ")
                page.keyboard.press("Enter")
                page.wait_for_selector(".sn-chat-bubble .katex", timeout=10000)
            formula_check_first = page.evaluate("""async () => {
                await document.fonts.ready;
                const el = document.querySelector('.katex-mathml');
                const katexFonts = [...document.fonts].filter(f => f.family.includes('KaTeX') && f.status === 'loaded').map(f => f.family);
                if (!el) return { present: false, mathmlPosition: null, loadedKatexFonts: katexFonts };
                return { present: true, mathmlPosition: getComputedStyle(el).position, loadedKatexFonts: [...new Set(katexFonts)] };
            }""")
            # Check switching to the other surface
            if mode == "editor-first":
                page.keyboard.press("Control+k")
                page.wait_for_selector(".sn-quick-switcher", timeout=10000)
                page.locator('.sn-quick-switcher button[id$="action-template"]').click()
                page.wait_for_selector(".sn-template-picker", timeout=10000)
                page.locator('button[data-template="chat"]').click()
                page.wait_for_selector(".sn-chat-shell", timeout=15000)
                page.locator('.sn-chat-composer .ProseMirror').click()
                page.keyboard.type("Switch $$a^2+b^2=c^2$$ ")
                page.keyboard.press("Enter")
                page.wait_for_selector(".sn-chat-bubble .katex", timeout=10000)
            else:
                page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
                page.wait_for_selector(".ProseMirror", timeout=15000)
                page.locator('.ProseMirror').click()
                page.keyboard.type("Editor $$x^2+1$$ ")
                page.wait_for_selector(".ProseMirror .katex", timeout=10000)
            page.wait_for_timeout(300)
            katex_rules_after_switch = page.evaluate("""() => {
                let count = 0;
                for (const sheet of document.styleSheets) {
                    try {
                        for (const rule of sheet.cssRules) {
                            if (rule.cssText && rule.cssText.includes('.katex')) count++;
                        }
                    } catch {}
                }
                return count;
            }""")
            formula_check_switch = page.evaluate("""async () => {
                await document.fonts.ready;
                const el = document.querySelector('.katex-mathml');
                const katexFonts = [...document.fonts].filter(f => f.family.includes('KaTeX') && f.status === 'loaded').map(f => f.family);
                if (!el) return { present: false, mathmlPosition: null, loadedKatexFonts: katexFonts };
                return { present: true, mathmlPosition: getComputedStyle(el).position, loadedKatexFonts: [...new Set(katexFonts)] };
            }""")
            css_after_switch = list(loaded_css)
            context.close()
            return {
                "cssBeforeOpen": css_before_open,
                "katexRulesBeforeOpen": katex_rules_before,
                "katexRulesAfterFirstOpen": katex_rules_after,
                "formulaCheckFirst": formula_check_first,
                "katexRulesAfterSwitch": katex_rules_after_switch,
                "formulaCheckSwitch": formula_check_switch,
                "cssAfterSwitch": css_after_switch,
            }

        n3_report["editorFirst"] = seed_and_check_first_open("editor-first")
        n3_report["chatFirst"] = seed_and_check_first_open("chat-first")

        # Raw dist/sw.js offline probe (reports pre-existing vite.config.ts conflict honestly)
        with tempfile.TemporaryDirectory(prefix="umbra-pwa-raw-") as profile_dir:
            ctx = p.chromium.launch_persistent_context(
                profile_dir,
                headless=True,
                locale="ru",
                viewport={"width": 1280, "height": 840},
                service_workers="allow",
            )
            page = ctx.new_page()
            page.goto(url, wait_until="networkidle")
            page.wait_for_selector(".sn-note-list-shell", timeout=15000)
            page.wait_for_timeout(1200)
            raw_caches = page.evaluate("async () => await caches.keys()")
            ctx.set_offline(True)
            raw_offline_ok = True
            raw_offline_error = None
            try:
                page.reload(wait_until="load", timeout=5000)
            except Exception as exc:
                raw_offline_ok = False
                raw_offline_error = str(exc).splitlines()[0]
            n3_report["rawDistPwaOffline"] = {
                "cacheKeys": raw_caches,
                "reloadOfflineOk": raw_offline_ok,
                "error": raw_offline_error,
            }
            ctx.close()

    browser.close()

print("STAGE1_PY_RESULT:" + json.dumps({
    "chromiumVersion": version,
    "openShellMs": open_shell_ms,
    "dclMs": dcl_ms,
    "loadMs": load_ms,
    "firstRunNetwork": first_run_network,
    "n3Report": n3_report,
}))
`
    const raw = await runPythonPlaywright(pyScript, {
      port,
      verifyN3,
      warmups: 3,
      runs: 7,
    })

    let deduplicatedSwOffline = null
    if (verifyN3) {
      await closeServer(server)
      const dedupServer = await startStaticServer(distDir, port, { deduplicateSw: true })
      try {
        const pyOffline = `
import json, os, tempfile
from playwright.sync_api import sync_playwright

cfg = json.loads(os.environ["STAGE1_PAYLOAD"])
url = f"http://127.0.0.1:{cfg['port']}/"

with sync_playwright() as p, tempfile.TemporaryDirectory(prefix="umbra-pwa-dedup-") as profile_dir:
    ctx = p.chromium.launch_persistent_context(
        profile_dir,
        headless=True,
        locale="ru",
        viewport={"width": 1280, "height": 840},
        service_workers="allow",
    )
    page = ctx.new_page()
    page.goto(url, wait_until="networkidle")
    page.wait_for_selector(".sn-note-list-shell", timeout=15000)
    page.wait_for_function(
        "async () => (await caches.keys()).some(k => k.includes('precache')) && Boolean(navigator.serviceWorker.controller)",
        timeout=20000,
    )
    cache_summary = page.evaluate("""async () => {
        const ks = await caches.keys();
        const out = {};
        for (const k of ks) out[k] = (await (await caches.open(k)).keys()).length;
        return out;
    }""")
    # Create a note with a formula online, let autosave persist to IndexedDB
    page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
    page.wait_for_selector(".ProseMirror", timeout=15000)
    page.locator(".ProseMirror").click()
    page.keyboard.type("Offline $$E=mc^2$$ ")
    page.wait_for_selector(".ProseMirror .katex", timeout=10000)
    page.wait_for_timeout(1200)
    # Go offline and reload into the persisted note + open a new chat offline
    ctx.set_offline(True)
    page.reload(wait_until="load")
    page.wait_for_selector(".ProseMirror .katex", timeout=15000)
    page.wait_for_timeout(400)
    editor_offline = page.evaluate("""async () => {
        await document.fonts.ready;
        const mathml = document.querySelector('.katex-mathml');
        const katexFonts = [...document.fonts].filter(f => f.family.includes('KaTeX') && f.status === 'loaded').map(f => f.family);
        return {
            hasFormula: Boolean(document.querySelector('.ProseMirror .katex')),
            mathmlPosition: mathml ? getComputedStyle(mathml).position : null,
            loadedKatexFonts: [...new Set(katexFonts)],
            online: navigator.onLine,
        };
    }""")
    # Also switch to a new chat while completely offline and render a formula there
    page.keyboard.press("Control+k")
    page.wait_for_selector(".sn-quick-switcher", timeout=10000)
    page.locator('.sn-quick-switcher button[id$="action-template"]').click()
    page.wait_for_selector(".sn-template-picker", timeout=10000)
    page.locator('button[data-template="chat"]').click()
    page.wait_for_selector(".sn-chat-shell", timeout=15000)
    page.locator('.sn-chat-composer .ProseMirror').click()
    page.keyboard.type("Offline chat $$a^2+b^2=c^2$$ ")
    page.keyboard.press("Enter")
    page.wait_for_selector(".sn-chat-bubble .katex", timeout=10000)
    chat_offline = page.evaluate("""async () => {
        await document.fonts.ready;
        const mathml = document.querySelector('.sn-chat-bubble .katex-mathml');
        const katexFonts = [...document.fonts].filter(f => f.family.includes('KaTeX') && f.status === 'loaded').map(f => f.family);
        return {
            hasFormula: Boolean(document.querySelector('.sn-chat-bubble .katex')),
            mathmlPosition: mathml ? getComputedStyle(mathml).position : null,
            loadedKatexFonts: [...new Set(katexFonts)],
            online: navigator.onLine,
        };
    }""")
    ctx.close()

print("STAGE1_PY_RESULT:" + json.dumps({
    "cacheSummary": cache_summary,
    "editorOffline": editor_offline,
    "chatOffline": chat_offline,
}))
`
        deduplicatedSwOffline = await runPythonPlaywright(pyOffline, { port })
      } finally {
        await closeServer(dedupServer)
      }
      return {
        chromiumVersion: raw.chromiumVersion,
        warmups: 3,
        measuredRuns: 7,
        shellReadyMs: summarizeSeries(raw.openShellMs),
        domContentLoadedMs: summarizeSeries(raw.dclMs),
        loadMs: summarizeSeries(raw.loadMs),
        firstRunNetwork: raw.firstRunNetwork,
        n3Report: { ...raw.n3Report, deduplicatedSwOffline },
      }
    }

    return {
      chromiumVersion: raw.chromiumVersion,
      warmups: 3,
      measuredRuns: 7,
      shellReadyMs: summarizeSeries(raw.openShellMs),
      domContentLoadedMs: summarizeSeries(raw.dclMs),
      loadMs: summarizeSeries(raw.loadMs),
      firstRunNetwork: raw.firstRunNetwork,
      n3Report: raw.n3Report,
    }
  } finally {
    await closeServer(server)
  }
}

async function runFormatterBenchmark() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'umbra-stage1-neon-i18n-'))
  try {
    await viteBuild({
      configFile: path.join(appDir, 'vite.config.ts'),
      root: appDir,
      logLevel: 'silent',
      build: {
        emptyOutDir: true,
        outDir: tempDir,
        lib: {
          entry: path.join(appDir, 'src/shared/i18n/index.ts'),
          formats: ['es'],
          fileName: () => 'i18n.mjs',
        },
        minify: false,
      },
    })
    const { createTranslator } = await import(path.join(tempDir, 'i18n.mjs'))
    const now = Date.now()
    const dayMs = 86_400_000
    const dates = Array.from({ length: 1000 }, (_, i) =>
      new Date(now - i * dayMs).toISOString(),
    )
    const optionSets = [
      { hour: '2-digit', minute: '2-digit', hour12: false },
      { day: '2-digit', month: 'short' },
      { day: '2-digit', month: '2-digit', year: '2-digit' },
    ]
    const warmups = 3
    const runs = 9
    const byLocale = {}

    for (const locale of ['ru', 'en']) {
      const tr = createTranslator(locale)
      const runBatch = () => {
        const t0 = performance.now()
        let checksum = 0
        for (let i = 0; i < dates.length; i += 1) {
          const opts = optionSets[i % optionSets.length]
          checksum += tr.formatDateTime(dates[i], opts).length
        }
        return { ms: performance.now() - t0, checksum }
      }
      for (let w = 0; w < warmups; w += 1) runBatch()
      const samples = []
      let checksum = 0
      for (let r = 0; r < runs; r += 1) {
        const sample = runBatch()
        samples.push(sample.ms)
        checksum = sample.checksum
      }
      byLocale[locale] = {
        ...summarizeSeries(samples),
        callsPerRun: dates.length,
        checksum,
      }
    }
    return { warmups, measuredRuns: runs, nodeVersion: process.version, ...byLocale }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  if (!args.skipBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: appDir, stdio: 'inherit' })
  }

  const bundle = analyzeBundle()
  const formatter = await runFormatterBenchmark()
  const chromiumList = await runChromiumListBenchmark(args.port)
  const chromiumAppOpen = await runChromiumAppOpenAndN3(args.port, args.verifyN3)

  const report = {
    measuredAt: new Date().toISOString(),
    gitHead: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: appDir,
      encoding: 'utf8',
    }).trim(),
    nodeVersion: process.version,
    platform: `${os.platform()} ${os.arch()}`,
    loadAvg: os.loadavg().map((v) => round(v, 2)),
    port: args.port,
    bundle,
    formatter1000Calls: formatter,
    chromiumList1000Update: chromiumList,
    chromiumAppColdOpen: chromiumAppOpen,
  }

  const formatted = JSON.stringify(report, null, 2)
  if (args.out) {
    fs.writeFileSync(args.out, formatted, 'utf8')
  }
  console.log(formatted)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
