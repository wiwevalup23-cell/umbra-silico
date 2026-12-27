import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'

let store: DexieNotesStore
let repository: DefaultNoteRepository

beforeEach(() => {
  store = new DexieNotesStore({ databaseName: crypto.randomUUID() })
  repository = new DefaultNoteRepository({ localStore: store, userId: 'test', deviceId: 'test' })
})
afterEach(() => store.db.delete())

it('rejects stale membership and rolls back the entire move on an operation failure', async () => {
  const parent = await repository.createFolder({ name: 'Parent' })
  const child = await repository.createFolder({ name: 'Child', parentFolderId: parent })
  const id = await repository.createNote({ parentFolderId: parent, title: 'First' })
  const folder = (await store.listFolders()).find((item) => item.id === parent)!
  const stale = { folder, deletedAt: new Date().toISOString(), children: [], moves: [] }
  await expect(store.deleteFolderBatch(stale)).rejects.toThrow()
  const before = await store.listNoteOps(id)
  const fail = () => { throw new Error('synthetic operation failure') }
  store.db.noteOps.hook('creating', fail)
  await expect(repository.deleteFolder(parent)).rejects.toThrow('synthetic operation failure')
  store.db.noteOps.hook('creating').unsubscribe(fail)
  expect(await store.listNoteOps(id)).toEqual(before)
  expect((await store.listFolders()).find((item) => item.id === child)?.parentFolderId).toBe(parent)
  expect((await store.getNote(id))?.parentFolderId).toBe(parent)
  expect(await store.listFolders()).toContainEqual(folder)
})

it('rejects a duplicate backup key without adding preceding rows or resurrecting tombstones', async () => {
  const id = await repository.createNote({ title: 'Current' })
  const folderId = await repository.createFolder({ name: 'Old' })
  const folder = (await store.listFolders())[0]
  await repository.deleteFolder(folderId)
  expect((await store.db.folders.get(folderId))?.localRevision).toBe(folder.localRevision + 1)
  await repository.deleteNote(id)
  expect(await store.listLibraryIds()).toEqual({ notes: [id], folders: [folderId] })
  const note = (await store.getNote(id))!
  await expect(store.insertBackupBatch({
    cryptoProfile: null, folders: [{ ...folder, id: 'copy' as typeof folderId }], notes: [note],
  })).rejects.toThrow()
  expect(await store.listFolders()).toEqual([])
  expect(await store.listNotes()).toEqual([])
  expect(await store.getNote(id)).toEqual(note)
})
