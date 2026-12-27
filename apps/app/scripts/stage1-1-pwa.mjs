// Run from apps/app: node scripts/stage1-1-pwa.mjs --port 5185
// Verifies unaltered generated dist/sw.js (clean install, update between two
// real builds on one origin, real Cache Storage contents, offline reload,
// editor-first & chat-first lazy KaTeX/fonts/images, RU/EN locales, narrow
// mobile viewport, initial static import graph, and VITE_BASE_PATH subpath).
import { execFile, execFileSync } from 'node:child_process'
import console from 'node:console'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as viteBuild } from 'vite'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(scriptDir, '..')
const distDir = path.join(appDir, 'dist')

const mimeTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
])

function parseArgs(argv) {
  const args = {
    out: null,
    port: 5185,
    skipBuild: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]) || 5185
    } else if (token === '--out' && argv[i + 1]) {
      args.out = argv[++i]
    } else if (token === '--skip-build') {
      args.skipBuild = true
    }
  }
  return args
}

function resolvePythonBinary() {
  return process.env.PLAYWRIGHT_PYTHON || process.env.PYTHON || 'python3'
}

function parsePrecacheManifest(swText) {
  const match = swText.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,\s*\{\s*\}\s*\)/)
  if (!match) {
    throw new Error('precacheAndRoute([...]) missing from generated sw.js')
  }
  return JSON.parse(match[1].replace(/([{,])(\s*)(url|revision):/g, '$1$2"$3":'))
}

function collectStaticJsImports(rootDir, relPath, visited = new Set()) {
  if (visited.has(relPath)) return visited
  const fullPath = path.join(rootDir, relPath)
  if (!fs.existsSync(fullPath)) return visited
  visited.add(relPath)
  const source = fs.readFileSync(fullPath, 'utf8')
  const pattern =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]|import\s*['"](\.[^'"]+\.js)['"]/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    const specifier = match[1] ?? match[2]
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(relPath), specifier),
    )
    collectStaticJsImports(rootDir, resolved, visited)
  }
  return visited
}

