// @vitest-environment node
/// <reference types="node" />

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import viteConfigSource from '../../vite.config.ts?raw'

type PrecacheEntry = {
  revision: string | null
  url: string
}

function parsePrecacheManifest(swText: string): PrecacheEntry[] {
  const match = swText.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,\s*\{\s*\}\s*\)/)
  if (!match) {
    throw new Error('Could not find precacheAndRoute([...]) in generated sw.js')
  }

  return JSON.parse(
    match[1].replace(/([{,])(\s*)(url|revision):/g, '$1$2"$3":'),
  ) as PrecacheEntry[]
}

function collectStaticJsImports(
  rootDir: string,
  relPath: string,
  visited = new Set<string>(),
): Set<string> {
  if (visited.has(relPath)) {
    return visited
  }
  const fullPath = path.join(rootDir, relPath)
  if (!existsSync(fullPath)) {
    return visited
  }
  visited.add(relPath)
  const source = readFileSync(fullPath, 'utf8')
  const pattern =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]|import\s*['"](\.[^'"]+\.js)['"]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    const specifier = match[1] ?? match[2]
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(relPath), specifier),
    )
    collectStaticJsImports(rootDir, resolved, visited)
  }
  return visited
}

function buildIntoTempDir(basePath?: string): { cleanup(): void; outDir: string } {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'umbra-stage11-pwa-test-'))
  const viteBin = path.resolve(process.cwd(), 'node_modules/.bin/vite')
  execFileSync(viteBin, ['build', '--outDir', outDir, '--emptyOutDir'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ...(basePath !== undefined ? { VITE_BASE_PATH: basePath } : {}),
    },
    stdio: 'pipe',
  })
  return {
    outDir,
    cleanup() {
      rmSync(outDir, { force: true, recursive: true })
    },
  }
}

function assertCleanPrecache(outDir: string, expectedNavigateFallback: string) {
  const swPath = path.join(outDir, 'sw.js')
  expect(existsSync(swPath)).toBe(true)
  const swText = readFileSync(swPath, 'utf8')
  expect(swText).toContain(`createHandlerBoundToURL("${expectedNavigateFallback}")`)

  const entries = parsePrecacheManifest(swText)
  expect(entries.length).toBeGreaterThan(0)

  const revisionsByUrl = new Map<string, Array<string | null>>()
  for (const entry of entries) {
    const list = revisionsByUrl.get(entry.url) ?? []
    list.push(entry.revision)
    revisionsByUrl.set(entry.url, list)
  }

  const duplicates = [...revisionsByUrl.entries()].filter(
    ([, revisions]) => revisions.length > 1,
  )
  const conflicts = duplicates.filter(
    ([, revisions]) => new Set(revisions).size > 1,
  )

  expect(conflicts).toEqual([])
  expect(duplicates).toEqual([])

  const urls = new Set(revisionsByUrl.keys())

  // Preserve all public resources including the six JPG backgrounds in assets/fons/.
  const expectedJpgs = [
    'assets/fons/57193110209ccde092dd7e46cb5b5ce7.jpg',
    'assets/fons/5e9cd5cf033e14f5c88f58c78942145e.jpg',
    'assets/fons/791e61f40268cb9477ebc9ab0a2d277b.jpg',
    'assets/fons/935ba15109b3511b1c22d4ed280361a5.jpg',
    'assets/fons/cc3c30c420005c7422c16e55a2555917.jpg',
    'assets/fons/dae8ba8cc1c7d0ae3aef70c01db5cc13.jpg',
  ]

  for (const requiredUrl of [
    'index.html',
    'favicon.svg',
    'manifest.webmanifest',
    'assets/mac-hello-1984.svg',
    'assets/player-bg.webp',
    'assets/fons/canvas.png',
    'assets/fons/canvas1.png',
    'assets/fons/42370b16dc83b7cc813f2af68ef9ebca.webp',
    'icons/pwa-icon-192.png',
    'icons/pwa-icon-512.png',
    'icons/pwa-maskable-512.png',
    'fonts/IBMPlexSans-Regular.woff2',
    ...expectedJpgs,
  ]) {
    expect(urls.has(requiredUrl), `missing precache entry: ${requiredUrl}`).toBe(true)
    const [revision] = revisionsByUrl.get(requiredUrl) ?? []
    expect(
      typeof revision,
      `non-hashed public asset must carry a revision: ${requiredUrl}`,
    ).toBe('string')
    expect(revision?.length).toBeGreaterThan(0)
  }

  // Lazy editor/chat bundles and KaTeX CSS/fonts must be precached for offline use.
  const urlList = [...urls]
  expect(urlList.some((url) => /^assets\/editor-.*\.js$/.test(url))).toBe(true)
  expect(urlList.some((url) => /^assets\/chat-.*\.js$/.test(url))).toBe(true)
  expect(urlList.some((url) => /^assets\/document-.*\.css$/.test(url))).toBe(true)
  expect(urlList.some((url) => /KaTeX_Main-Regular.*\.woff2$/.test(url))).toBe(true)

  // Service worker scripts themselves must never enter the precache list.
  expect(urlList.some((url) => url === 'sw.js' || /^workbox-.*\.js$/.test(url))).toBe(false)
}

