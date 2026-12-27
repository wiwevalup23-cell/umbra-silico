// @vitest-environment node
/// <reference types="node" />
import 'fake-indexeddb/auto'
import type { DatabaseSync } from 'node:sqlite'
import type { LocalNotesStore } from '@/local-store/contracts'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import {
  createSqliteNotesStore,
  initializeSqliteNotesStore,
} from '@/local-store/sqlite/sqlite-notes-store'
import { DefaultNoteRepository } from '@/repository'
import { mapLocalNoteToSyncPayload } from '@/repository/mappers/local-note-mapper'
import { documentV1Contract, noteIdSchema, operationIdSchema, type SyncOperation } from '@/shared/contracts'
import { applyRemoteChange, pullRemoteChanges } from '@/sync/remote-pull'
import { pushOperation } from '@/sync/remote-push'
import { DefaultSyncEngine } from '@/sync'

// Node 20 can still run the rest of the suite. Native SQLite needs Node 22.13+.
const sqlite = process.getBuiltinModule('node:sqlite')

function bindings(values: SqlBindValue[]) {
  return Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]))
}

/** Exercise the production SQL (including $1 parameters) without opening a Tauri profile. */
class TestDatabase implements SqlDatabase {
  readonly db: DatabaseSync = new sqlite.DatabaseSync(':memory:')

  async execute(query: string, values: SqlBindValue[] = []) {
    const result = this.db.prepare(query).run(bindings(values))
    return { rowsAffected: Number(result.changes) }
  }

  async select<T extends Record<string, unknown>>(query: string, values: SqlBindValue[] = []) {
    return this.db.prepare(query).all(bindings(values)) as T[]
  }
}