function auditBuildDir(rootDir, basePath = '/') {
  const swPath = path.join(rootDir, 'sw.js')
  if (!fs.existsSync(swPath)) {
    throw new Error(`Missing generated service worker: ${swPath}`)
  }
  const swText = fs.readFileSync(swPath, 'utf8')
  const entries = parsePrecacheManifest(swText)
  if (entries.length === 0) {
    throw new Error(`Empty precache manifest in ${swPath}`)
  }

  const byUrl = new Map()
  for (const entry of entries) {
    const revs = byUrl.get(entry.url) ?? []
    revs.push(entry.revision)
    byUrl.set(entry.url, revs)
  }

  const duplicates = []
  const conflicts = []
  for (const [url, revs] of byUrl) {
    if (revs.length > 1) duplicates.push({ url, revisions: revs })
    if (new Set(revs).size > 1) conflicts.push({ url, revisions: revs })
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Conflicting precache revisions in ${swPath}: ${JSON.stringify(conflicts)}`,
    )
  }
  if (duplicates.length > 0) {
    throw new Error(
      `Duplicate precache URLs in ${swPath}: ${JSON.stringify(duplicates)}`,
    )
  }

  const expectedFallback = `${basePath}index.html`
  if (!swText.includes(`createHandlerBoundToURL("${expectedFallback}")`)) {
    throw new Error(`Expected navigateFallback "${expectedFallback}" in ${swPath}`)
  }

  const urls = [...byUrl.keys()]
  const jpgs = urls.filter((u) => /^assets\/fons\/.*\.jpg$/.test(u))
  if (jpgs.length < 6) {
    throw new Error(`Expected 6 JPG backgrounds in precache, found ${jpgs.length}`)
  }
  const indexEntry = entries.find((e) => e.url === 'index.html')
  if (!indexEntry || !indexEntry.revision) {
    throw new Error('index.html precache entry is missing a revision')
  }

  // Audit initial static JS/CSS import graph from index.html.
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8')
  const stripBase = (href) =>
    href.startsWith(basePath) ? href.slice(basePath.length) : href.replace(/^\/+/, '')
  const entryScripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) =>
    stripBase(m[1]),
  )
  const preloads = [
    ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+\.js)"/g),
  ].map((m) => stripBase(m[1]))
  const initialCss = [
    ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/g),
  ].map((m) => stripBase(m[1]))

  const browserAdapter = entries.find(({ url }) => url.startsWith('assets/browser-stores-'))
  const desktopAdapter = entries.find(({ url }) => url.startsWith('assets/tauri-stores-'))
  if (!browserAdapter || desktopAdapter) {
    throw new Error('Browser precache must include Dexie and exclude the desktop adapter')
  }
  const staticJs = new Set()
  for (const ref of [...entryScripts, ...preloads]) {
    collectStaticJsImports(rootDir, ref, staticJs)
  }
  for (const jsFile of staticJs) {
    const text = fs.readFileSync(path.join(rootDir, jsFile), 'utf8')
    if (/DexieError|execute_sqlite_transaction|plugin:fs\|/.test(text)) {
      throw new Error('Storage adapter in initial JS graph: ' + jsFile)
    }
    if (/TextStyleKit|getStyleProperty|tiptap-prosemirror|prosemirror/i.test(text)) {
      throw new Error(`Initial static JS chunk ${jsFile} contains TipTap/ProseMirror`)
    }
  }
  for (const cssFile of initialCss) {
    const text = fs.readFileSync(path.join(rootDir, cssFile), 'utf8')
    if (/\.katex-mathml|\.katex\s*\{/.test(text)) {
      throw new Error(`Initial CSS ${cssFile} eagerly bundles KaTeX styles`)
    }
  }

  return {
    totalEntries: entries.length,
    uniqueUrls: byUrl.size,
    duplicateCount: duplicates.length,
    conflictCount: conflicts.length,
    jpgCount: jpgs.length,
    indexRevision: indexEntry.revision,
    initialStaticJs: [...staticJs].sort(),
    initialStaticJsBytes: [...staticJs].reduce(
      (sum, file) => sum + fs.statSync(path.join(rootDir, file)).size, 0,
    ),
    browserAdapter: browserAdapter.url,
    initialCss: [...initialCss].sort(),
    navigateFallback: expectedFallback,
  }
}

async function buildUpdateVariant(outDir, markerValue) {
  // Produces a genuine second production build with VitePWA generating an
  // unaltered sw.js whose index.html revision differs from Build 1.
  const baseConfigModule = await import(pathToFileURL(path.join(appDir, 'vite.config.ts')).href)
  const baseConfig = baseConfigModule.default
  await viteBuild({
    ...baseConfig,
    configFile: false,
    root: appDir,
    logLevel: 'silent',
    plugins: [
      ...(baseConfig.plugins ?? []),
      {
        name: 'stage11-build-marker',
        transformIndexHtml(html) {
          return html.replace(
            '</head>',
            `  <meta name="x-umbra-build" content="${markerValue}" />\n  </head>`,
          )
        },
      },
    ],
    build: {
      ...(baseConfig.build ?? {}),
      emptyOutDir: true,
      outDir,
    },
  })
}

function buildSubpathVariant(outDir, basePath) {
  const viteBin = path.join(appDir, 'node_modules', '.bin', 'vite')
  execFileSync(viteBin, ['build', '--outDir', outDir, '--emptyOutDir'], {
    cwd: appDir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      VITE_BASE_PATH: basePath,
    },
    stdio: 'pipe',
  })
}

function createSwappableStaticServer(initialRootDir, port, basePath = '/') {
  let currentRootDir = initialRootDir
  const normalizedBase = basePath.endsWith('/') ? basePath : `${basePath}/`

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new globalThis.URL(req.url ?? '/', `http://127.0.0.1:${port}`)

      // Control endpoint used only by the test harness to hot-swap Build 1 -> Build 2
      // on the exact same origin without modifying any SW response bytes.
      if (reqUrl.pathname === '/__harness_switch_build2' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          const parsed = JSON.parse(body)
          currentRootDir = parsed.rootDir
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
        })
        return
      }

      if (!reqUrl.pathname.startsWith(normalizedBase)) {
        res.statusCode = 404
        res.end('Not found outside base path')
        return
      }

      let rel = decodeURIComponent(reqUrl.pathname.slice(normalizedBase.length)).replace(
        /^\/+/,
        '',
      )
      if (!rel) {
        rel = 'index.html'
      }

      let filePath = path.join(currentRootDir, rel)
      if (!filePath.startsWith(currentRootDir)) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        // Real missing asset requests must 404; only document navigations fall back.
        if (path.extname(rel)) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        filePath = path.join(currentRootDir, 'index.html')
      }

      const ext = path.extname(filePath).toLowerCase()
      res.setHeader('Content-Type', mimeTypes.get(ext) ?? 'application/octet-stream')
      res.setHeader('Cache-Control', 'no-store')
      fs.createReadStream(filePath).pipe(res)
    })

    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => {
      resolve({
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.()
            server.close(done)
          }),
        setRootDir: (nextRootDir) => {
          currentRootDir = nextRootDir
        },
      })
    })
  })
}

