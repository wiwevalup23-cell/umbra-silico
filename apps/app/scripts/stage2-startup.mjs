// Run from apps/app with Node 24. No user data or native desktop profile.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { stdout } from 'node:process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false, envDir: false, publicDir: false,
  resolve: { alias: { '@': resolve('src') } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  optimizeDeps: { noDiscovery: true },
})
const load = (path) => server.ssrLoadModule('/src/' + path + '.ts')
const { DefaultImageRepository } = await load('repository/image-repository')
const { DefaultNoteRepository } = await load('repository/note-repository')
const { createDraftLocalNote } = await load('shared/contracts/index')
const { initializeSqliteNotesStore, SqliteNotesStore } = await load('local-store/sqlite/sqlite-notes-store')
const { SqliteImagesStore } = await load('local-store/sqlite/sqlite-images-store')
const { DexieNotesStore } = await load('local-store/dexie/dexie-notes-store')
const { DexieImagesStore } = await load('local-store/dexie/dexie-images-store')
const ids = { userId: 'bench_user', deviceId: 'bench_device' }
const now = '2026-01-01T00:00:00.000Z'
const encryption = { version: 1, algorithm: 'AES-GCM-256', payloadNonce: 'sample', wrappedDek: 'sample', wrapNonce: 'sample' }
const dir = mkdtempSync(join(tmpdir(), 'umbra-cold-'))
let requests = 0
let files = 0
for (const proto of [globalThis.IDBObjectStore.prototype, globalThis.IDBIndex.prototype]) {
  for (const key of ['get', 'getKey', 'getAll', 'getAllKeys', 'openCursor', 'openKeyCursor', 'put', 'add', 'delete', 'count']) {
    const fn = proto[key]
    if (fn) proto[key] = function (...args) {
      requests++
      return fn.apply(this, args)
    }
  }
}

async function connect(kind, name) {
  if (kind === 'Dexie') {
    const notes = new DexieNotesStore({ databaseName: name })
    const images = new DexieImagesStore({ database: notes.db })
    await notes.db.open()
    return { notes, images, close: () => notes.db.close() }
  }
  const db = new DatabaseSync(join(dir, name))
  const bindings = (values) => Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))
  const driver = {
    async select(sql, values = []) {
      requests++
      return db.prepare(sql).all(bindings(values))
    },
    async execute(sql, values = []) {
      requests++
      return { rowsAffected: Number(db.prepare(sql).run(bindings(values)).changes) }
    },
  }
  const blobIO = async () => { files++ }
  const blobs = { read: blobIO, move: blobIO, remove: blobIO, write: blobIO }
  await initializeSqliteNotesStore(driver)
  return { notes: new SqliteNotesStore(driver), images: new SqliteImagesStore(driver, blobs), close: () => db.close() }
}

async function boot(kind, name) {
  requests = 0
  files = 0
  const start = performance.now()
  const { notes, images, close } = await connect(kind, name)
  try {
    const repo = new DefaultNoteRepository({ ...ids, localStore: notes })
    const imageRepo = new DefaultImageRepository({
      ...ids, localImagesStore: images, localNotesStore: notes, imageProcessor: {},
    })
    const before = requests
    const recovering = performance.now()
    await imageRepo.recoverPendingImageOperations()
    const recoveryMs = performance.now() - recovering
    const recoveryRequests = requests - before
    await repo.migrateDocumentTextFields()
    await repo.migrateRetiredFonts()
    await repo.migrateDocumentStyles()
    await repo.migrateUntitledPlaceholders()
    return { startupMs: performance.now() - start, recoveryMs, requests, recoveryRequests, files }
  } finally {
    close()
  }
}

async function measure(kind, count, withImages) {
  const name = 'bench-' + randomUUID()
  await boot(kind, name) // Existing schema and one-time migrations, no pending recovery.
  const { notes, images, close } = await connect(kind, name)
  try {
    for (let i = 0; i < count; i++) {
      const id = 'note_' + i
      const plain = createDraftLocalNote({ ...ids, id, now, title: 'Note ' + i })
      const locked = withImages && i % 2 === 1
      await notes.putNote(locked ? {
        ...plain, isLocked: true, title: null, preview: null, document: null, encryptedPayload: 'sample', encryption,
      } : plain)
      if (withImages) {
        const size = { mimeType: 'image/png', byteSize: 128, width: 32, height: 32 }
        await images.putImageMeta({
          ...ids, ...size, id: 'image_' + i, noteId: id, createdAt: now, sourceFileName: null,
          deletedAt: null, isEncrypted: locked, encryption: locked ? { original: encryption } : null,
          renditions: { original: size }, localRevision: 1, syncStatus: 'synced',
        })
      }
    }
  } finally {
    close()
  }
  const samples = []
  for (let i = 0; i < 5; i++) samples.push(await boot(kind, name))
  const result = { kind, count, images: withImages ? count : 0 }
  for (const key of Object.keys(samples[0])) {
    const values = samples.map((s) => s[key]).sort((a, b) => a - b)
    if (!key.endsWith('Ms')) assert.equal(values[0], values.at(-1))
    result[key] = Number(values[2].toFixed(3))
  }
  stdout.write(JSON.stringify(result) + '\n')
}

try {
  for (const kind of ['SQLite', 'Dexie']) {
    for (const count of [0, 100, 1000]) await measure(kind, count, false)
    for (const count of [100, 1000]) await measure(kind, count, true)
  }
} finally {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
}