describe.skipIf(!sqlite)('native SQLite notes store', () => {
  let driver: TestDatabase

  beforeEach(async () => {
    driver = new TestDatabase()
    await initializeSqliteNotesStore(driver)
  })

  afterEach(() => driver.db.close())

  it('upgrades an existing outbox twice and serves both history reads in index order', async () => {
    // Start with populated tables from before the history index was introduced.
    driver.db.exec('drop index if exists note_ops_note_created_idx')
    const store = createSqliteNotesStore(driver)
    const id = noteIdSchema.parse('focus')
    const insert = driver.db.prepare(`insert into note_ops
      (op_id, note_id, user_id, device_id, type, payload, created_at)
      values (?, ?, 'user', 'device', 'note.update', '{}', ?)`)
    for (const i of [2, 1, 4, 3]) {
      const stamp = new Date(1700000000000 + i).toISOString()
      insert.run('op_' + i, id, stamp)
      insert.run('other_' + i, 'other', stamp)
    }

    const select = vi.spyOn(driver, 'select')
    async function history() {
      select.mockClear()
      const full = await store.listNoteOps(id)
      const summaries = await store.listNoteOpSummaries(id)
      expect(full.map((op) => op.opId)).toEqual(['op_4', 'op_3', 'op_2', 'op_1'])
      expect(summaries).toEqual(full.map(({ opId, createdAt }) => ({ opId, createdAt })))
      // Explain the actual adapter queries, including their original parameters.
      expect(select.mock.calls).toHaveLength(2)
      return select.mock.calls.map(([sql, values]) =>
        driver.db.prepare('explain query plan ' + sql).all(bindings(values ?? []))
          .map((item) => item.detail).join(' '),
      )
    }

    for (const plan of await history()) {
      expect(plan).not.toContain('note_ops_note_created_idx')
    }
    await initializeSqliteNotesStore(driver)
    await initializeSqliteNotesStore(driver)
    for (const plan of await history()) {
      expect(plan).toContain('SEARCH note_ops USING INDEX note_ops_note_created_idx')
      expect(plan).not.toContain('TEMP B-TREE')
    }
  })

  it('counts only pending rows without parsing payloads or limiting to one batch', async () => {
    const store = createSqliteNotesStore(driver)
    expect(await store.countPendingOps()).toBe(0)
    const insert = driver.db.prepare(`insert into note_ops
      (op_id, note_id, user_id, device_id, type, payload, created_at, status)
      values (?, 'note', 'user', 'device', 'note.update', 'invalid JSON', '2026-01-01', ?)`)
    insert.run('failed', 'failed')
    insert.run('synced', 'synced')
    insert.run('syncing', 'syncing')
    for (let i = 1; i <= 1001; i++) {
      insert.run('pending_' + i, 'pending')
      if (i === 51) expect(await store.countPendingOps()).toBe(51)
    }
    expect(await store.countPendingOps()).toBe(1001)
  })

  it('seeks the batch cutoff and reads pending rows in index order', async () => {
    const store = createSqliteNotesStore(driver)
    const select = vi.spyOn(driver, 'select')
    expect(await store.listPendingOps(50)).toEqual([])
    const [query, values] = select.mock.calls[0]
    const plan = driver.db.prepare('explain query plan ' + query).all(bindings(values ?? []))
      .map((row) => row.detail).join(' ')
    expect(plan).toContain('note_ops_status_idx')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  it('persists both edits and their revisions through overlapping repository calls', async () => {
    const store = createSqliteNotesStore(driver)
    let tick = 0
    const repository = new DefaultNoteRepository({
      localStore: store,
      userId: 'stage1_user',
      deviceId: 'stage1_device',
      clock: () => new Date(++tick * 1000).toISOString(),
    })
    const id = await repository.createNote({ title: 'Before' })
    const document = {
      ...documentV1Contract.createEmpty(),
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
      },
    }

    const revisions = await Promise.all([
      repository.updateNote(id, { title: 'Manual' }),
      repository.updateNote(id, { document }),
    ])
    expect(revisions).toEqual([2, 3])
    expect(await createSqliteNotesStore(driver).getNote(id)).toMatchObject({
      localRevision: 3, title: 'Manual', document,
    })
    expect((await repository.listNoteVersions(id)).map((item) => item.title))
      .toEqual(['Manual', 'Manual', 'Before'])
  })
})

const fixedTime = '2026-12-25T12:00:00.000Z'
const options = { userId: 'test_user', deviceId: 'test_device', clock: () => fixedTime }

describe.each(['SQLite', 'Dexie'])('%s · note writes and server responses', (adapter) => {
  let failNext: (fault: 'copy' | 'cleanup') => () => void
  let store: LocalNotesStore
  let close: () => Promise<void>
  let reopen: () => Promise<LocalNotesStore>
  let repository: DefaultNoteRepository

  beforeEach(async (context) => {
    if (adapter === 'SQLite') {
      if (!sqlite) return context.skip()
      const database = new TestDatabase()
      await initializeSqliteNotesStore(database)
      failNext = (fault) => {
        const target = fault === 'copy'
          ? 'insert on notes when not exists (select 1 from notes where id = new.id)'
          : 'delete on note_ops'
        database.db.exec(`create trigger fail_write before ${target}
          begin select raise(abort, 'synthetic write failure'); end;`)
        return () => database.db.exec('drop trigger fail_write')
      }
      close = async () => database.db.close()
      reopen = async () => createSqliteNotesStore(database)
    } else {
      const databaseName = crypto.randomUUID()
      let current: DexieNotesStore | undefined
      failNext = (fault) => {
        const fail = () => { throw new Error('synthetic write failure') }
        const hook = fault === 'copy'
          ? current!.db.notes.hook('creating')
          : current!.db.noteOps.hook('deleting')
        hook.subscribe(fail)
        return () => hook.unsubscribe(fail)
      }
      close = async () => current?.db.delete()
      reopen = async () => {
        current?.db.close()
        current = new DexieNotesStore({ databaseName })
        return current
      }
    }
    store = await reopen()
    repository = new DefaultNoteRepository({ ...options, localStore: store })
  })
  afterEach(async () => close?.())

  it('rolls back a failed conflict copy and retries the same revision exactly once', async () => {
    const id = await repository.createNote({ title: 'Local' })
    const before = (await store.getNote(id))!
    if (before.isLocked) throw new Error('Expected a plaintext note')
    const change = {
      noteId: id, serverRevision: 100, changedByDeviceId: null,
      payload: mapLocalNoteToSyncPayload({
        ...before, title: 'Peer', lastOpId: operationIdSchema.parse('peer'),
      }),
    }
    const pull = async () => pullRemoteChanges({
      clock: options.clock, noteRepository: repository,
      sinceRevision: await repository.getLastServerRevision(),
      remoteGateway: {
        pullSince: async () => [change],
        pushOperation: async () => 0,
        subscribeToChanges: () => () => undefined,
      },
    })

    const resume = failNext('copy')
    await expect(pull()).rejects.toThrow('synthetic write failure')
    resume()
    expect(await repository.getLastServerRevision()).toBe(0)
    expect(await store.listAllNotes()).toEqual([before])
    store = await reopen()
    repository = new DefaultNoteRepository({ ...options, localStore: store })
    expect(await pull()).toMatchObject({ conflicts: 1 })
    expect(await repository.getLastServerRevision()).toBe(100)
    expect(await pull()).toMatchObject({ skipped: 1 })
    expect(await store.getNote(id)).toMatchObject({ title: 'Local', syncStatus: 'conflict' })
    expect((await store.listAllNotes()).map((n) => n.title).sort())
      .toEqual(['Local', 'Peer (Conflict copy)'])
  })

  async function peerLock() {
    const id = await repository.createNote({ title: 'Synthetic private title' })
    const [create] = await store.listNoteOps(id)
    await repository.markOpSynced(create.opId, 1, id)
    const other = new DexieNotesStore({ databaseName: crypto.randomUUID() })
    try {
      const peer = new DefaultNoteRepository({ ...options, deviceId: 'peer', localStore: other })
      await peer.applyRemoteChange({
        noteId: id, serverRevision: 1, changedByDeviceId: create.deviceId, payload: create.payload,
      })
      await peer.lockNote(id, { masterPassword: 'peer fixture passphrase' })
      const [lock] = await peer.getPendingOps(1)
      return { id, lock, create }
    } finally {
      await other.db.delete()
    }
  }

  it('applies a remote lock and erases open snapshots atomically, including on replay', async () => {
    const { id, create, lock } = await peerLock()
    const resume = failNext('cleanup')
    await expect(echo(lock, 2)).rejects.toThrow('synthetic write failure')
    resume()
    expect(await repository.getNote(id)).toMatchObject({ isLocked: false, remoteRevision: 1 })
    expect(await store.listNoteOps(id)).toHaveLength(1)
    expect(await echo(lock, 2)).toBe('applied')
    expect(await echo(lock, 2)).toBe('skipped')
    expect(await echo(create, 1)).toBe('skipped')
    store = await reopen()
    repository = new DefaultNoteRepository({ ...options, localStore: store })
    expect(await repository.getNote(id)).toMatchObject({ isLocked: true, remoteRevision: 2 })
    expect(await store.searchNoteIds('Synthetic private')).toEqual([])
    expect(await repository.listNoteVersions(id)).toEqual([])
    expect(await store.listNoteOps(id)).toEqual([])
    expect(await repository.getPendingOps(10)).toEqual([])
    expect(JSON.stringify(await repository.readBackupData())).not.toContain('Synthetic private')
    await expect(repository.restoreNoteVersion(id, create.opId)).rejects.toThrow()
  })

  it('never lists or restores legacy open history behind a locked note', async () => {
    const { id, lock, create } = await peerLock()
    await echo(lock, 2)
    await store.enqueueOp({ ...create, status: 'synced' })
    expect(await repository.listNoteVersions(id)).toEqual([])
    await expect(repository.restoreNoteVersion(id, create.opId)).rejects.toThrow('plaintext')
    expect(await store.getNote(id)).toMatchObject({ isLocked: true })
  })

  it('guards an unsent draft against a remote lock until a local key is available', async () => {
    const { id, lock } = await peerLock()
    await repository.updateNote(id, { title: 'Unsent draft' })
    const [draft] = await repository.getPendingOps(1)
    expect(await echo(lock, 2)).toBe('conflict')
    expect(await echo(lock, 2)).toBe('skipped')
    expect(await store.getNote(id)).toMatchObject({ title: 'Unsent draft', syncStatus: 'conflict' })
    expect((await store.listAllNotes()).filter((n) => n.isLocked)).toHaveLength(1)
    expect(await repository.isOpPending(id, draft.opId)).toBe(false)
    store = await reopen()
    repository = new DefaultNoteRepository({ ...options, localStore: store })
    await repository.updateNote(id, { title: 'Still local' })
    const [edit] = await store.listNoteOps(id)
    expect(await repository.getPendingOps(1)).toEqual([])
    expect(await repository.isOpPending(id, edit.opId)).toBe(false)
    expect(await echo(lock, 2)).toBe('skipped')
    expect(await store.listAllNotes()).toHaveLength(2)
    const credentials = { masterPassword: 'local fixture passphrase' }
    await repository.lockNote(id, credentials)
    const [localLock] = await repository.getPendingOps(1)
    expect(await repository.isOpPending(id, localLock.opId)).toBe(true)
    expect((await store.listAllNotes()).every((n) => n.isLocked)).toBe(true)
    expect(JSON.stringify(await store.listNoteOps(id))).not.toContain('Still local')
    await repository.unlockNoteForSession(id, credentials)
    await expect(repository.updateNote(id, { title: 'New edit' })).resolves.toBeGreaterThan(3)
  })

  it('seals the local conflict draft on a remote lock when the vault is open', async () => {
    const credentials = { masterPassword: 'local fixture passphrase' }
    const other = await repository.createNote({ title: 'Other' })
    await repository.lockNote(other, credentials)
    const { id, lock } = await peerLock()
    await repository.updateNote(id, { title: 'Secret draft' })
    expect(await echo(lock, 2)).toBe('conflict')
    expect(await store.getNote(id)).toMatchObject({ isLocked: true, syncStatus: 'conflict' })
    expect(await store.listNoteOps(id)).toEqual([])
    expect(await store.searchNoteIds('Secret draft')).toEqual([])
    expect(JSON.stringify(await repository.readBackupData())).not.toContain('Secret draft')
    await repository.unlockNoteForSession(id, credentials)
    const live = repository.liveNote(id)
    try {
      await vi.waitFor(() => expect(live.getSnapshot()?.title).toBe('Secret draft'))
    } finally {
      live.dispose()
    }
  })

  it('keeps failed sends visible across restart and gives each manual retry a bounded budget', async () => {
    const id = await repository.createNote({ title: 'Retry me' })
    const [op] = await store.listNoteOps(id)
    const push = vi.fn<(operation: SyncOperation) => Promise<number>>()
      .mockRejectedValue(new Error('synthetic send failure'))
    const engineFor = () => new DefaultSyncEngine({
      noteRepository: repository,
      networkState: { getState: () => 'online', subscribe: () => () => undefined },
      remoteGateway: {
        pushOperation: push, pullSince: async () => [], subscribeToChanges: () => () => undefined,
      },
      sleep: async () => undefined,
    })
    const first = engineFor()
    await first.start()
    await first.whenSettled()
    expect(push).toHaveBeenCalledTimes(3)
    expect(first.getStatus()).toMatchObject({ status: 'error', pendingOperations: 1 })
    await first.stop()
    store = await reopen()
    repository = new DefaultNoteRepository({ ...options, localStore: store })
    const next = engineFor()
    await next.start()
    await next.whenSettled()
    expect(push).toHaveBeenCalledTimes(3)
    expect(next.getStatus()).toMatchObject({ status: 'error', pendingOperations: 1 })
    next.requestSync('manual')
    await next.whenSettled()
    expect(push).toHaveBeenCalledTimes(6)
    expect(next.getStatus()).toMatchObject({ status: 'error', pendingOperations: 1 })
    push.mockResolvedValue(13)
    next.requestSync('manual')
    await next.whenSettled()
    expect(push).toHaveBeenCalledTimes(7)
    expect(next.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    expect(await store.getNote(id)).toMatchObject({ syncStatus: 'synced', remoteRevision: 13 })
    expect(await store.listNoteOps(id)).toMatchObject([{ opId: op.opId, status: 'synced' }])
    await next.stop()
  })

  it.each(['local', 'remote'])('never retries failed plaintext after a %s lock', async (source) => {
    const { id, lock } = await peerLock()
    await repository.updateNote(id, { title: 'Failed edit' })
    const [edit] = await store.listPendingOps(1)
    await repository.markOpFailed(edit.opId, 'synthetic send failure')
    const pushes: SyncOperation[] = []
    if (source === 'local') {
      await repository.lockNote(id, { masterPassword: 'local fixture passphrase' })
      // A pre-fix database can contain old failed plaintext behind ciphertext.
      await store.enqueueOp({ ...edit, status: 'failed' })
    }
    const engine = new DefaultSyncEngine({
      noteRepository: repository,
      networkState: { getState: () => 'online', subscribe: () => () => undefined },
      remoteGateway: {
        pushOperation: async (op) => { pushes.push(op); return 5 },
        pullSince: async (since) => source === 'remote' && since < 2 ? [{
          noteId: id, changedByDeviceId: lock.deviceId, payload: lock.payload, serverRevision: 2,
        }] : [],
        subscribeToChanges: () => () => undefined,
      },
    })
    await engine.start()
    await engine.whenSettled()
    engine.requestSync('manual')
    await engine.whenSettled()
    expect(pushes.map((op) => op.type)).toEqual(source === 'local' ? ['note.lock'] : [])
    if (source === 'remote') {
      expect(engine.getStatus().pendingOperations).toBeGreaterThan(0)
      expect(await store.listAllNotes()).toHaveLength(2)
    } else {
      expect(await store.listNoteOps(id)).toHaveLength(1)
      expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    }
    await engine.stop()
  })

  it('refuses a delayed follow-up from a previous editor after lock and unlock', async () => {
    const id = await repository.createNote({ title: 'Initial' })
    const old = repository.openWriteSession(id)
    const credentials = { masterPassword: 'fixture passphrase' }
    const committed = await old.update({ title: 'First edit' })
    expect(committed).toBe(2)
    let resume!: () => void
    const paused = new Promise<void>((resolve) => { resume = resolve })
    const afterReconcile = paused.then(() => old.update({ title: 'Stale follow-up' }))
    await repository.lockNote(id, credentials)
    await repository.unlockNoteForSession(id, credentials)
    const current = repository.openWriteSession(id)
    expect(await current.update({ title: 'New session' })).toBe(4)
    resume()
    await expect(afterReconcile).rejects.toThrow('stale')
    old.close()
    expect(await store.getNote(id)).toMatchObject({ isLocked: true, localRevision: 4 })
    expect(await current.update({ title: 'Same session' })).toBe(5)
    current.close()
    await expect(current.update({ title: 'After close' })).rejects.toThrow('stale')
    expect(await store.listNoteOps(id)).toHaveLength(3)
  })

  it('checks editor ownership at the head of the queue and after a slow read', async () => {
    const id = await repository.createNote({ title: 'Original' })
    const first = repository.openWriteSession(id)
    const get = store.getNote.bind(store)
    let entered!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const blocked = new Promise<void>((resolve) => { finish = resolve })
    vi.spyOn(store, 'getNote').mockImplementationOnce(async (key) => {
      entered()
      await blocked
      return get(key)
    })
    const running = first.update({ title: 'Stale running' })
    const queued = first.update({ title: 'Stale queued' })
    await started
    const next = repository.openWriteSession(id)
    finish()
    await expect(running).rejects.toThrow('stale')
    await expect(queued).rejects.toThrow('stale')
    vi.spyOn(store, 'putNoteWithOp').mockRejectedValueOnce(new Error('disk busy'))
    await expect(next.update({ title: 'Retry' })).rejects.toThrow('disk busy')
    await expect(next.update({ title: 'Retry' })).resolves.toBe(2)
    expect(await store.getNote(id)).toMatchObject({ title: 'Retry', localRevision: 2 })
    next.close()
  })

  it('revokes an editor on remote lock, but not on an ACK or failed lock', async () => {
    const { id, lock, create } = await peerLock()
    const editor = repository.openWriteSession(id)
    await echo(create, 1)
    const resume = failNext('cleanup')
    await expect(echo(lock, 2)).rejects.toThrow('synthetic write failure')
    resume()
    await expect(editor.update({ title: 'Still editing' })).resolves.toBe(2)
    const [edit] = await repository.getPendingOps(1)
    await repository.markOpSynced(edit.opId, 2, id)
    expect(await echo(lock, 3)).toBe('applied')
    await expect(editor.update({ title: 'Stale' })).rejects.toThrow('stale')
    expect(await repository.getNote(id)).toMatchObject({ isLocked: true, localRevision: 3 })
  })

  it.each(['failed', 'held'])('does not let a %s note block other notes at a batch boundary', async (state) => {
    const { id, lock } = await peerLock()
    await repository.updateNote(id, { title: 'First edit' })
    const [first] = await store.listPendingOps(1)
    if (state === 'failed') await repository.markOpFailed(first.opId, 'synthetic failure')
    else await echo(lock, 2)
    await repository.updateNote(id, { title: 'Do not overtake' })
    const later = new DefaultNoteRepository({
      ...options, localStore: store, clock: () => '2026-12-26T00:00:00.000Z',
    })
    const other = await later.createNote({ title: 'Independent' })
    await later.updateNote(other, { title: 'Second independent edit' })
    const pushed: string[] = []
    const engine = new DefaultSyncEngine({
      noteRepository: repository, outboxLimit: 1,
      networkState: { getState: () => 'online', subscribe: () => () => undefined },
      remoteGateway: {
        pushOperation: async (op) => { pushed.push(op.noteId); return 10 + pushed.length },
        pullSince: async () => [], subscribeToChanges: () => () => undefined,
      },
    })
    await engine.start()
    await engine.whenSettled()
    expect(pushed).toEqual([other, other])
    expect(engine.getStatus()).toMatchObject({ pendingOperations: 2 })
    expect(engine.getStatus().status).not.toBe('idle')
    expect(await store.getNote(other)).toMatchObject({ syncStatus: 'synced' })
    await engine.stop()
  })

  it('drops prefetched plaintext operations when a lock replaces the outbox', async () => {
    const id = await repository.createNote({ title: 'Private' })
    await repository.updateNote(id, { title: 'Edited' })
    const sent: string[] = []
    const engine = new DefaultSyncEngine({
      noteRepository: repository,
      networkState: { getState: () => 'online', subscribe: () => () => undefined },
      remoteGateway: {
        pushOperation: async (operation) => {
          sent.push(operation.type)
          if (sent.length === 1) {
            await repository.lockNote(id, { masterPassword: 'fixture password' })
            engine.requestSync('outbox-change')
          }
          return sent.length
        },
        pullSince: async () => [],
        subscribeToChanges: () => () => undefined,
      },
    })
    await engine.start()
    await engine.whenSettled()
    expect(sent).toEqual(['note.create', 'note.lock'])
    expect(await store.getNote(id)).toMatchObject({ isLocked: true, syncStatus: 'synced' })
    await engine.stop()
  })

  it.each([0, -3600000])('orders writes across reopen with clock offset %i ms', async (offset) => {
    const ids = ['op_start', 'op_z', 'op_a']
    let time = Date.parse(fixedTime)
    const dependencies = {
      ...options,
      clock: () => new Date(time).toISOString(),
      idFactory: (prefix: string) => prefix === 'op' ? ids.shift()! : crypto.randomUUID(),
    }
    repository = new DefaultNoteRepository({ ...dependencies, localStore: store })
    const id = await repository.createNote({ title: 'First' })
    await repository.updateNote(id, { title: 'Second' })
    time += offset
    store = await reopen()
    repository = new DefaultNoteRepository({ ...dependencies, localStore: store })
    await repository.updateNote(id, { title: 'Third' })
    store = await reopen()
    const pending = await store.listPendingOps(10)
    expect(pending.map((op) => op.opId)).toEqual(['op_start', 'op_z', 'op_a'])
    expect(new Set(pending.map((op) => op.createdAt)).size).toBe(3)
    expect((await store.listNoteOps(id)).map((op) => op.opId)).toEqual(['op_a', 'op_z', 'op_start'])
    expect((await store.listNoteOpSummaries(id)).map((op) => op.opId)).toEqual(['op_a', 'op_z', 'op_start'])
    expect(await store.getNote(id)).toMatchObject({ lastOpId: 'op_a', localRevision: 3 })
  })

  it('orders legacy ties by the snapshot revision even at a batch boundary', async () => {
    const id = await repository.createNote({ title: 'First' })
    const [initial] = await store.listNoteOps(id)
    const note = (await store.getNote(id))!
    await store.deleteOps([initial.opId])
    for (const [index, rawId] of [[2, 'op_a'], [0, 'op_m'], [1, 'op_z']] as const) {
      const opId = operationIdSchema.parse(rawId)
      await store.enqueueOp({
        ...initial, opId,
        payload: mapLocalNoteToSyncPayload({ ...note, lastOpId: opId, localRevision: index + 1 }),
      })
    }
    store = await reopen()
    expect((await store.listPendingOps(2)).map((op) => op.opId)).toEqual(['op_m', 'op_z'])
    expect((await store.listNoteOps(id)).map((op) => op.opId)).toEqual(['op_a', 'op_z', 'op_m'])
  })

  it('orders moves, trash changes, history restores and locking on a frozen clock', async () => {
    const id = await repository.createNote({ title: 'First' })
    const [first] = await store.listNoteOps(id)
    const folderId = await repository.createFolder({ name: 'Test' })
    await repository.moveNoteToFolder(id, folderId)
    await repository.deleteNote(id)
    await repository.restoreNote(id)
    await repository.restoreNoteVersion(id, first.opId)
    const stamps = (await store.listPendingOps(10)).map((op) => op.createdAt)
    expect(new Set(stamps).size).toBe(5)
    expect(stamps).toEqual([...stamps].sort())
    await repository.lockNote(id, { masterPassword: 'fixture password' })
    const [lock] = await store.listNoteOps(id)
    expect(Date.parse(lock.createdAt)).toBeGreaterThan(Date.parse(stamps[4]))
  })

  function echo(op: SyncOperation, serverRevision: number) {
    return applyRemoteChange({
      noteRepository: repository,
      clock: options.clock,
      change: {
        changedByDeviceId: op.deviceId,
        noteId: op.noteId,
        payload: op.payload,
        serverRevision,
      },
    })
  }

  function delayPush(operation: SyncOperation) {
    let finish!: (revision: number) => void
    const response = new Promise<number>((resolve) => { finish = resolve })
    const pending = pushOperation({
      noteRepository: repository,
      operation,
      remoteGateway: {
        pushOperation: () => response,
        pullSince: async () => [],
        subscribeToChanges: () => () => undefined,
      },
    })
    return async () => {
      finish(23)
      await pending
    }
  }

  it.each(['edit', 'lock', 'purge'])('does not replay an old push after %s', async (action) => {
    const id = await repository.createNote({ title: 'First' })
    await repository.updateNote(id, { title: 'Second' })
    const second = (await store.listNoteOps(id)).find((op) => op.type === 'note.update')!
    const finish = delayPush(second)
    if (action === 'edit') await repository.updateNote(id, { title: 'Newest' })
    if (action === 'lock') await repository.lockNote(id, { masterPassword: 'fixture password' })
    if (action === 'purge') {
      await repository.deleteNote(id)
      await repository.purgeNote(id)
    }
    const before = await store.getNote(id)
    const pending = (await store.listPendingOps(20)).filter((op) => op.opId !== second.opId)
    await finish()
    expect(await store.getNote(id)).toEqual(before)
    expect(await store.listPendingOps(20)).toEqual(pending)
    expect(await repository.getLastServerRevision()).toBe(0)
    await echo(second, 23)
    expect(await store.getNote(id)).toEqual(before)
    expect((await store.listAllNotes()).length).toBe(action === 'purge' ? 0 : 1)
    if (action === 'lock') {
      expect(await store.searchNoteIds('Second')).toEqual([])
      expect(await store.listNoteOps(id)).toHaveLength(1)
    }
  })

  it('acknowledges a locked edit once without closing its live session', async () => {
    const id = await repository.createNote({ title: 'Draft' })
    const credentials = { masterPassword: 'fixture password' }
    await repository.lockNote(id, credentials)
    await repository.unlockNoteForSession(id, credentials)
    await repository.updateNote(id, { title: 'In session' })
    const edit = (await store.listNoteOps(id)).find((op) => op.type === 'note.update')!
    const finish = delayPush(edit)
    await echo(edit, 24)
    await finish()
    await echo(edit, 24)
    expect(await store.getNote(id)).toMatchObject({
      localRevision: 3, remoteRevision: 24, baseRemoteRevision: 24, syncStatus: 'synced',
      isLocked: true, title: null, document: null,
    })
    expect((await store.listPendingOps(10)).map((op) => op.type)).toEqual(['note.lock'])
    await expect(repository.updateNote(id, { title: 'Still open' })).resolves.toBe(4)
    expect(await store.getNote(id)).toMatchObject({ baseRemoteRevision: 24, isLocked: true })
  })

  it('rechecks the local revision when a peer change races a save', async () => {
    const id = await repository.createNote({ title: 'Initial' })
    const [first] = await store.listNoteOps(id)
    await delayPush(first)()
    const note = (await store.getNote(id))!
    if (note.isLocked) throw new Error('Expected a plaintext note')
    const peer = {
      ...note, lastOpId: operationIdSchema.parse('op_peer'), title: 'Peer',
    }
    const apply = repository.applyRemoteChange.bind(repository)
    vi.spyOn(repository, 'applyRemoteChange').mockImplementationOnce(async (...args) => {
      await repository.updateNote(id, { title: 'Local edit' })
      return apply(...args)
    })
    const result = await applyRemoteChange({
      noteRepository: repository,
      clock: options.clock,
      change: {
        noteId: id, changedByDeviceId: first.deviceId, serverRevision: 25,
        payload: mapLocalNoteToSyncPayload(peer),
      },
    })
    expect(result).toBe('conflict')
    expect(await store.getNote(id)).toMatchObject({ title: 'Local edit', syncStatus: 'conflict' })
    expect(await store.listAllNotes()).toHaveLength(2)
  })

  it('does not restore a pre-lock echo after the locked note was purged', async () => {
    const id = await repository.createNote({ title: 'Private' })
    const [first] = await store.listNoteOps(id)
    await repository.lockNote(id, { masterPassword: 'fixture password' })
    await repository.deleteNote(id)
    await repository.purgeNote(id)
    expect(await echo(first, 30)).toBe('skipped')
    expect(await store.getNote(id)).toBeNull()
  })

  it('reconsiders a conflict when a newer ACK wins the queue', async () => {
    const id = await repository.createNote({ title: 'Local' })
    const [first] = await store.listNoteOps(id)
    const note = (await store.getNote(id))!
    if (note.isLocked) throw new Error('Expected a plaintext note')
    const mark = repository.markConflict.bind(repository)
    vi.spyOn(repository, 'markConflict').mockImplementationOnce(async (...args) => {
      await delayPush(first)()
      return mark(...args)
    })
    const result = await applyRemoteChange({
      noteRepository: repository,
      clock: options.clock,
      change: {
        noteId: id, changedByDeviceId: first.deviceId, serverRevision: 22,
        payload: mapLocalNoteToSyncPayload({
          ...note, lastOpId: operationIdSchema.parse('peer'), title: 'Old peer change',
        }),
      },
    })
    expect(result).toBe('skipped')
    expect(await store.getNote(id)).toMatchObject({ syncStatus: 'synced', remoteRevision: 23 })
    expect(await store.listAllNotes()).toHaveLength(1)
  })
})
