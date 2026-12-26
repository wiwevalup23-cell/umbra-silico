// Run from apps/app with Node 22.13+ using: node scripts/stage1-core.mjs
// Both stores are disposable. No profile, network endpoint or user files needed.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { log } from 'node:console'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, URL } from 'node:url'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false,
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
})

async function median(label, read) {
  const times = []
  let result
  for (let i = -3; i < 9; i++) {
    const start = performance.now()
    result = await read()
    if (i >= 0) times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  log(label, { medianMs: times[4].toFixed(3), result })
}

async function countBenchmark(name, store) {
  await median(name + ' / first batch', async () => (await store.listPendingOps(50)).length)
  assert.equal(await store.countPendingOps(), 1001)
  await median(name + ' / exact count', () => store.countPendingOps())
}

const db = new DatabaseSync(':memory:')
const payload = JSON.stringify({ text: 'x'.repeat(2048) })
function row(i) {
  return {
    opId: 'op_' + i, noteId: 'note_' + (i % 200), userId: 'bench', deviceId: 'local',
    type: 'note.update', payload, baseRemoteRevision: null,
    createdAt: new Date(1700000000000 + i).toISOString(), attemptCount: 0, lastError: null,
    status: i < 1001 ? 'pending' : 'synced',
  }
}

try {
  const { DexieNotesStore } = await server.ssrLoadModule('/src/local-store/dexie/dexie-notes-store.ts')
  const { initializeSqliteNotesStore, createSqliteNotesStore } =
    await server.ssrLoadModule('/src/local-store/sqlite/sqlite-notes-store.ts')
  const dexie = new DexieNotesStore({ databaseName: 'stage1-synthetic' })
  try {
    await dexie.db.noteOps.bulkAdd(Array.from({ length: 1001 }, (_, i) => row(i)))
    await countBenchmark('Dexie + fake-indexeddb', dexie)
  } finally {
    await dexie.db.delete()
  }

  const plans = new Set()
  const driver = {
    async execute(sql) {
      db.exec(sql)
    },
    async select(sql, values = []) {
      const params = Object.fromEntries(values.map((value, i) => ['$' + (i + 1), value]))
      if (sql.includes('from note_ops') && !plans.has(sql)) {
        plans.add(sql)
        log(db.prepare('explain query plan ' + sql).all(params).map((item) => item.detail))
      }
      return db.prepare(sql).all(params)
    },
  }
  await initializeSqliteNotesStore(driver)
  const insert = db.prepare(`insert into note_ops
    (op_id, note_id, user_id, device_id, type, payload, created_at, status)
    values (?, ?, ?, ?, ?, ?, ?, ?)`)
  db.exec('begin')
  for (let i = 0; i < 20000; i++) {
    const op = row(i)
    insert.run(op.opId, op.noteId, op.userId, op.deviceId, op.type, op.payload, op.createdAt, op.status)
  }
  db.exec('commit')
  const store = createSqliteNotesStore(driver)
  await countBenchmark('SQLite', store)

  // Compare the same two queries on the same rows in a single process.
  db.exec('drop index if exists note_ops_note_created_idx')
  for (const phase of ['before', 'after']) {
    plans.clear()
    if (phase === 'after') await initializeSqliteNotesStore(driver)
    for (const method of ['listNoteOps', 'listNoteOpSummaries']) {
      const read = () => store[method]('note_0')
      const ids = (await read()).map((op) => op.opId)
      assert.deepEqual(ids, Array.from({ length: 100 }, (_, i) => 'op_' + (99 - i) * 200))
      await median(phase + ' / ' + method, async () => (await read()).length)
    }
  }
} finally {
  db.close()
  await server.close()
}
