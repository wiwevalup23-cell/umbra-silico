// Запуск из apps/app после npm ci, Node.js 24.
// node --input-type=module < /путь/к/sync-probe.mjs
// stdin нужен для разрешения установленных в apps/app пакетов.
// 0 — все проверки пройдены, 1 — обнаружены дефекты, 2 — проверка неполна.
// Синтетические заметки и шлюзы, SQLite :memory:, одноразовый fake-indexeddb.
// Скрипт не запускает сборку, не открывает сетевой порт, не загружает .env.

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

const clock = () => '2026-12-27T00:00:00.000Z'
const userId = 'synthetic-user'
const failures = []
const errors = []

async function run(server, DatabaseSync) {
  const load = (name) => server.ssrLoadModule('/src/' + name + '.ts')
  const { DefaultNoteRepository } = await load('repository/note-repository')
  const { DexieNotesStore } = await load('local-store/dexie/dexie-notes-store')
  const { initializeSqliteNotesStore, createSqliteNotesStore } =
    await load('local-store/sqlite/sqlite-notes-store')
  const { DefaultSyncEngine } = await load('sync/sync-engine')
  const { applyRemoteChange, pullRemoteChanges } = await load('sync/remote-pull')
  const { getPersistencePresentation } = await load('ui/note-presentation')
  const { mapLocalNoteToSyncPayload } = await load('repository/mappers/local-note-mapper')

  // Отдельное хранилище для каждого сценария и каждого имитируемого устройства.
  async function withStore(adapter, deviceId, check) {
    const db = adapter === 'SQLite' ? new DatabaseSync(':memory:') : null
    let store
    try {
      if (db) {
        const bind = (values) => Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))
        const driver = {
          async execute(sql, values = []) {
            const result = db.prepare(sql).run(bind(values))
            return { rowsAffected: Number(result.changes) }
          },
          async select(sql, values = []) {
            return db.prepare(sql).all(bind(values))
          },
        }
        await initializeSqliteNotesStore(driver)
        store = createSqliteNotesStore(driver)
      } else {
        store = new DexieNotesStore({ databaseName: 'probe-' + randomUUID() })
      }
      const repo = new DefaultNoteRepository({ userId, deviceId, localStore: store, clock })
      return await check({ repo, store, adapter })
    } finally {
      if (db) db.close()
      else if (store) await store.db.delete()
    }
  }

  function receive(repo, op, serverRevision) {
    return applyRemoteChange({
      clock, noteRepository: repo,
      change: {
        noteId: op.noteId, changedByDeviceId: op.deviceId, payload: op.payload, serverRevision,
      },
    })
  }

  async function remoteLock({ adapter, repo, store }) {
    const marker = 'synthetic-pre-lock-title'
    const id = await repo.createNote({ title: marker })
    const [create] = await repo.getPendingOps(1)
    await repo.markOpSynced(create.opId, 1, id)
    const lockedOp = await withStore(adapter, 'device-B', async ({ repo: peer }) => {
      assert.equal(await receive(peer, create, 1), 'applied')
      await peer.lockNote(id, { masterPassword: randomUUID() })
      const [op] = await peer.getPendingOps(1)
      assert.equal(op.type, 'note.lock')
      return op
    })
    const applied = await receive(repo, lockedOp, 2)
    const locked = (await repo.getNote(id))?.isLocked
    const inVersions = (await repo.listNoteVersions(id)).some((v) => v.title === marker)
    const inStoredOps = (await store.listNoteOps(id)).some((op) =>
      JSON.stringify(op.payload).includes(marker))
    return {
      ok: locked === true && !inVersions && !inStoredOps,
      evidence: { applied, locked, plaintextInHistory: inVersions, plaintextInStoredOps: inStoredOps },
    }
  }

  async function retryAfterFailure({ repo, store }) {
    const id = await repo.createNote({ title: 'synthetic-retry' })
    const [op] = await repo.getPendingOps(1)
    let attempts = 0
    let recovered = false
    const engine = new DefaultSyncEngine({
      clock, noteRepository: repo,
      networkState: { getState: () => 'online', subscribe: () => () => {} },
      sleep: async () => {},
      retryPolicy: { maxAttempts: 3 },
      remoteGateway: {
        async pushOperation() {
          attempts++
          if (!recovered) throw new Error('Synthetic push failure')
          return 3
        },
        async pullSince() { return [] },
        subscribeToChanges() { return () => {} },
      },
    })
    try {
      await engine.start()
      await engine.whenSettled()
      const first = engine.getStatus().status
      const attemptsBefore = attempts
      assert.equal(attemptsBefore, 3, 'Не удалось воспроизвести три отказа отправки')
      recovered = true
      engine.requestSync('manual')
      await engine.whenSettled()
      const state = engine.getStatus()
      const note = (await repo.getNote(id))?.syncStatus
      const operation = (await store.listNoteOps(id)).find((x) => x.opId === op.opId)?.status
      const badge = getPersistencePresentation({ ...state, hasRemote: true }).badgeKey
      // Минимальная гарантия — не показывать успех при неотправленной версии.
      // Отдельный явный статус ошибки допустим, возможность повтора проверяйте дополнительно.
      const confirmed = attempts > attemptsBefore && note === 'synced' && operation === 'synced'
      return {
        ok: confirmed || (state.status === 'error' && badge !== 'state.badgeSynced'),
        evidence: {
          first, attemptsBefore, attemptsAfter: attempts, manualStatus: state.status,
          pending: state.pendingOperations, operation, note, badge,
        },
      }
    } finally {
      await engine.stop()
    }
  }

  async function conflictCopyFailure({ repo, store }) {
    const id = await repo.createNote({ title: 'synthetic-local' })
    const local = await repo.getNote(id)
    const peer = {
      ...local, deviceId: 'device-B', title: 'synthetic-peer', lastOpId: 'op-peer',
    }
    const change = {
      noteId: id, serverRevision: 100, changedByDeviceId: peer.deviceId,
      payload: mapLocalNoteToSyncPayload(peer),
    }
    const pull = async () => pullRemoteChanges({
      clock, noteRepository: repo, sinceRevision: await repo.getLastServerRevision(),
      remoteGateway: { async pullSince(since) { return since < 100 ? [change] : [] } },
    })
    // Искусственный отказ записи новой строки, не реальная нехватка места.
    // При изменении API транзакций адаптируйте точку отказа, иначе тест непоказателен.
    const original = store.putNote
    let injected = false
    store.putNote = async (value) => {
      if (value.id !== id) {
        injected = true
        throw new Error('Synthetic conflict-copy failure')
      }
      return original.call(store, value)
    }
    try {
      await pull()
    } catch (error) {
      if (error.message !== 'Synthetic conflict-copy failure') throw error
    } finally {
      store.putNote = original
    }
    assert.ok(injected, 'Точка инъекции исключения больше не используется')
    const cursorBeforeRetry = await repo.getLastServerRevision()
    const retry = await pull()
    const notes = await store.listAllNotes()
    const retainedLocal = notes.some((n) => n.id === id && n.title === local.title)
    const retainedPeer = notes.some((n) => n.id !== id && n.title?.includes(peer.title))
    const cursorAfterRetry = await repo.getLastServerRevision()
    return {
      ok: retainedLocal && retainedPeer && cursorAfterRetry === 100,
      evidence: {
        syntheticWriteFailure: injected, cursorBeforeRetry, cursorAfterRetry,
        retrySkipped: retry.skipped, totalNotes: notes.length, retainedLocal, retainedPeer,
      },
    }
  }

  for (const adapter of ['SQLite', 'Dexie']) {
    for (const [label, check] of [
      ['remote-lock-history', remoteLock],
      ['manual-retry-status', retryAfterFailure],
      ['conflict-copy-synthetic-write-failure', conflictCopyFailure],
    ]) {
      const test = adapter + ' / ' + label
      try {
        const { ok, evidence } = await withStore(adapter, 'device-A', check)
        if (!ok) failures.push(test)
        console.log(ok ? 'PASS' : 'FAIL', test, JSON.stringify(evidence))
      } catch (error) {
        errors.push(test)
        console.error('ERROR', test, error.message)
      }
    }
  }
}

let server
try {
  await import('fake-indexeddb/auto')
  const { DatabaseSync } = await import('node:sqlite')
  const { createServer } = await import('vite')
  server = await createServer({
    configFile: false, envDir: false,
    resolve: { alias: { '@': resolve('src') } },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  await run(server, DatabaseSync)
} catch (error) {
  errors.push('setup')
  console.error('ERROR', error.message)
} finally {
  await server?.close()
}
process.exitCode = errors.length ? 2 : failures.length ? 1 : 0
console.log('FAIL=' + failures.length, 'ERROR=' + errors.length, 'exit=' + process.exitCode)
