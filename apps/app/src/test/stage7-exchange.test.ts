// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createBackup, restoreBackup } from '@/backup'
import { parseChatMessages } from '@/chat'
import { importTelegramChat } from '@/chat-import'
import { DefaultNoteRepository } from '@/repository'
import { collectImageIdsFromDocument, type TelegramExportFolder } from '@/shared/contracts'
import { engines, identity, openLibrary } from './stage4-harness'

const synthetic: TelegramExportFolder = {
  attachmentCount: 0, availableAttachmentCount: 0, filesByPath: new Map(),
  participants: [{ name: 'Self', messageCount: 250 }], missingAttachmentPaths: [],
  rootName: 'fixture', sourceFiles: [], suggestedSelfParticipant: null, title: 'Test', warnings: [],
  messages: Array.from({ length: 250 }, (_, i) => ({
    externalId: String(i), senderName: 'Self', createdAt: '2026-01-01T00:00:00.000Z',
    replyToExternalId: i === 201 ? '1' : null, forwardedFrom: null, attachmentPaths: [],
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Реплика ' + i }] },
      ...(i === 1 ? [{ type: 'imageBlock', attrs: { imageId: 'fixture_image' } }] : [])],
  })),
}

it.each(engines)('%s keeps prior pages through import, workspace expansion, move, sync, backup and lock', async engine => {
  const source = await openLibrary(engine)
  const target = await openLibrary(engine === 'SQLite' ? 'Dexie' : 'SQLite')
  const replica = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: source.store })
  const peer = new DefaultNoteRepository({ ...identity, localStore: target.store })
  const recovered = new DefaultNoteRepository({ ...identity, localStore: replica.store })
  try {
    const folder = await repo.createFolder({ name: 'Inbox' })
    const { noteId } = await importTelegramChat({ noteRepository: repo, imageRepository: null }, {
      exportFolder: synthetic, parentFolderId: folder, selfParticipant: 'Self',
    })
    const view = repo.liveWorkspaceNote(noteId)
    try {
      await vi.waitFor(() => expect(view.getSnapshot()?.chatWindow?.total).toBe(250))
      const windowSize = () => parseChatMessages(view.getSnapshot()!.document!).length
      expect(windowSize()).toBe(100)
      await view.getSnapshot()!.chatWindow!.loadMore(200)
      expect(windowSize()).toBe(200)
      await repo.deleteFolder(folder)
      expect(windowSize()).toBe(200)
      expect(view.getSnapshot()?.parentFolderId).toBeNull()
      await view.getSnapshot()!.chatWindow!.loadMore(Infinity)
      expect(windowSize()).toBe(250)
      expect(view.getSnapshot()?.chatWindow).toBeUndefined()
      const doc = (await repo.getNote(noteId))!.document!
      expect(collectImageIdsFromDocument(doc)).toContain('fixture_image')
      const bundle = await createBackup({ noteRepository: repo })
      expect(JSON.stringify(bundle)).not.toContain('"chatPages":')
      await restoreBackup({ noteRepository: recovered }, JSON.parse(JSON.stringify(bundle)))
      expect((await recovered.getNote(noteId))?.document).toEqual(doc)
      const last = (await repo.getPendingOps(50)).at(-1)!
      expect(await peer.applyRemoteChange({
        noteId, payload: last.payload, serverRevision: 3, changedByDeviceId: last.deviceId,
      })).toBe(true)
      expect((await peer.getNote(noteId))?.document).toEqual(doc)
      const credentials = { masterPassword: 'synthetic passphrase only' }
      await repo.lockNote(noteId, credentials)
      expect(view.getSnapshot()?.isLocked).toBe(true)
      const [locked] = await repo.getPendingOps(50)
      expect(await peer.applyRemoteChange({
        noteId, payload: locked.payload, serverRevision: 4, changedByDeviceId: locked.deviceId,
      })).toBe(true)
      expect(await target.store.readChatPage(noteId, 0)).toBeNull()
      expect(JSON.stringify(await peer.readBackupData())).not.toContain('fixture_image')
      await repo.unlockNoteForSession(noteId, credentials)
      expect(view.getSnapshot()?.document).toEqual(doc)
    } finally { view.dispose() }
  } finally { await Promise.all([source.close(), target.close(), replica.close()]) }
})

it.each(engines)('%s never serializes the whole inline chat again for a matching outbox snapshot', async engine => {
  const { store, close } = await openLibrary(engine)
  const repo = new DefaultNoteRepository({ ...identity, localStore: store })
  try {
    const { noteId } = await importTelegramChat({ noteRepository: repo, imageRepository: null }, {
      exportFolder: synthetic, parentFolderId: null, selfParticipant: 'Self',
    })
    const original = await repo.getNote(noteId)
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      await repo.updateNote(noteId, { title: 'Changed' })
      const serialized = stringify.mock.calls.map(([value]) => value)
      expect(serialized.filter(value => value?.note?.document?.content?.type === 'doc')).toHaveLength(0)
      expect(serialized.filter(value => value?.editor === 'tiptap' && value?.content?.type === 'doc').length)
        .toBeLessThanOrEqual(1)
    } finally { stringify.mockRestore() }
    const snapshot = (await store.listNoteOps(noteId))[0].payload
    expect(snapshot).toMatchObject({ note: { title: 'Changed', document: original?.document } })
    expect((await repo.getNote(noteId))?.document).toEqual(original?.document)
  } finally { await close() }
})
