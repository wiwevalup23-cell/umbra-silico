// @vitest-environment node
/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createChatDocumentFromMessages, parseChatMessages } from '@/chat'
import { withTransactions, type SqlBindValue } from '@/local-store/sqlite/sqlite-driver'
import { engines, openLibrary } from './stage4-harness'
import { mapLocalNoteToSyncPayload } from '@/repository/mappers/local-note-mapper'
import {
  createSqliteNotesStore,
  initializeSqliteNotesStore,
} from '@/local-store/sqlite/sqlite-notes-store'
import {
  createDraftLocalNote,
  automationEventIdSchema,
  deviceIdSchema,
  folderIdSchema,
  noteIdSchema,
  operationIdSchema,
  userIdSchema,
  type LocalNote,
  type LocalFolder,
  type NoteId,
  type PlaintextLocalNote,
  type SyncOperation,
} from '@/shared/contracts'

const now = '2026-07-03T00:00:00.000Z'
const later = '2026-07-03T00:01:00.000Z'
const deletedAt = '2026-07-03T00:02:00.000Z'

const userId = userIdSchema.parse('user_contract')
const deviceId = deviceIdSchema.parse('device_contract')

function makeNote(id: string, title: string, updatedAt = now): PlaintextLocalNote {
  return {
    ...createDraftLocalNote({
      id: noteIdSchema.parse(id),
      userId,
      deviceId,
      now,
      title,
    }),
    preview: `${title} preview`,
    updatedAt,
  }
}

function documentWithText(text: string) {
  return {
    schemaVersion: 1 as const,
    editor: 'tiptap' as const,
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    },
  }
}

/** Stands in for what the repository writes after encrypting a note. */
function lockedVersionOf(note: PlaintextLocalNote): LocalNote {
  // A locked row carries no plaintext properties, so drop them rather than
  // letting an `undefined` sneak past the discriminated union.
  const rest = { ...note, properties: undefined }
  delete rest.properties

  return {
    ...rest,
    isLocked: true,
    title: null,
    preview: null,
    document: null,
    encryptedPayload: 'Y2lwaGVydGV4dA==',
    encryption: {
      version: 1,
      algorithm: 'AES-GCM-256',
      payloadNonce: 'bm9uY2U=',
      wrappedDek: 'ZGVr',
      wrapNonce: 'd3JhcA==',
    },
  }
}

function makeFolder(
  id: string,
  name: string,
  parentFolderId: LocalFolder['parentFolderId'] = null,
  sortIndex = 0,
): LocalFolder {
  return {
    id: folderIdSchema.parse(id),
    userId,
    name,
    parentFolderId,
    sortIndex,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    localRevision: 1,
    syncStatus: 'dirty',
    deviceId,
  }
}

function makeOperation(
  opId: string,
  noteId: NoteId,
  type: SyncOperation['type'] = 'note.update',
): SyncOperation {
  return {
    opId: operationIdSchema.parse(opId),
    noteId,
    userId,
    deviceId,
    type,
    payload: {
      noteId,
      source: 'contract-test',
    },
    baseRemoteRevision: null,
    createdAt: now,
    attemptCount: 0,
    lastError: null,
    status: 'pending',
  }
}

// Real SQLite for schema inspection and transaction delegation tests.
// The shared contract below uses the same isolated stores as the integration tests.
function sqliteDatabase() {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const bindings = (values: SqlBindValue[]) =>
    Object.fromEntries(values.map((value, index) => ['$' + (index + 1), value]))
  const database = withTransactions({
    async execute(query, values = []) {
      return { rowsAffected: Number(db.prepare(query).run(bindings(values)).changes) }
    },
    async select<T extends Record<string, unknown>>(query: string, values: SqlBindValue[] = []) {
      return db.prepare(query).all(bindings(values)) as T[]
    },
  })
  return { db, database }
}

