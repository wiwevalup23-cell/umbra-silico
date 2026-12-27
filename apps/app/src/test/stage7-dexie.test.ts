// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createChatDocumentFromMessages, parseChatMessages } from '@/chat'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'

let store: DexieNotesStore
let repository: DefaultNoteRepository

beforeEach(() => {
  store = new DexieNotesStore({ databaseName: crypto.randomUUID() })
  repository = new DefaultNoteRepository({ localStore: store, userId: 'test', deviceId: 'test' })
})
afterEach(() => store.db.delete())

function chat(count: number) {
  return createChatDocumentFromMessages(Array.from({ length: count }, (_, i) => ({
    id: 'm' + i,
    createdAt: '2026-12-28T00:00:00.000Z',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Уникальное сообщение ' + i }] },
      { type: 'imageBlock', attrs: { imageId: 'img_' + i } },
    ],
  })))
}

it('deduplicates shared pages and keeps only pages referenced by live snapshots', async () => {
  const id = await repository.createNote({ document: chat(101) })
  const [old] = await store.listNoteOps(id)
  await repository.updateNote(id, { document: chat(102) })
  expect(await store.db.chatPages.count()).toBe(3)
  const before = await store.listNoteOps(id)
  expect(before[1]).toEqual(old)
  expect(await store.listPendingOps(2)).toEqual([...before].reverse())
  expect(await store.readChatPage(id, 1)).toEqual(chat(102).content.content![1])
  expect(await store.readChatPage(id, 2)).toBeNull()
  expect(JSON.stringify(await store.db.noteOps.toArray())).not.toContain('img_88')
  expect((await store.db.notes.get(id))?.document).not.toContain('img_88')
  await store.deleteOps([old.opId])
  expect(await store.db.chatPages.count()).toBe(2)
  expect((await store.getNote(id))?.document).toEqual(chat(102))
  await store.deleteOps([before[0].opId])
  expect(await store.db.chatPages.count()).toBe(2)
  await store.hardDeleteNote(id)
  expect(await store.db.chatPages.count()).toBe(0)
  expect(await store.db.chatRefs.count()).toBe(0)
})

it('converts retained history in both directions and rolls migration failure back', async () => {
  const id = await repository.createNote({ document: chat(102) })
  await repository.updateNote(id, { document: chat(103) })
  const ops = await store.listNoteOps(id)
  const note = await store.getNote(id)
  const versions = await store.listVersions(id)
  await store.migrateChatStorage(id, 'inline')
  expect(await store.db.chatPages.count()).toBe(0)
  expect(await store.db.chatRefs.count()).toBe(0)
  expect((await store.db.notes.get(id))?.document).toContain('img_88')
  expect(await store.readChatPage(id, 0)).toEqual(chat(103).content.content![0])
  expect(await store.listNoteOps(id)).toEqual(ops)
  const fail = () => { throw new Error('synthetic failure') }
  store.db.chatPages.hook('creating', fail)
  await expect(store.migrateChatStorage(id, 'paged')).rejects.toThrow('synthetic failure')
  store.db.chatPages.hook('creating').unsubscribe(fail)
  expect(await store.db.chatPages.count()).toBe(0)
  expect(await store.getNote(id)).toEqual(note)
  expect(await store.listNoteOps(id)).toEqual(ops)
  await store.migrateChatStorage(id, 'paged')
  await store.migrateChatStorage(id, 'paged')
  store.db.close()
  await store.db.open()
  expect(await store.db.chatPages.count()).toBe(3)
  expect(await store.getNote(id)).toEqual(note)
  expect(await store.listNoteOps(id)).toEqual(ops)
  expect(await store.listVersions(id)).toEqual(versions)
  expect(await store.searchNoteIds('УНИКАЛЬНОЕ')).toEqual([id])
  await repository.restoreNoteVersion(id, ops[1].opId)
  expect((await store.getNote(id))?.document).toEqual(chat(102))
  await repository.lockNote(id, { masterPassword: 'test passphrase' })
  expect(await store.readChatPage(id, 0)).toBeNull()
  expect(await store.db.chatPages.count()).toBe(0)
  expect(await store.db.chatRefs.count()).toBe(0)
  expect(JSON.stringify(await repository.readBackupData())).not.toContain('img_88')
  expect(await store.searchNoteIds('УНИКАЛЬНОЕ')).toEqual([])
})

