// Run from apps/app via python3 scripts/stage3-browser.py --bench.
// Instrument component bodies only in this disposable production bundle.
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const outDir = process.argv[2]
if (!outDir) throw new Error('Pass a temporary output directory')
const found = new Set()
await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'error',
  resolve: { alias: { '@': resolve('src') } },
  plugins: [{
    name: 'stage3-render-counts', enforce: 'pre',
    transform(code, id) {
      for (const component of ['NoteCard', 'NoteList']) {
        if (!id.endsWith('/ui/components/notes/' + component + '.tsx')) continue
        const marker = '}: ' + component + 'Props) {'
        if (!code.includes(marker)) throw new Error('Missing probe in ' + id)
        found.add(component)
        return code.replace(marker, marker + '\n  globalThis.counts.' + component + '++')
      }
    },
  }, react()],
  build: {
    outDir, emptyOutDir: false,
    rollupOptions: {
      input: resolve('scripts/stage3-list.tsx'),
      output: { entryFileNames: 'list.js', assetFileNames: 'assets/[name][extname]' },
    },
  },
})
if (found.size !== 2) throw new Error('Both render probes are required')
await writeFile(resolve(outDir, 'index.html'),
  '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/assets/stage3-list.css">' +
  '<div id="root"></div><script type="module" src="/list.js"></script>')
