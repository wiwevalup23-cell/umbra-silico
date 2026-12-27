import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'
import { noteToRow } from '@/local-store/serialization'
import { createDraftLocalNote, deviceIdSchema, noteIdSchema, userIdSchema } from '@/shared/contracts'

let store: DexieNotesStore
let repository: DefaultNoteRepository
const now = '2026-12-28T01:00:00.000Z'
beforeEach(() => {
  store = new DexieNotesStore({ databaseName: crypto.randomUUID() })
  repository = new DefaultNoteRepository({ localStore: store, userId: 'test', deviceId: 'test' })
})
afterEach(() => store.db.delete())

it('backfills version 3 data in bounded batches without changing the source rows', async () => {
  const old = new Dexie(store.db.name)
  old.version(3).stores({
    notes: 'id, userId, updatedAt, deletedAt, parentFolderId, isLocked, syncStatus, remoteRevision',
    noteOps: 'opId, noteId, userId, status, createdAt',
    syncState: 'key',
    cryptoProfiles: 'userId',
    automationEvents: 'id, userId, noteId, eventType, createdAt, deliveredAt',
    folders: 'id, userId, parentFolderId, deletedAt, updatedAt',
    images: 'id, noteId, deletedAt, createdAt',
    imageBlobs: '[imageId+tier], imageId',
  })
  const rows = Array.from({ length: 67 }, (_, i) => {
    const value = createDraftLocalNote({
      id: noteIdSchema.parse('n' + i), userId: userIdSchema.parse('test'),
      deviceId: deviceIdSchema.parse('test'), now, title: 'Запись ' + i,
    })
    return { ...noteToRow(value), searchText: undefined, preview: 'Матрёшка ' + i }
  })
  try {
    await old.table('notes').bulkAdd(rows)
    await old.table('noteOps').bulkAdd(rows.map((row, i) => ({
      opId: 'op' + i, noteId: row.id, createdAt: now, type: 'note.update',
      payload: JSON.stringify({ note: { title: row.title, preview: row.preview, isLocked: false } }),
    })))
  } finally {
    old.close()
  }
  expect(await store.listNotes()).toHaveLength(67)
  expect(await store.searchNoteIds('ТРЁШКА 66')).toEqual(['n66'])
  expect(await store.listVersions(noteIdSchema.parse('n66'))).toMatchObject([{ title: 'Запись 66' }])
  expect(await store.db.notes.get('n66')).toEqual(rows[66])
})

it('uses lightweight list, search, retention and version records, including after reopen', async () => {
  const id = await repository.createNote({
    title: 'Ёжик',
    properties: { kind: 'standard', markers: [], status: 'none', tags: ['Синий', 'Зелёный'] },
  })
  await repository.updateNote(id, { title: 'Белый ЁЖИК' })
  store.db.close()
  await store.db.open()
  const notes = vi.spyOn(store.db.notes, 'toArray')
  const ops = vi.spyOn(store.db.noteOps, 'where')
  expect(await store.listNotes()).toMatchObject([{ title: 'Белый ЁЖИК' }])
  expect(await store.listDeletedNotes()).toEqual([])
  expect(await store.searchNoteIds('ый ёж')).toEqual([id])
  expect(await store.searchNoteIds('ЛЁН')).toEqual([id])
  expect(await store.searchNoteIds('ий зел')).toEqual([])
  expect(await store.listVersions(id)).toMatchObject([
    { title: 'Белый ЁЖИК', isCurrent: true }, { title: 'Ёжик', isCurrent: false },
  ])
  expect(await store.listNoteOpSummaries(id)).toHaveLength(2)
  expect(notes).not.toHaveBeenCalled()
  expect(ops).not.toHaveBeenCalled()
  expect(await store.db.noteList.get(id)).not.toHaveProperty('document')
  expect((await store.db.opHistory.toArray())[0]).not.toHaveProperty('payload')
  await repository.lockNote(id, { masterPassword: 'synthetic passphrase' })
  for (const table of [store.db.noteList, store.db.noteSearch, store.db.opHistory]) {
    expect(JSON.stringify(await table.toArray()).toLocaleLowerCase()).not.toMatch(/ёжик|зелёный/)
  }
  expect(await store.searchNoteIds('ёжик')).toEqual([])
})

it('preserves primary key tie order for small and large match sets and skips missing keys', async () => {
  const rows = Array.from({ length: 132 }, (_, i) => createDraftLocalNote({
    id: noteIdSchema.parse('k' + i), userId: userIdSchema.parse('test'),
    deviceId: deviceIdSchema.parse('test'), now, title: 'Совпадение ' + i,
  }))
  await store.insertBackupBatch({ cryptoProfile: null, notes: rows, folders: [] })
  const ids = rows.map((note) => note.id).reverse()
  const missing = noteIdSchema.parse('missing')
  for (const count of [0, 1, 20, 128, 132]) {
    const selected = ids.slice(0, count)
    const list = await store.listNotes([...selected, ...selected, missing])
    expect(list.map((item) => item.id)).toEqual([...selected].sort())
  }
  expect(await store.listNotes([])).toEqual([])
})