it('reads an intact page independently and rejects incomplete full snapshots', async () => {
  const id = await repository.createNote({ document: chat(101) })
  const page = (await store.db.chatPages.toArray()).find((row) => row.data.includes('"img_100"'))!
  await store.db.chatPages.delete(page.id)
  expect(await store.readChatPage(id, 0)).toEqual(chat(101).content.content![0])
  await expect(store.readChatPage(id, 1)).rejects.toThrow(/chat page/i)
  await expect(store.getNote(id)).rejects.toThrow(/chat page/i)
  await expect(store.listPendingOps(10)).rejects.toThrow(/chat page/i)
  await expect(store.migrateChatStorage(id, 'inline')).rejects.toThrow(/chat page/i)
})

it('keeps a pending snapshot independent of a different live document across purge', async () => {
  const id = await repository.createNote({ document: chat(102) })
  const [op] = await store.listNoteOps(id)
  const current = (await store.getNote(id))!
  if (current.isLocked) throw new Error('Expected a synthetic open chat')
  await store.deleteOps([op.opId])
  await store.putNoteWithOp({ ...current, document: chat(103) }, op)
  expect(await store.db.chatPages.count()).toBe(3)
  await store.hardDeleteNote(id)
  expect(await store.db.chatPages.count()).toBe(2)
  expect(await store.listVersions(id)).toEqual([])
  expect(await store.listPendingOps(1)).toEqual([op])
  await store.migrateChatStorage(id, 'inline')
  expect(await store.db.chatPages.count()).toBe(0)
  expect(await store.listPendingOps(1)).toEqual([op])
  await store.migrateChatStorage(id, 'paged')
  expect(await store.db.chatPages.count()).toBe(2)
  expect(await store.listPendingOps(1)).toEqual([op])
  await store.deleteOps([op.opId])
  expect(await store.db.chatPages.count()).toBe(0)
})

it('opens the visible tail without reading a missing early page or changing the full snapshot', async () => {
  const id = await repository.createNote({
    document: chat(350),
    properties: { kind: 'chat', status: 'none', markers: [], tags: [] },
  })
  const all = await store.getNote(id)
  expect(await store.getWorkspaceNote(id, 350)).toEqual({ note: all, total: 0, otherParticipant: null })
  const first = (await store.db.chatPages.toArray()).find((page) => page.data.includes('"img_0"'))!
  await store.db.chatPages.delete(first.id)
  const tail = await store.getWorkspaceNote(id, 50)
  expect(tail?.total).toBe(350)
  if (!tail?.note.document) throw new Error('Missing visible chat')
  expect(parseChatMessages(tail.note.document).map((message) => message.id))
    .toEqual(Array.from({ length: 50 }, (_, i) => 'm' + (300 + i)))
  await expect(store.getNote(id)).rejects.toThrow(/chat page/i)
  await store.db.chatPages.add(first)
  expect(await store.getNote(id)).toEqual(all)
})

it('keeps plain and absent notes on the direct IndexedDB read path', async () => {
  const id = await repository.createNote({ title: 'Ordinary' })
  const tx = vi.spyOn(store.db, 'transaction')
  try {
    expect((await store.getNote(id))?.title).toBe('Ordinary')
    expect(tx).not.toHaveBeenCalled()
    await store.hardDeleteNote(id)
    tx.mockClear()
    expect(await store.getNote(id)).toBeNull()
    expect(tx).not.toHaveBeenCalled()
  } finally { tx.mockRestore() }
})
