// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { engines, identity, openLibrary } from './stage4-harness'

it.each(engines)('%s chooses only an unambiguous active note without scanning the library', async engine => {
  const { store, close } = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: store })
  try {
    expect(await repo.firstVisibleNoteId()).toBeNull()
    const older = await repo.createNote({ title: 'Older' })
    const newer = await repo.createNote({ title: 'Newer' })
    const first = (await store.getNote(older))!
    const second = (await store.getNote(newer))!
    await store.putNote({ ...first, updatedAt: '2026-12-28T12:00:00.000Z' })
    await store.putNote({ ...second, updatedAt: '2026-12-28T15:00:00.000Z' })
    const all = vi.spyOn(store, 'listNotes')
    const read = vi.spyOn(store, 'getNote')
    expect(await repo.firstVisibleNoteId()).toBe(newer)
    await store.putNote({ ...second, updatedAt: '2026-12-28T12:00:00.000Z' })
    expect(await repo.firstVisibleNoteId()).toBeNull()
    expect(all).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    await repo.deleteNote(newer)
    expect([older, null]).toContain(await repo.firstVisibleNoteId())
    expect((await store.listNotes()).map(note => note.id)).toEqual([older])
    expect((await store.listDeletedNotes()).map(note => note.id)).toEqual([newer])
    await repo.restoreNote(newer)
    expect(await store.listDeletedNotes()).toEqual([])
  } finally { await close() }
})

it.each(engines)('%s counts only live, filed notes and avoids building a second library', async engine => {
  const { store, close } = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: store })
  try {
    const parent = await repo.createFolder({ name: 'Field' })
    const child = await repo.createFolder({ name: 'Botany', parentFolderId: parent })
    await repo.createNote({ title: 'Unfiled' })
    await repo.createNote({ parentFolderId: parent })
    const removed = await repo.createNote({ parentFolderId: parent })
    await repo.createNote({ parentFolderId: child })
    await repo.deleteNote(removed)
    const list = vi.spyOn(store, 'listNotes')
    expect(await store.folderNoteCounts()).toEqual(new Map([[parent, 1], [child, 1]]))
    const tree = repo.liveFolderTree()
    try {
      await vi.waitFor(() => expect(tree.getSnapshot()).toHaveLength(1))
      expect(tree.getSnapshot()[0]).toMatchObject({ noteCount: 1, children: [{ noteCount: 1 }] })
      expect(list).not.toHaveBeenCalled()
    } finally { tree.dispose() }
  } finally { await close() }
})