it('keeps SQLite notes readable after the store is recreated on the same database', async () => {
  const { database } = sqliteDatabase()
  await initializeSqliteNotesStore(database)

  const firstSession = createSqliteNotesStore(database)
  const note = makeNote('note_sqlite_restart', 'SQLite restart')

  await firstSession.putNote(note)
  await initializeSqliteNotesStore(database)

  const secondSession = createSqliteNotesStore(database)

  expect(await secondSession.getNote(note.id)).toMatchObject({
    id: note.id,
    title: 'SQLite restart',
    updatedAt: now,
  })
  expect((await secondSession.listNotes()).map((storedNote) => storedNote.id)).toEqual([
    note.id,
  ])
})

it('delegates note and outbox writes to one database transaction', async () => {
  const { database } = sqliteDatabase()
  await initializeSqliteNotesStore(database)
  const store = createSqliteNotesStore(database)
  const commit = vi.spyOn(database, 'executeTransaction')
  const note = makeNote('note_native_transaction', 'Native transaction')

  await store.putNoteWithOp(
    note,
    makeOperation('op_native_transaction', note.id, 'note.create'),
  )

  expect(commit).toHaveBeenCalledTimes(1)
  expect(await store.getNote(note.id)).toMatchObject({ title: 'Native transaction' })
  expect(await store.listPendingOps(10)).toHaveLength(1)
})

it('migrates legacy note columns before creating dependent SQLite indexes', async () => {
  const { db, database } = sqliteDatabase()
  await initializeSqliteNotesStore(database)
  const note = makeNote('legacy', 'Old progress')
  await createSqliteNotesStore(database).putNote(note)
  db.exec(`
    drop index notes_parent_folder_idx;
    alter table notes drop column parent_folder_id;
    alter table notes drop column properties;
    alter table notes drop column search_text;
    alter table crypto_profiles drop column recovery;
  `)

  await initializeSqliteNotesStore(database)
  const columns = db.prepare('pragma table_info(notes)').all().map((row) => row.name)
  expect(columns).toEqual(expect.arrayContaining(['parent_folder_id', 'properties', 'search_text']))
  expect(db.prepare('pragma index_info(notes_parent_folder_idx)').all())
    .toMatchObject([{ name: 'parent_folder_id' }])
  expect(db.prepare('pragma table_info(crypto_profiles)').all().map((row) => row.name)).toContain('recovery')
  const restored = createSqliteNotesStore(database)
  expect(await restored.getNote(note.id)).toMatchObject({ title: note.title, parentFolderId: null })
  expect(await restored.searchNoteIds('preview')).toEqual([note.id])
})