describe('stage 1.1 PWA precache manifest and initial import graph (N2)', () => {
  it('keeps includeAssets and ignores those public paths in workbox globIgnores', () => {
    expect(viteConfigSource).toContain('includeAssets:')
    expect(viteConfigSource).toContain('globIgnores:')
    expect(viteConfigSource).toContain("'assets/fons/*'")
    expect(viteConfigSource).toContain("'assets/mac-hello-1984.svg'")
    expect(viteConfigSource).toContain("'assets/player-bg.webp'")
  })

  it(
    'builds the root bundle with a clean precache and a TipTap/KaTeX-free initial graph',
    () => {
      const rootBuild = buildIntoTempDir('/')
      try {
        assertCleanPrecache(rootBuild.outDir, '/index.html')

        // Verify the initial static JS/CSS import graph stays free of TipTap, ProseMirror and KaTeX CSS.
        const html = readFileSync(path.join(rootBuild.outDir, 'index.html'), 'utf8')
        const entryScripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) =>
          m[1].replace(/^\//, ''),
        )
        const preloads = [
          ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+\.js)"/g),
        ].map((m) => m[1].replace(/^\//, ''))
        const initialCss = [
          ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/g),
        ].map((m) => m[1].replace(/^\//, ''))

        const staticJs = new Set<string>()
        for (const ref of [...entryScripts, ...preloads]) {
          collectStaticJsImports(rootBuild.outDir, ref, staticJs)
        }
        expect(staticJs.size).toBeGreaterThan(0)
        for (const jsFile of staticJs) {
          const text = readFileSync(path.join(rootBuild.outDir, jsFile), 'utf8')
          expect(text).not.toMatch(/TextStyleKit|getStyleProperty|tiptap-prosemirror|prosemirror/i)
        }
        for (const cssFile of initialCss) {
          const text = readFileSync(path.join(rootBuild.outDir, cssFile), 'utf8')
          expect(text).not.toMatch(/\.katex-mathml|\.katex\s*\{/)
        }
      } finally {
        rootBuild.cleanup()
      }
    },
    30_000,
  )

  it(
    'builds a VITE_BASE_PATH bundle with a clean precache and paths under /umbra/',
    () => {
      const subpathBuild = buildIntoTempDir('/umbra/')
      try {
        assertCleanPrecache(subpathBuild.outDir, '/umbra/index.html')
        const subpathHtml = readFileSync(path.join(subpathBuild.outDir, 'index.html'), 'utf8')
        expect(subpathHtml).toContain('href="/umbra/manifest.webmanifest"')
        expect(subpathHtml).toContain('src="/umbra/assets/')
      } finally {
        subpathBuild.cleanup()
      }
    },
    30_000,
  )
})
