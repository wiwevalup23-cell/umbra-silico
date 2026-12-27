// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { createDraftLocalNote, noteIdSchema } from '@/shared/contracts'
import { engines, identity, openLibrary } from './stage4-harness'

const now = '2026-01-01T00:00:00.000Z'

describe.each(engines)('%s library batches', (engine) => {
  let db: Awaited<ReturnType<typeof openLibrary>>
  beforeEach(async () => {
    db = await openLibrary(engine)
    return () => db.close()
  })

  it('rolls back child folders, all moves and history if the second operation collides', async () => {
    let collide = false
    const emit = vi.fn().mockResolvedValue(undefined)
    const repo = new DefaultNoteRepository({
      ...identity, localStore: db.store, automationEvents: { emit },
      idFactory: (kind) => collide ? 'duplicate' : kind + crypto.randomUUID(),
    })
    const parentFolderId = await repo.createFolder({ name: 'parent' })
    await repo.createFolder({ name: 'child', parentFolderId })
    await repo.createNote({ parentFolderId })
    await repo.createNote({ parentFolderId })
    const before = await repo.readBackupData()
    emit.mockClear()
    collide = true
    await expect(repo.deleteFolder(parentFolderId)).rejects.toThrow()
    expect(await repo.readBackupData()).toEqual(before)
    expect(await db.store.countPendingOps()).toBe(2)
    expect(emit).not.toHaveBeenCalled()
  })

  it('rolls back an interrupted additive import and skips duplicates on retry', async () => {
    const repo = new DefaultNoteRepository({ ...identity, localStore: db.store })
    const notes = ['first','second'].map(id =>
      createDraftLocalNote({ ...identity, id: noteIdSchema.parse(id), now }))
    db.failInsertion('second')
    await expect(repo.restoreBackupData({ notes, folders: [], cryptoProfile: null })).rejects.toThrow()
    expect(await db.store.listAllNotes()).toEqual([])
    const data = { notes: [notes[0], { ...notes[0], title: 'duplicate' }], folders: [], cryptoProfile: null }
    expect(await repo.restoreBackupData(data)).toMatchObject({ notesAdded: 1, notesSkipped: 1 })
    expect(await repo.restoreBackupData(data)).toMatchObject({ notesAdded: 0, notesSkipped: 2 })
    expect((await db.store.getNote(notes[0].id))?.title).toBe(notes[0].title)
  })

  it('publishes a single final list and preserves per-note history on equal clocks', async () => {
    const repo = new DefaultNoteRepository({ ...identity, localStore: db.store, clock: () => now })
    const parentFolderId = await repo.createFolder({ name: 'folder' })
    const a = await repo.createNote({ parentFolderId })
    const b = await repo.createNote({ parentFolderId })
    const list = repo.liveNoteList()
    await vi.waitFor(() => expect(list.getSnapshot()).toHaveLength(2))
    const changed = vi.fn()
    list.subscribe(changed)
    await repo.deleteFolder(parentFolderId)
    expect(changed).toHaveBeenCalledTimes(1)
    for (const id of [a, b]) {
      const note = await db.store.getNote(id)
      expect(note).toMatchObject({ localRevision: 2, parentFolderId: null })
      expect(note!.updatedAt > now).toBe(true)
      expect(await db.store.listNoteOps(id)).toHaveLength(2)
    }
    list.dispose()
  })
})