function runPythonPlaywright(pythonCode, payload) {
  const pyBin = resolvePythonBinary()
  return new Promise((resolve, reject) => {
    execFile(
      pyBin,
      ['-c', pythonCode],
      {
        encoding: 'utf8',
        env: { ...process.env, STAGE11_PWA_PAYLOAD: JSON.stringify(payload) },
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${error.message}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
          return
        }
        const marker = 'STAGE11_PWA_RESULT:'
        const line = stdout.split('\n').find((entry) => entry.startsWith(marker))
        if (!line) {
          reject(new Error(`Playwright verification returned no marker:\n${stdout}\n${stderr}`))
          return
        }
        resolve(JSON.parse(line.slice(marker.length)))
      },
    )
  })
}

async function runBrowserSuite({
  port,
  build2Dir,
  subpathDir,
  basePath,
  expectedPrecacheCount,
  expectedSubpathPrecacheCount,
}) {
  const rootServer = await createSwappableStaticServer(distDir, port, '/')
  try {
    const pyScript = `
import json, os, tempfile, urllib.request
from playwright.sync_api import sync_playwright

cfg = json.loads(os.environ["STAGE11_PWA_PAYLOAD"])
port = cfg["port"]
build2_dir = cfg["build2Dir"]
png_path = cfg["sampleImagePath"]
expected_precache_count = cfg["expectedPrecacheCount"]
root_url = f"http://127.0.0.1:{port}/"

def wait_for_real_precache(page, expected_count, expected_scope_suffix="/"):
    info = page.evaluate(
        """async ([expectedCount, scopeSuffix]) => {
            const deadline = Date.now() + 25000;
            let last = null;
            while (Date.now() < deadline) {
                const reg = 'serviceWorker' in navigator
                    ? await navigator.serviceWorker.getRegistration()
                    : null;
                const keys = await caches.keys();
                const cachesDetail = {};
                const precacheUrls = [];
                for (const key of keys) {
                    const cache = await caches.open(key);
                    const reqs = await cache.keys();
                    cachesDetail[key] = reqs.length;
                    if (key.includes('precache')) {
                        for (const r of reqs) precacheUrls.push(r.url);
                    }
                }
                last = {
                    scope: reg ? reg.scope : null,
                    activeState: reg && reg.active ? reg.active.state : null,
                    hasInstalling: Boolean(reg && reg.installing),
                    hasWaiting: Boolean(reg && reg.waiting),
                    scriptURL: reg && reg.active ? reg.active.scriptURL : null,
                    hasController: Boolean(navigator.serviceWorker.controller),
                    pwaRegistered: document.documentElement.dataset.pwaRegistered || null,
                    pwaOfflineReady: document.documentElement.dataset.pwaOfflineReady || null,
                    cachesDetail,
                    precacheCount: precacheUrls.length,
                    hasBrowserAdapter: precacheUrls.some((u) => u.includes('/assets/browser-stores-')),
                    hasDesktopAdapter: precacheUrls.some((u) => u.includes('/assets/tauri-stores-')),
                    hasJpgInCache: precacheUrls.some((u) => u.includes('assets/fons/') && u.includes('.jpg')),
                    hasEditorChunkInCache: precacheUrls.some((u) => u.includes('/assets/editor-')),
                    hasChatChunkInCache: precacheUrls.some((u) => u.includes('/assets/chat-')),
                    hasKatexCssInCache: precacheUrls.some((u) => u.includes('/assets/document-') && u.includes('.css')),
                    hasKatexFontInCache: precacheUrls.some((u) => u.includes('KaTeX_Main-Regular')),
                    indexCacheEntry: precacheUrls.find((u) => u.includes('index.html')) || null,
                };
                if (
                    last.activeState === 'activated' &&
                    !last.hasInstalling &&
                    !last.hasWaiting &&
                    last.scope &&
                    last.scope.endsWith(scopeSuffix) &&
                    last.hasController &&
                    last.precacheCount >= expectedCount
                ) {
                    return last;
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return last;
        }""",
        [expected_count, expected_scope_suffix],
    )
    if not info or info["precacheCount"] < expected_count or info["activeState"] != "activated" or not info["hasController"]:
        raise RuntimeError(f"Service worker precache did not complete: {info}")
    if not (info["hasJpgInCache"] and info["hasEditorChunkInCache"] and info["hasChatChunkInCache"] and info["hasKatexCssInCache"] and info["hasKatexFontInCache"]):
        raise RuntimeError(f"Missing required offline assets in precache: {info}")
    assert info["hasBrowserAdapter"] and not info["hasDesktopAdapter"], info
    return info

def check_formula_and_fonts(page, selector):
    res = page.evaluate("""async (sel) => {
        await document.fonts.ready;
        const container = document.querySelector(sel);
        const mathml = container ? container.querySelector('.katex-mathml') : null;
        const katexFonts = [...document.fonts]
            .filter((f) => f.family.includes('KaTeX') && f.status === 'loaded')
            .map((f) => f.family);
        return {
            present: Boolean(container),
            mathmlPosition: mathml ? getComputedStyle(mathml).position : null,
            loadedKatexFonts: [...new Set(katexFonts)].sort(),
            online: navigator.onLine,
        };
    }""", selector)
    if not res["present"] or res["mathmlPosition"] != "absolute" or not res["loadedKatexFonts"]:
        raise RuntimeError(f"Formula/KaTeX verification failed for {selector}: {res}")
    return res

def count_katex_rules(page):
    return page.evaluate("""() => {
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

def check_gallery_offline(page, mobile=False):
    assert page.evaluate("() => !navigator.onLine")
    if mobile:
        page.locator(".sn-tab-bar__tab").nth(2).click()
    elif page.locator(".sn-rail--inspector").is_visible():
        page.locator(".sn-rail--inspector").click()
    page.locator(".sn-inspector-tab").nth(1).click()
    thumb = page.locator(".sn-note-gallery__thumb")
    thumb.wait_for(state="visible")
    page.wait_for_function("""() => {
        const img = document.querySelector('.sn-note-gallery__thumb img');
        return img?.complete && img.naturalWidth > 0 && img.src.startsWith('blob:');
    }""")
    assert thumb.get_attribute("aria-label")
    thumb.press("Enter")
    page.wait_for_selector(".sn-image-block--flash.sn-image-block--selected img", timeout=5000)
    if mobile:
        assert page.locator(".sn-tab-bar__tab").nth(1).get_attribute("aria-current") == "page"
    return {"thumbnail": True, "keyboardReveal": True}

def switch_server_to_build2():
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/__harness_switch_build2",
        data=json.dumps({"rootDir": build2_dir}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        assert resp.status == 200

report = {}

with sync_playwright() as p:
    # 1) Clean install (RU) + Editor-first + image import + offline reload + Chat offline
    with tempfile.TemporaryDirectory(prefix="umbra-s11-editor-") as profile_dir:
        ctx = p.chromium.launch_persistent_context(
            profile_dir,
            headless=True,
            locale="ru",
            viewport={"width": 1280, "height": 840},
            service_workers="allow",
        )
        page = ctx.new_page()
        console_errors = []
        page.on("pageerror", lambda e: console_errors.append(str(e)))
        page.goto(root_url, wait_until="networkidle")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        katex_before = count_katex_rules(page)
        precache_info = wait_for_real_precache(page, expected_precache_count, "/")

        # Brand image check online
        emblem_ok = page.evaluate("""() => {
            const img = document.querySelector('.sn-brand-emblem__image');
            return Boolean(img && img.complete && img.naturalWidth > 0);
        }""")
        assert emblem_ok, "Brand emblem image did not load"

        # Open Editor first, type formula, import synthetic PNG image
        page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
        page.wait_for_selector(".ProseMirror", timeout=15000)
        page.locator(".ProseMirror").click()
        page.keyboard.type("Editor first $$E=mc^2$$ ")
        page.wait_for_selector(".ProseMirror .katex", timeout=10000)
        page.locator('input[type="file"][accept*="image/png"]').set_input_files(png_path)
        page.wait_for_selector(".ProseMirror img", timeout=15000)
        page.wait_for_function(
            """() => {
                const img = document.querySelector('.ProseMirror img');
                return Boolean(img && img.complete && img.naturalWidth > 0);
            }""",
            timeout=15000,
        )
        page.keyboard.press("Control+s")
        page.wait_for_timeout(1200)

        # Go offline and reload
        ctx.set_offline(True)
        page.reload(wait_until="load")
        page.wait_for_selector(".ProseMirror .katex", timeout=15000)
        page.wait_for_selector(".ProseMirror img", timeout=15000)
        page.wait_for_function(
            """() => {
                const img = document.querySelector('.ProseMirror img');
                return Boolean(img && img.complete && img.naturalWidth > 0);
            }""",
            timeout=15000,
        )
        editor_offline = check_formula_and_fonts(page, ".ProseMirror .katex")
        gallery = check_gallery_offline(page)
        # Fetch a precached JPG background while completely offline
        jpg_offline_status = page.evaluate("""async () => {
            const resp = await fetch('/assets/fons/57193110209ccde092dd7e46cb5b5ce7.jpg');
            const blob = await resp.blob();
            return { status: resp.status, size: blob.size };
        }""")
        assert jpg_offline_status["status"] == 200 and jpg_offline_status["size"] > 0, jpg_offline_status

        # Open a new Chat while completely offline and render a formula
        page.keyboard.press("Control+k")
        page.wait_for_selector(".sn-quick-switcher", timeout=10000)
        page.locator('.sn-quick-switcher button[id$="action-template"]').click()
        page.wait_for_selector(".sn-template-picker", timeout=10000)
        page.locator('button[data-template="chat"]').click()
        page.wait_for_selector(".sn-chat-shell", timeout=15000)
        page.locator(".sn-chat-composer .ProseMirror").click()
        page.keyboard.type("Offline chat $$a^2+b^2=c^2$$ ")
        page.keyboard.press("Enter")
        page.wait_for_selector(".sn-chat-bubble .katex", timeout=10000)
        chat_offline = check_formula_and_fonts(page, ".sn-chat-bubble .katex")
        assert not console_errors, f"Unexpected page errors: {console_errors}"

        report["editorFirstOfflineRu"] = {
            "katexRulesBeforeOpen": katex_before,
            "precache": precache_info,
            "editorOffline": editor_offline,
            "jpgOfflineFetch": jpg_offline_status,
            "chatOffline": chat_offline,
            "noteImageLoadedOffline": True,
            "gallery": gallery,
        }
        ctx.close()

    # 2) Clean install (EN) + Chat-first + offline reload + Editor offline
    with tempfile.TemporaryDirectory(prefix="umbra-s11-chat-") as profile_dir:
        ctx = p.chromium.launch_persistent_context(
            profile_dir,
            headless=True,
            locale="en",
            viewport={"width": 1280, "height": 840},
            service_workers="allow",
        )
        page = ctx.new_page()
        console_errors = []
        page.on("pageerror", lambda e: console_errors.append(str(e)))
        page.goto(root_url, wait_until="networkidle")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        katex_before = count_katex_rules(page)
        precache_info = wait_for_real_precache(page, expected_precache_count, "/")

        # Open Chat FIRST
        page.keyboard.press("Control+k")
        page.wait_for_selector(".sn-quick-switcher", timeout=10000)
        page.locator('.sn-quick-switcher button[id$="action-template"]').click()
        page.wait_for_selector(".sn-template-picker", timeout=10000)
        page.locator('button[data-template="chat"]').click()
        page.wait_for_selector(".sn-chat-shell", timeout=15000)
        page.locator(".sn-chat-composer .ProseMirror").click()
        page.keyboard.type("Chat first $$c^2=a^2+b^2$$ ")
        page.keyboard.press("Enter")
        page.wait_for_selector(".sn-chat-bubble .katex", timeout=10000)
        page.wait_for_timeout(800)

        # Go offline and reload -> persisted chat + formula render, then create regular note offline
        ctx.set_offline(True)
        page.reload(wait_until="load")
        page.wait_for_selector(".sn-chat-bubble .katex", timeout=15000)
        chat_offline = check_formula_and_fonts(page, ".sn-chat-bubble .katex")

        page.click('button[aria-label="Create note"], button[aria-label="Создать заметку"]')
        page.wait_for_selector(".ProseMirror", timeout=15000)
        page.locator(".ProseMirror").click()
        page.keyboard.type("Offline editor $$x^2+1$$ ")
        page.wait_for_selector(".ProseMirror .katex", timeout=10000)
        editor_offline = check_formula_and_fonts(page, ".ProseMirror .katex")
        assert not console_errors, f"Unexpected page errors: {console_errors}"

        report["chatFirstOfflineEn"] = {
            "katexRulesBeforeOpen": katex_before,
            "precacheCount": precache_info["precacheCount"],
            "chatOffline": chat_offline,
            "editorOffline": editor_offline,
        }
        ctx.close()

    # 3) Narrow viewport (390x844) in both RU and EN + keyboard Ctrl+K / Escape + offline reload
    narrow_results = {}
    for loc in ["ru", "en"]:
        with tempfile.TemporaryDirectory(prefix=f"umbra-s11-narrow-{loc}-") as profile_dir:
            ctx = p.chromium.launch_persistent_context(
                profile_dir,
                headless=True,
                locale=loc,
                viewport={"width": 390, "height": 844},
                service_workers="allow",
            )
            page = ctx.new_page()
            console_errors = []
            page.on("pageerror", lambda e: console_errors.append(str(e)))
            page.goto(root_url, wait_until="networkidle")
            page.wait_for_selector(".sn-tab-bar", timeout=15000)
            wait_for_real_precache(page, expected_precache_count, "/")

            # Keyboard Ctrl+K open & Escape close
            page.keyboard.press("Control+k")
            page.wait_for_selector(".sn-quick-switcher", timeout=10000)
            page.keyboard.press("Escape")
            page.wait_for_function(
                "() => !document.querySelector('.sn-quick-switcher')",
                timeout=5000,
            )

            # Create note with formula on narrow viewport, reload offline
            page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
            page.wait_for_selector(".ProseMirror", timeout=15000)
            page.locator(".ProseMirror").click()
            page.keyboard.type("Mobile $$\\\\alpha + \\\\beta$$ ")
            page.wait_for_selector(".ProseMirror .katex", timeout=10000)
            page.locator('input[type="file"][accept*="image/png"]').set_input_files(png_path)
            page.wait_for_selector(".ProseMirror .sn-image-block img", timeout=15000)
            page.fill("#sn-editor-title", "Mobile draft " + loc)
            page.keyboard.press("Control+s")
            # The Notes tab is hidden while editing on a narrow screen.
            page.locator(".sn-note-card", has_text="Mobile draft " + loc).first.wait_for(state="attached")

            ctx.set_offline(True)
            page.reload(wait_until="load")
            page.wait_for_selector(".sn-tab-bar", timeout=15000)
            # On narrow screens reload opens on the Notes tab; tap the note to open Editor offline.
            page.locator(".sn-note-card").first.click()
            page.wait_for_selector(".ProseMirror .katex", timeout=15000)
            assert page.input_value("#sn-editor-title") == "Mobile draft " + loc
            formula_mobile = check_formula_and_fonts(page, ".ProseMirror .katex")
            gallery = check_gallery_offline(page, mobile=True)
            assert not console_errors, f"Unexpected narrow page errors ({loc}): {console_errors}"
            narrow_results[loc] = {
                "tabBarVisible": True,
                "keyboardQuickSwitcherOk": True,
                "formulaOffline": formula_mobile,
                "gallery": gallery,
            }
            ctx.close()
    report["narrowViewportOffline"] = narrow_results

    # 4) Update between two real builds on the SAME origin (Build 1 -> Build 2 -> offline)
    with tempfile.TemporaryDirectory(prefix="umbra-s11-update-") as profile_dir:
        ctx = p.chromium.launch_persistent_context(
            profile_dir,
            headless=True,
            locale="en",
            viewport={"width": 1280, "height": 840},
            service_workers="allow",
        )
        page = ctx.new_page()
        page.goto(root_url, wait_until="networkidle")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        before_update = wait_for_real_precache(page, expected_precache_count, "/")
        marker_before = page.evaluate(
            """() => document.querySelector('meta[name="x-umbra-build"]')?.getAttribute('content') || null"""
        )
        assert marker_before is None, f"Unexpected marker in Build 1: {marker_before}"

        # A second client has an unsaved draft. Only this tab's synthetic
        # note writes fail. The service worker and its responses stay real.
        draft = ctx.new_page()
        draft.goto(root_url, wait_until="networkidle")
        draft.click('button[aria-label="Create note"], button[aria-label="Создать заметку"]')
        draft.wait_for_selector("#sn-editor-title")
        draft.evaluate("""() => {
            const put = IDBObjectStore.prototype.put;
            window.restoreWrites = () => { IDBObjectStore.prototype.put = put };
            IDBObjectStore.prototype.put = function (...args) {
                if (this.name === 'notes') {
                    window.failedDraftWrites = (window.failedDraftWrites || 0) + 1;
                    throw new DOMException('Synthetic write failure', 'QuotaExceededError');
                }
                return put.apply(this, args);
            };
        }""")
        draft.locator(".ProseMirror").click()
        draft.keyboard.type("Offline draft body")
        draft.fill("#sn-editor-title", "Draft across update")
        draft.keyboard.press("Control+s")
        draft.wait_for_function("() => window.failedDraftWrites > 0")
        native_prompts = []
        def accept_navigation(dialog):
            native_prompts.append(dialog.type)
            dialog.accept()
        draft.on("dialog", accept_navigation)

        # Hot-swap server root on the SAME origin to Build 2 (unaltered Build 2 sw.js)
        switch_server_to_build2()

        # Trigger browser SW update: registerType='autoUpdate' installs Build 2,
        # skips waiting, claims the client and reloads the page automatically.
        with page.expect_navigation(wait_until="load", timeout=25000):
            page.evaluate("""async () => {
                const reg = await navigator.serviceWorker.getRegistration();
                if (reg) await reg.update();
            }""")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        after_update = wait_for_real_precache(page, expected_precache_count, "/")
        assert after_update["indexCacheEntry"] != before_update["indexCacheEntry"], (
            before_update["indexCacheEntry"],
            after_update["indexCacheEntry"],
        )

        draft.wait_for_function("""() =>
            document.querySelector('#sn-unsaved-dialog-heading') ||
            document.querySelector('meta[name="x-umbra-build"]')
        """, timeout=15000)
        assert draft.locator("#sn-unsaved-dialog-heading").is_visible(), (
            "An update bypassed the unsaved draft prompt", native_prompts
        )
        assert draft.input_value("#sn-editor-title") == "Draft across update"
        assert "Offline draft body" in draft.locator(".ProseMirror").inner_text()
        assert not native_prompts, native_prompts
        draft.evaluate("() => window.restoreWrites()")
        with draft.expect_navigation(wait_until="load", timeout=25000):
            draft.locator(".sn-confirm-dialog__actions button").nth(1).click()
        draft.wait_for_function("""() => document.querySelector('meta[name="x-umbra-build"]') &&
            document.querySelector('#sn-editor-title')?.value === 'Draft across update' &&
            document.querySelector('.ProseMirror')?.textContent.includes('Offline draft body')""")
        assert not native_prompts, native_prompts

        # Go offline and reload: Build 2 MUST be served offline from the updated SW cache
        ctx.set_offline(True)
        page.reload(wait_until="load")
        page.wait_for_selector(".sn-note-list-shell", timeout=15000)
        marker_after_offline = page.evaluate(
            """() => ({ marker: document.querySelector('meta[name="x-umbra-build"]')?.getAttribute('content') || null, online: navigator.onLine })"""
        )
        assert marker_after_offline["marker"] == "v2-update-check", marker_after_offline
        assert marker_after_offline["online"] is False, marker_after_offline

        draft.reload(wait_until="load")
        draft.wait_for_function("""() => !navigator.onLine &&
            document.querySelector('#sn-editor-title')?.value === 'Draft across update' &&
            document.querySelector('.ProseMirror')?.textContent.includes('Offline draft body')""")
        report["draftAcrossUpdate"] = {
            "blockedOnWriteFailure": True, "savedAfterRetry": True, "reopenedOffline": True,
        }

        report["sameOriginSwUpdate"] = {
            "indexCacheEntryBefore": before_update["indexCacheEntry"],
            "indexCacheEntryAfter": after_update["indexCacheEntry"],
            "markerBefore": marker_before,
            "markerAfterOffline": marker_after_offline["marker"],
            "precacheCountAfter": after_update["precacheCount"],
        }
        ctx.close()

print("STAGE11_PWA_RESULT:" + json.dumps(report))
`
    const rootReport = await runPythonPlaywright(pyScript, {
      port,
      build2Dir,
      expectedPrecacheCount,
      sampleImagePath: path.join(appDir, 'public/icons/pwa-icon-192.png'),
    })

    await rootServer.close()

    // 5) VITE_BASE_PATH (/umbra/) real build + unaltered SW + offline reload
    const subpathServer = await createSwappableStaticServer(subpathDir, port, basePath)
    try {
      const pySubpath = `
import json, os, tempfile
from playwright.sync_api import sync_playwright

cfg = json.loads(os.environ["STAGE11_PWA_PAYLOAD"])
port = cfg["port"]
base_path = cfg["basePath"]
subpath_url = f"http://127.0.0.1:{port}{base_path}"

with sync_playwright() as p, tempfile.TemporaryDirectory(prefix="umbra-s11-subpath-") as profile_dir:
    ctx = p.chromium.launch_persistent_context(
        profile_dir,
        headless=True,
        locale="ru",
        viewport={"width": 1280, "height": 840},
        service_workers="allow",
    )
    page = ctx.new_page()
    bad_responses = []
    page.on("response", lambda r: bad_responses.append({"url": r.url, "status": r.status}) if r.status >= 400 else None)
    page.goto(subpath_url, wait_until="networkidle")
    page.wait_for_selector(".sn-note-list-shell", timeout=15000)
    sw_info = page.evaluate(
        """async ([expectedScope, expectedCount]) => {
            const deadline = Date.now() + 25000;
            let last = null;
            while (Date.now() < deadline) {
                const reg = await navigator.serviceWorker.getRegistration();
                const keys = await caches.keys();
                let count = 0;
                for (const key of keys) {
                    if (!key.includes('precache')) continue;
                    count += (await (await caches.open(key)).keys()).length;
                }
                last = {
                    scope: reg ? reg.scope : null,
                    activeState: reg && reg.active ? reg.active.state : null,
                    hasController: Boolean(navigator.serviceWorker.controller),
                    scriptURL: reg && reg.active ? reg.active.scriptURL : null,
                    precacheCount: count,
                };
                if (
                    last.activeState === 'activated' &&
                    last.hasController &&
                    last.scope &&
                    last.scope.endsWith(expectedScope) &&
                    last.precacheCount >= expectedCount
                ) {
                    return last;
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return last;
        }""",
        [base_path, cfg["expectedPrecacheCount"]],
    )
    assert sw_info and sw_info["precacheCount"] >= cfg["expectedPrecacheCount"], sw_info
    assert sw_info["activeState"] == "activated" and sw_info["hasController"], sw_info
    assert sw_info["scope"].endswith(base_path), sw_info
    assert sw_info["scriptURL"].endswith(f"{base_path}sw.js"), sw_info
    assert not bad_responses, f"4xx/5xx responses under VITE_BASE_PATH: {bad_responses}"

    # Create note with formula, save, go offline, reload under /umbra/
    page.click('button[aria-label="Создать заметку"], button[aria-label="Create note"]')
    page.wait_for_selector(".ProseMirror", timeout=15000)
    page.locator(".ProseMirror").click()
    page.keyboard.type("Subpath offline $$E=mc^2$$ ")
    page.wait_for_selector(".ProseMirror .katex", timeout=10000)
    page.keyboard.press("Control+s")
    page.wait_for_timeout(1200)

    ctx.set_offline(True)
    page.reload(wait_until="load")
    page.wait_for_selector(".ProseMirror .katex", timeout=15000)
    offline_state = page.evaluate("""async () => {
        await document.fonts.ready;
        const mathml = document.querySelector('.ProseMirror .katex-mathml');
        const img = document.querySelector('.sn-brand-emblem__image');
        const fonts = [...document.fonts]
            .filter((f) => f.family.includes('KaTeX') && f.status === 'loaded')
            .map((f) => f.family);
        return {
            pathname: location.pathname,
            online: navigator.onLine,
            mathmlPosition: mathml ? getComputedStyle(mathml).position : null,
            emblemLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
            loadedKatexFonts: [...new Set(fonts)].sort(),
        };
    }""")
    assert offline_state["online"] is False, offline_state
    assert offline_state["pathname"].startswith(base_path), offline_state
    assert offline_state["mathmlPosition"] == "absolute", offline_state
    assert offline_state["emblemLoaded"] is True, offline_state
    assert offline_state["loadedKatexFonts"], offline_state
    ctx.close()

print("STAGE11_PWA_RESULT:" + json.dumps({
    "swInfo": sw_info,
    "offlineState": offline_state,
}))
`
      const subpathReport = await runPythonPlaywright(pySubpath, {
        port,
        basePath,
        expectedPrecacheCount: expectedSubpathPrecacheCount,
      })

      return { ...rootReport, subpathBasePathOffline: subpathReport }
    } finally {
      await subpathServer.close()
    }
  } finally {
    await rootServer.close()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const subpathBase = '/umbra/'

  if (!args.skipBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: appDir, stdio: 'inherit' })
  }

  const rootAudit = auditBuildDir(distDir, '/')

  const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'umbra-stage11-pwa-builds-'))
  const build2Dir = path.join(tempWork, 'build2')
  const subpathDir = path.join(tempWork, 'subpath')

  try {
    await buildUpdateVariant(build2Dir, 'v2-update-check')
    const build2Audit = auditBuildDir(build2Dir, '/')
    if (build2Audit.indexRevision === rootAudit.indexRevision) {
      throw new Error('Build 2 produced the same index.html revision as Build 1')
    }

    buildSubpathVariant(subpathDir, subpathBase)
    const subpathAudit = auditBuildDir(subpathDir, subpathBase)

    const browserResults = await runBrowserSuite({
      port: args.port,
      build2Dir,
      subpathDir,
      basePath: subpathBase,
      expectedPrecacheCount: rootAudit.totalEntries,
      expectedSubpathPrecacheCount: subpathAudit.totalEntries,
    })

    const summary = {
      verifiedAt: new Date().toISOString(),
      port: args.port,
      pythonBinary: resolvePythonBinary(),
      nodeVersion: process.version,
      audits: {
        build1Root: rootAudit,
        build2RootUpdate: build2Audit,
        subpathBuild: subpathAudit,
      },
      browser: browserResults,
    }

    const formatted = JSON.stringify(summary, null, 2)
    if (args.out) {
      fs.writeFileSync(args.out, formatted, 'utf8')
    }
    console.log(formatted)
  } finally {
    fs.rmSync(tempWork, { force: true, recursive: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