describe.each(engines)('%s LocalNotesStore contract', (engine) => {
  async function openStore() {
    const { store, close } = await openLibrary(engine)
    onTestFinished(close)
    return store
  }

  it('orders full and projected history by timestamp, revision, then ascending operation id', async () => {
    const store = await openStore()
    const note = makeNote('ties', 'Current')
    const current = operationIdSchema.parse('op_z')
    await store.putNote({ ...note, localRevision: 4, lastOpId: current })
    for (const [id, revision, time] of [
      ['op_z', 4, later], ['op_b', 4, later], ['op_A', 4, later],
      ['op_💾', 4, later], ['op_\uE000', 4, later],
      ['op_1', 3, later], ['op_old', 10, now],
    ] as const) {
      const op = makeOperation(id, note.id)
      await store.enqueueOp({
        ...op, createdAt: time,
        payload: mapLocalNoteToSyncPayload({
          ...note, title: id, localRevision: revision, lastOpId: op.opId,
        }),
      })
    }
    // Include a supplementary character whose UTF-16 and UTF-8 orders differ.
    const expected = ['op_A', 'op_b', 'op_z', 'op_\uE000', 'op_💾', 'op_1', 'op_old']
    const versions = await store.listVersions(note.id)
    expect.soft(versions.map((row) => row.opId)).toEqual(expected)
    expect.soft((await store.listNoteOps(note.id)).map((row) => row.opId)).toEqual(expected)
    expect.soft((await store.listPendingOps(3)).map((row) => row.opId)).toEqual(['op_old', 'op_1', 'op_A'])
    expect(versions.filter((row) => row.isCurrent).map((row) => row.opId)).toEqual([current])
    expect(await store.getNoteOp(note.id, current)).toMatchObject({ opId: current })
    expect(await store.getNoteOp(noteIdSchema.parse('other'), current)).toBeNull()
    await store.deleteOps([current])
    expect(await store.getNoteOp(note.id, current)).toBeNull()
    expect(await store.listNoteOpSummaries(note.id)).toHaveLength(expected.length - 1)
    expect((await store.listVersions(note.id)).some((row) => row.isCurrent)).toBe(false)
  })

  it('projects live folder members and blocks missing, locked and pending image owners', async () => {
    const { store, images, close } = await openLibrary(engine)
    onTestFinished(close)
    const folder = makeFolder('owners', 'Owners')
    const open = { ...makeNote('open', 'Visible'), parentFolderId: folder.id }
    const locked = lockedVersionOf({ ...makeNote('locked', 'Private'), parentFolderId: folder.id })
    const trashed = { ...makeNote('trashed', 'Trash'), parentFolderId: folder.id, deletedAt }
    const waiting = makeNote('waiting', 'At root')
    const missing = noteIdSchema.parse('missing')
    await store.insertBackupBatch({ folders: [folder], notes: [open, locked, trashed, waiting], cryptoProfile: null })
    await store.setSyncState('images:await-lock:' + waiting.id, '1')
    await store.setSyncState('images:await-lock:' + open.id, '0')
    expect((await store.listFolderNoteIds(folder.id)).sort()).toEqual([locked.id, open.id])
    const ids = [open.id, missing, locked.id, waiting.id, trashed.id, missing]
    expect(await images.blockedPlaintextOwners?.([])).toEqual(new Set())
    expect(await images.blockedPlaintextOwners?.(ids)).toEqual(new Set([missing, locked.id, waiting.id]))
    const extra = Array.from({ length: 130 }, (_, n) => noteIdSchema.parse('absent_' + n))
    expect(await images.blockedPlaintextOwners?.([...ids, ...extra]))
      .toEqual(new Set([missing, locked.id, waiting.id, ...extra]))
    await store.setSyncState('images:await-lock:' + waiting.id, '0')
    expect(await images.blockedPlaintextOwners?.([waiting.id])).toEqual(new Set())
  })

  it('preserves folder membership and history when a batch is stale, then applies a fresh batch', async () => {
    const store = await openStore()
    const folder = makeFolder('parent', 'Inbox')
    const child = makeFolder('child', 'Child', folder.id)
    const note = { ...makeNote('entry', 'Ёлка 100%_тест'), parentFolderId: folder.id }
    await store.insertBackupBatch({ folders: [folder, child], notes: [note], cryptoProfile: null })
    expect(await store.listFolderNotes(folder.id)).toEqual([note])
    expect(await store.searchNoteIds('ЁЛКа 100%_')).toEqual([note.id])
    expect(await store.searchNoteIds('100%_другой')).toEqual([])
    expect(await store.listNotes([])).toEqual([])
    expect(await store.listNotes([note.id, note.id])).toHaveLength(1)
    await expect(store.deleteFolderBatch({ folder, children: [], moves: [], deletedAt })).rejects.toThrow()
    expect(await store.listFolderNotes(folder.id)).toEqual([note])
    expect(await store.listVersions(note.id)).toEqual([])
    const op = makeOperation('move', note.id)
    const moved = {
      ...note, localRevision: note.localRevision + 1, lastOpId: op.opId,
      parentFolderId: null, updatedAt: later,
    }
    await store.deleteFolderBatch({
      folder, deletedAt,
      children: [{ ...child, localRevision: child.localRevision + 1, parentFolderId: null, updatedAt: deletedAt }],
      moves: [{ note: moved, op: { ...op, createdAt: later, payload: mapLocalNoteToSyncPayload(moved) } }],
    })
    expect(await store.listFolderNotes(folder.id)).toEqual([])
    expect(await store.listFolders()).toMatchObject([{ id: child.id, parentFolderId: null }])
    expect(await store.getNote(note.id)).toEqual(moved)
    expect(await store.listVersions(note.id)).toMatchObject([{ opId: op.opId, isCurrent: true }])
    expect((await store.listLibraryIds()).folders.sort()).toEqual([child.id, folder.id])
    await expect(store.insertBackupBatch({
      folders: [makeFolder('duplicate', 'Rollback')], notes: [note], cryptoProfile: null,
    })).rejects.toThrow()
    expect(await store.getNote(note.id)).toEqual(moved)
    expect((await store.listLibraryIds()).folders.sort()).toEqual([child.id, folder.id])
  })

  it('keeps full chat history and backups when reading a window and reversing storage', async () => {
    const store = await openStore()
    const document = createChatDocumentFromMessages(Array.from({ length: 205 }, (_, i) => ({
      id: 'msg_' + i, createdAt: now,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Сообщение ' + i }] }],
    })))
    const note = createDraftLocalNote({
      id: noteIdSchema.parse('chat'), userId, deviceId, now, document,
      properties: { kind: 'chat', tags: [], markers: [], status: 'none' },
    })
    const op = { ...makeOperation('chat_op', note.id), payload: mapLocalNoteToSyncPayload(note) }
    await store.putNoteWithOp(note, op)
    const tail = await store.getWorkspaceNote(note.id, 100)
    expect(tail?.total).toBe(205)
    expect(parseChatMessages(tail!.note.document!).map((message) => message.id))
      .toEqual(Array.from({ length: 100 }, (_, i) => 'msg_' + (i + 105)))
    for (const mode of ['inline', 'paged'] as const) {
      await store.migrateChatStorage(note.id, mode)
      expect(await store.readChatPage(note.id, 2)).toEqual(document.content.content![2])
      expect(await store.readChatPage(note.id, 3)).toBeNull()
      expect(await store.getNote(note.id)).toEqual(note)
      expect(await store.listAllNotes()).toEqual([note])
      expect(await store.getNoteOp(note.id, op.opId)).toEqual(op)
      expect(await store.listPendingOps(1)).toEqual([op])
    }
  })

  it('rolls back a colliding conflict copy and holds pending edits until the remote lock is applied', async () => {
    const store = await openStore()
    const note = makeNote('draft', 'Local draft')
    const op = makeOperation('draft_op', note.id)
    const existing = makeNote('existing', 'Unrelated')
    await store.putNoteWithOp(note, op)
    await store.putNote(existing)
    const conflict = { ...note, syncStatus: 'conflict' as const }
    await expect(store.putConflict(conflict, lockedVersionOf(existing))).rejects.toThrow()
    expect(await store.getNote(note.id)).toEqual(note)
    expect(await store.getNote(existing.id)).toEqual(existing)
    expect(await store.isOpPending(op.opId)).toBe(true)

    const copy = lockedVersionOf(makeNote('copy', 'Peer'))
    await store.putConflict(conflict, copy)
    expect(await store.getNote(note.id)).toEqual(conflict)
    expect(await store.getNote(copy.id)).toEqual(copy)
    expect(await store.isOpPending(op.opId)).toBe(false)
    expect(await store.listPendingOps(1)).toEqual([])
    expect(await store.getNoteOp(note.id, op.opId)).toEqual(op)

    await store.putNoteWithOpReplacingNoteOps(lockedVersionOf(note))
    expect(await store.getNoteOp(note.id, op.opId)).toBeNull()
    expect(await store.getSyncState('notes:hold:' + note.id)).toBeNull()
    expect(await store.listVersions(note.id)).toEqual([])
    expect(await store.searchNoteIds('draft')).toEqual([])
  })

  it('retries failures, checks the owner of acknowledgements and never decreases remote revision', async () => {
    const store = await openStore()
    const note = makeNote('ack', 'Acknowledgement')
    const op = makeOperation('ack_op', note.id)
    await store.putNoteWithOp({ ...note, lastOpId: op.opId }, op)
    await store.markOpFailed(op.opId, 'offline')
    expect(await store.countFailedOps()).toBe(1)
    expect(await store.isOpPending(op.opId)).toBe(false)
    await store.retryFailedOps()
    expect(await store.countFailedOps()).toBe(0)
    expect(await store.isOpPending(op.opId)).toBe(true)
    expect(await store.markOpSynced(op.opId, { noteId: noteIdSchema.parse('wrong'), remoteRevision: 9 })).toBe(false)
    expect(await store.isOpPending(op.opId)).toBe(true)
    for (const remoteRevision of [8, 2]) {
      expect(await store.markOpSynced(op.opId, { noteId: note.id, remoteRevision })).toBe(true)
    }
    expect(await store.getNote(note.id)).toMatchObject({
      syncStatus: 'synced', remoteRevision: 8, baseRemoteRevision: 8,
    })
  })

  it('stores notes locally and lists only non-deleted notes by update time', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const first = makeNote('note_first', 'First note', now)
      const second = makeNote('note_second', 'Second note', later)

      await store.putNote(first)
      await store.putNote(second)

      expect(await store.getNote(first.id)).toMatchObject({
        id: first.id,
        title: 'First note',
      })

      expect((await store.listNotes()).map((note) => note.id)).toEqual([
        second.id,
        first.id,
      ])

      await store.softDeleteNote(second.id)

      expect((await store.listNotes()).map((note) => note.id)).toEqual([first.id])
      expect((await store.getNote(second.id))?.deletedAt).not.toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('searches note bodies, not just the preview', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      // The needle sits well past the 180-character preview cut-off, so a
      // preview-only search could never have found it.
      const filler = 'padding sentence that fills the preview. '.repeat(12)
      const note = makeNote('note_body', 'Groceries')
      await store.putNote({
        ...note,
        document: documentWithText(`${filler} the codeword is zarnitsa.`),
      })
      await store.putNote(makeNote('note_other', 'Unrelated'))

      expect(await store.searchNoteIds('zarnitsa')).toEqual([note.id])
      // Matching is case-insensitive and still covers the title.
      expect(await store.searchNoteIds('ZARNITSA')).toEqual([note.id])
      expect(await store.searchNoteIds('groceries')).toEqual([note.id])
      expect(await store.searchNoteIds('nothing-matches-this')).toEqual([])
      expect(await store.searchNoteIds('   ')).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('matches note tags and skips deleted notes', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const tagged = makeNote('note_tagged', 'Tagged note')
      await store.putNote({
        ...tagged,
        properties: { kind: 'standard', markers: [], status: 'none', tags: ['Reisen'] },
      })
      const removed = makeNote('note_removed', 'Reisen in the title')
      await store.putNote(removed)
      await store.softDeleteNote(removed.id)

      expect(await store.searchNoteIds('reisen')).toEqual([tagged.id])
    } finally {
      await cleanup()
    }
  })

  it('never exposes a locked note body to search', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const secret = 'zarnitsa'
      const plain = makeNote('note_to_lock', 'Will be locked')
      await store.putNote({ ...plain, document: documentWithText(secret) })
      expect(await store.searchNoteIds(secret)).toEqual([plain.id])

      // Locking replaces the row with ciphertext; the searchable shadow of the
      // old plaintext must disappear with it.
      await store.putNote(lockedVersionOf(plain))

      expect(await store.searchNoteIds(secret)).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('writes note mutation and outbox operation atomically', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const note = makeNote('note_atomic', 'Atomic note')
      const op = makeOperation('op_atomic_1', note.id, 'note.create')

      await store.putNoteWithOp(note, op)

      expect(await store.getNote(note.id)).toMatchObject({
        id: note.id,
        title: 'Atomic note',
      })
      expect((await store.listPendingOps(10)).map((pending) => pending.opId)).toEqual([
        op.opId,
      ])
    } finally {
      await cleanup()
    }
  })

  it('can replace all note operations atomically when a note becomes encrypted', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const note = makeNote('note_replace_ops', 'Replace ops')
      await store.putNoteWithOp(note, makeOperation('op_replace_1', note.id, 'note.create'))
      await store.enqueueOp(makeOperation('op_replace_2', note.id, 'note.update'))

      const encryptedNote: LocalNote = {
        ...note,
        title: null,
        preview: null,
        isLocked: true,
        document: null,
        encryptedPayload: 'ciphertext.base64',
        encryption: {
          version: 1,
          algorithm: 'AES-GCM-256',
          payloadNonce: 'payload-nonce',
          wrappedDek: 'wrapped-dek',
          wrapNonce: 'wrap-nonce',
        },
        localRevision: note.localRevision + 1,
        syncStatus: 'dirty',
      }
      const lockOp = makeOperation('op_replace_lock', note.id, 'note.lock')

      await store.putNoteWithOpReplacingNoteOps(encryptedNote, lockOp)

      expect(await store.getNote(note.id)).toMatchObject({
        isLocked: true,
        title: null,
        document: null,
      })
      expect((await store.listPendingOps(10)).map((op) => op.opId)).toEqual([
        lockOp.opId,
      ])
    } finally {
      await cleanup()
    }
  })

  it('rolls back note mutation when outbox write fails', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const note = makeNote('note_rollback', 'Original')
      const op = makeOperation('op_duplicate', note.id)

      await store.putNoteWithOp(note, op)

      const updated: LocalNote = {
        ...note,
        title: 'Should rollback',
        updatedAt: later,
        localRevision: note.localRevision + 1,
      }

      await expect(store.putNoteWithOp(updated, op)).rejects.toThrow()

      expect(await store.getNote(note.id)).toMatchObject({
        title: 'Original',
        updatedAt: now,
      })
    } finally {
      await cleanup()
    }
  })

  it('soft deletes notes with an outbox operation atomically', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const note = makeNote('note_delete', 'Delete me')
      await store.putNote(note)

      const op = makeOperation('op_delete', note.id, 'note.delete')
      await store.softDeleteNoteWithOp(note.id, deletedAt, op)

      expect(await store.listNotes()).toEqual([])
      expect((await store.getNote(note.id))?.deletedAt).toBe(deletedAt)
      expect((await store.listPendingOps(10)).map((pending) => pending.opId)).toEqual([
        op.opId,
      ])
    } finally {
      await cleanup()
    }
  })

  it('lists deleted notes and can purge them locally', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const first = makeNote('note_deleted_first', 'Deleted first', now)
      const second = makeNote('note_deleted_second', 'Deleted second', later)
      const kept = makeNote('note_deleted_kept', 'Kept note')

      await store.putNote(first)
      await store.putNote(second)
      await store.putNote(kept)
      await store.softDeleteNoteWithOp(
        first.id,
        deletedAt,
        makeOperation('op_deleted_first', first.id, 'note.delete'),
      )
      await store.softDeleteNoteWithOp(
        second.id,
        later,
        makeOperation('op_deleted_second', second.id, 'note.delete'),
      )

      expect((await store.listNotes()).map((note) => note.id)).toEqual([kept.id])
      expect((await store.listDeletedNotes()).map((note) => note.id)).toEqual([
        first.id,
        second.id,
      ])

      await store.hardDeleteNote(first.id)

      expect(await store.getNote(first.id)).toBeNull()
      expect((await store.listDeletedNotes()).map((note) => note.id)).toEqual([
        second.id,
      ])
    } finally {
      await cleanup()
    }
  })

  it('stores folders and soft deletes them locally', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const parent = makeFolder('folder_parent', 'Parent')
      const child = makeFolder('folder_child', 'Child', parent.id, 1)

      await store.putFolder(parent)
      await store.putFolder(child)

      expect((await store.listFolders()).map((folder) => folder.id)).toEqual([
        parent.id,
        child.id,
      ])

      await store.putFolder({
        ...child,
        name: 'Child renamed',
        localRevision: child.localRevision + 1,
      })

      expect((await store.listFolders()).find((folder) => folder.id === child.id)).toMatchObject({
        name: 'Child renamed',
        parentFolderId: parent.id,
      })

      await store.softDeleteFolder(parent.id, deletedAt)

      expect((await store.listFolders()).map((folder) => folder.id)).toEqual([child.id])
    } finally {
      await cleanup()
    }
  })

  it('updates operation status and sync state', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const note = makeNote('note_ops', 'Ops')
      const op = makeOperation('op_status', note.id)

      expect(await store.countPendingOps()).toBe(0)
      await store.putNoteWithOp(note, op)
      expect(await store.countPendingOps()).toBe(1)
      await store.markOpFailed(op.opId, 'network down')

      expect(await store.listPendingOps(10)).toEqual([])
      expect(await store.countPendingOps()).toBe(0)

      await store.markOpSynced(op.opId)
      expect(await store.countPendingOps()).toBe(0)
      await store.setSyncState('notes:last_server_revision', '42')

      expect(await store.getSyncState('notes:last_server_revision')).toBe('42')
    } finally {
      await cleanup()
    }
  })

  it('stores the local crypto profile for encrypted notes', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      await store.setCryptoProfile({
        userId,
        version: 1,
        kdf: {
          name: 'PBKDF2',
          hash: 'SHA-256',
          iterations: 310000,
        },
        salt: 'salt.base64',
        wrappedMasterKey: 'wrapped-master-key.base64',
        wrapNonce: 'wrap-nonce.base64',
        recovery: {
          kdf: {
            name: 'PBKDF2',
            hash: 'SHA-256',
            iterations: 310000,
          },
          salt: 'recovery-salt.base64',
          wrappedMasterKey: 'recovery-wrapped-master-key.base64',
          wrapNonce: 'recovery-wrap-nonce.base64',
        },
        updatedAt: now,
      })

      expect(await store.getCryptoProfile(userId)).toEqual({
        userId,
        version: 1,
        kdf: {
          name: 'PBKDF2',
          hash: 'SHA-256',
          iterations: 310000,
        },
        salt: 'salt.base64',
        wrappedMasterKey: 'wrapped-master-key.base64',
        wrapNonce: 'wrap-nonce.base64',
        recovery: {
          kdf: {
            name: 'PBKDF2',
            hash: 'SHA-256',
            iterations: 310000,
          },
          salt: 'recovery-salt.base64',
          wrappedMasterKey: 'recovery-wrapped-master-key.base64',
          wrapNonce: 'recovery-wrap-nonce.base64',
        },
        updatedAt: now,
      })
    } finally {
      await cleanup()
    }
  })

  it('reads a profile written before recovery keys existed', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      await store.setCryptoProfile({
        userId,
        version: 1,
        kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 310000 },
        salt: 'salt.base64',
        wrappedMasterKey: 'wrapped-master-key.base64',
        wrapNonce: 'wrap-nonce.base64',
        recovery: null,
        updatedAt: now,
      })

      // Such a vault still opens with its master password; it simply has no
      // second way in until the user creates one.
      expect(await store.getCryptoProfile(userId)).toMatchObject({
        recovery: null,
        wrappedMasterKey: 'wrapped-master-key.base64',
      })
    } finally {
      await cleanup()
    }
  })

  it('stores automation events for the in-process Automation Gateway', async () => {
    const { store, close: cleanup } = await openLibrary(engine)

    try {
      const eventId = automationEventIdSchema.parse('automation_event_contract_1')
      await store.appendAutomationEvent({
        id: eventId,
        userId,
        noteId: noteIdSchema.parse('note_event'),
        event: {
          type: 'note.updated',
          noteId: noteIdSchema.parse('note_event'),
          changedFields: ['title'],
        },
        eventType: 'note.updated',
        createdAt: now,
        deliveredAt: null,
      })

      expect(await store.listAutomationEvents(10)).toEqual([
        {
          id: eventId,
          userId,
          noteId: noteIdSchema.parse('note_event'),
          event: {
            type: 'note.updated',
            noteId: noteIdSchema.parse('note_event'),
            changedFields: ['title'],
          },
          eventType: 'note.updated',
          createdAt: now,
          deliveredAt: null,
        },
      ])

      await store.markAutomationEventDelivered(eventId, later)

      expect((await store.listAutomationEvents(10))[0]).toMatchObject({
        deliveredAt: later,
      })
    } finally {
      await cleanup()
    }
  })
})
