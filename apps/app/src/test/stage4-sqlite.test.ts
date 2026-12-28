// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { noteIdSchema } from '@/shared/contracts'
import { identity, openLibrary } from './stage4-harness'

let db: Awaited<ReturnType<typeof openLibrary>>
let repo: DefaultNoteRepository
beforeEach(async () => {
  db = await openLibrary('SQLite')
  repo = new DefaultNoteRepository({ ...identity, localStore: db.store })
  return () => db.close()
})

it.each(['addition', 'edit', 'ack', 'rename'])('rejects a stale SQLite folder batch after %s', async (change) => {
  const folder = await repo.createFolder({ name: 'parent' })
  const id = await repo.createNote({ parentFolderId: folder })
  const commit = db.store.deleteFolderBatch.bind(db.store)
  vi.spyOn(db.store, 'deleteFolderBatch').mockImplementationOnce(async (batch) => {
    const note = (await db.store.getNote(id))!
    switch (change) {
      case 'addition':
        await db.store.putNote({ ...note, id: noteIdSchema.parse('late') })
        break
      case 'edit':
        await db.store.putNote({ ...note, localRevision: note.localRevision + 1 })
        break
      case 'ack':
        await db.store.markOpSynced(note.lastOpId!, { noteId: id, remoteRevision: 1 })
        break
      case 'rename':
        await db.store.putFolder({ ...batch.folder, name: 'new', localRevision: batch.folder.localRevision + 1 })
        break
    }
    return commit(batch)
  })
  await expect(repo.deleteFolder(folder)).rejects.toThrow('Folder contents changed during deletion. Please retry.')
  expect((await db.store.getNote(id))?.parentFolderId).toBe(folder)
  expect(await db.store.listFolders()).toHaveLength(1)
  expect(await db.store.listNoteOps(id)).toHaveLength(1)
  if (change === 'ack') expect((await db.store.getNote(id))?.remoteRevision).toBe(1)
})

it('does not overwrite a concurrent insert or commit a preceding chunk on backup collision', async () => {
  const id = await repo.createNote({ title: 'keep' })
  const original = (await db.store.getNote(id))!
  const notes = Array.from({ length: 55 }, (_, i) => ({
    ...original, id: noteIdSchema.parse('copy_' + i),
  }))
  await expect(db.store.insertBackupBatch({
    folders: [], cryptoProfile: null, notes: [...notes, original],
  })).rejects.toThrow()
  expect(await db.store.listAllNotes()).toEqual([original])
})

it('serializes overlapping fallback transactions and recovers after one rolls back', async () => {
  const id = await repo.createNote({ title: 'original' })
  const note = (await db.store.getNote(id))!
  const other = { ...note, id: noteIdSchema.parse('other') }
  const successful = await Promise.allSettled([
    db.store.insertBackupBatch({ cryptoProfile: null, folders: [], notes: [note] }),
    db.store.insertBackupBatch({ cryptoProfile: null, folders: [], notes: [other] }),
  ])
  expect(successful.map((result) => result.status)).toEqual(['rejected', 'fulfilled'])
  expect(await db.store.getNote(other.id)).toEqual(other)
})
