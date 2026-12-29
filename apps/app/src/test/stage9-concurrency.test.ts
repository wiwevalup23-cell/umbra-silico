// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createChatDocumentFromMessages, parseChatMessages } from '@/chat'
import { DefaultNoteRepository } from '@/repository'
import { engines, identity, openLibrary } from './stage4-harness'

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it.each(engines)('%s uses the saved revision when deletion waits for an editor', async engine => {
  const { store, close } = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: store })
  try {
    const folder = await repo.createFolder({ name: 'inbox' })
    const id = await repo.createNote({ parentFolderId: folder })
    const enter = signal()
    const resume = signal()
    const captured = signal()
    const put = store.putNoteWithOp.bind(store)
    const read = store.listFolderNoteIds.bind(store)
    vi.spyOn(store, 'putNoteWithOp').mockImplementationOnce(async (...args) => {
      enter.resolve()
      await resume.promise
      return put(...args)
    })
    vi.spyOn(store, 'listFolderNoteIds').mockImplementationOnce(async folderId => {
      const notes = await read(folderId)
      captured.resolve()
      return notes
    })
    const saving = repo.updateNote(id, { title: 'latest' })
    await enter.promise
    const deleting = repo.deleteFolder(folder)
    await captured.promise
    resume.resolve()
    await Promise.all([saving, deleting])
    expect(await store.getNote(id)).toMatchObject({ title: 'latest', parentFolderId: null, localRevision: 3 })
    expect(await store.listNoteOps(id)).toHaveLength(3)
  } finally { await close() }
})

it.each(engines)('%s failed full history request does not leak into background refresh', async engine => {
  const { store, close } = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: store })
  const id = await repo.createNote({ document: createChatDocumentFromMessages(
    Array.from({ length: 250 }, (_, i) => ({ id: 'm' + i, createdAt: '2026-12-28T00:00:00.000Z',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Message ' + i }] }] })),
  ) })
  const view = repo.liveWorkspaceNote(id)
  try {
    await view.refresh()
    const more = view.getSnapshot()!.chatWindow!.loadMore
    await more(150)
    const read = vi.spyOn(store, 'getWorkspaceNote').mockRejectedValueOnce(new Error('busy'))
    await expect(more(Infinity)).rejects.toThrow('busy')
    await repo.updateNote(id, { title: 'rename' })
    expect(read).toHaveBeenLastCalledWith(id, 150)
    expect(parseChatMessages(view.getSnapshot()!.document!)).toHaveLength(150)
    const paused = signal()
    const entered = signal()
    // Interleave an invalidation and a second expansion with the first read.
    // Use the original method for the queued reads after the paused one.
    read.mockRestore()
    const delegated = store.getWorkspaceNote.bind(store)
    vi.spyOn(store, 'getWorkspaceNote').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await paused.promise
      return delegated(...args)
    })
    const pending = more(200)
    await entered.promise
    const all = more(Infinity)
    await repo.updateNote(id, { title: 'in flight' })
    expect(parseChatMessages(view.getSnapshot()!.document!)).toHaveLength(150)
    paused.resolve()
    await Promise.all([pending, all])
    expect(parseChatMessages(view.getSnapshot()!.document!)).toHaveLength(250)
  } finally { view.dispose(); await close() }
})
