// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createBackup, restoreBackup } from '@/backup'
import { createCryptoService, createKeyring } from '@/crypto'
import { DefaultNoteRepository } from '@/repository'
import { DefaultImageRepository } from '@/repository/image-repository'
import { imageIdSchema } from '@/shared/contracts'
import { applyRemoteChange } from '@/sync/remote-pull'
import { engines, identity, openLibrary } from './stage4-harness'

const credentials = { masterPassword: 'local test passphrase' }
const now = '2026-12-28T00:00:00.000Z'
async function setup(engine: typeof engines[number], unlocked = true) {
  const { store, images, close } = await openLibrary(engine)
  const cryptoService = createCryptoService()
  const keyring = createKeyring(cryptoService)
  const deps = { ...identity, cryptoService, keyring }
  const imageRepository = new DefaultImageRepository({ ...deps, localImagesStore: images,
    localNotesStore: store, imageProcessor: { process: vi.fn() } })
  const repo = new DefaultNoteRepository({ ...deps, localStore: store, imageRepository })
  if (unlocked) await repo.lockNote(await repo.createNote({ title: 'local key' }), credentials)
  const id = imageIdSchema.parse('img1')
  const noteId = await repo.createNote({ title: 'test', document: {
    editor: 'tiptap', schemaVersion: 1, content: { type: 'doc', content: [
      { type: 'imageBlock', attrs: { imageId: id } },
    ] },
  } })
  const info = { width: 20, height: 20, byteSize: 7, mimeType: 'image/png' }
  await images.putImageMeta({ ...identity, id, noteId, sourceFileName: null, ...info,
    createdAt: now, deletedAt: null, localRevision: 1, syncStatus: 'dirty',
    renditions: { original: info, thumb: info }, isEncrypted: false, encryption: null })
  for (const tier of ['original', 'thumb'] as const) {
    await images.putImageBlob(id, tier, new Blob(['secret-' + tier]))
  }
  const [create] = await store.listNoteOps(noteId)
  await repo.markOpSynced(create.opId, 1, noteId)
  const other = await openLibrary('Dexie')
  const peer = new DefaultNoteRepository({ ...identity, deviceId: 'peer', localStore: other.store })
  const lock = await (async () => {
    try {
      await peer.applyRemoteChange({ noteId, serverRevision: 1,
        changedByDeviceId: create.deviceId, payload: create.payload })
      await peer.lockNote(noteId, { masterPassword: 'remote test passphrase' })
      return (await peer.getPendingOps(1))[0]
    } finally { await other.close() }
  })()
  const pull = () => applyRemoteChange({ noteRepository: repo, clock: () => now,
    change: { noteId, serverRevision: 2, payload: lock.payload, changedByDeviceId: lock.deviceId } })
  const backup = () => createBackup({ noteRepository: repo, imageRepository })
  return { store, images, imageRepository, repo, id, noteId, pull, backup, close, keyring }
}

for (const engine of engines) {
  it.each([false, true])(engine + ' protects both image tiers across remote lock, conflict=%s', async dirty => {
    const f = await setup(engine)
    try {
      if (dirty) await f.repo.updateNote(f.noteId, { title: 'draft' })
      expect(await f.pull()).toBe(dirty ? 'conflict' : 'applied')
      expect(await f.pull()).toBe('skipped')
      expect((await f.store.getNote(f.noteId))?.isLocked).toBe(true)
      await f.imageRepository.recoverPendingImageOperations()
      const [image] = (await f.backup()).images
      expect(image.meta.isEncrypted).toBe(true)
      for (const tier of ['original','thumb'] as const) {
        expect(atob(image.tiers[tier])).not.toBe('secret-' + tier)
        expect(await (await f.images.getImageBlob(f.id, tier))!.text()).not.toBe('secret-' + tier)
        expect(await (await f.imageRepository.getImageBlob(f.id, tier))!.text()).toBe('secret-' + tier)
      }
    } finally { await f.close() }
  })
  it(engine + ' defers the remote lock without a key and retries without losing attachments', async () => {
    const f = await setup(engine, false)
    try {
      await expect(f.pull()).rejects.toThrow(/unlock/i)
      expect((await f.store.getNote(f.noteId))?.isLocked).toBe(false)
      expect(await f.repo.getLastServerRevision()).toBe(0)
      await expect(f.backup()).rejects.toThrow(/lock/i)
      await f.repo.lockNote(await f.repo.createNote({ title: 'vault' }), credentials)
      expect(await f.pull()).toBe('applied')
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
    } finally { await f.close() }
  })
  it(engine + ' rejects unsafe legacy export and read until an unlock sweep', async () => {
    const f = await setup(engine)
    try {
      await f.pull()
      const meta = (await f.images.getImageMeta(f.id))!
      await f.images.putImageMeta({ ...meta, isEncrypted: false, encryption: null })
      for (const tier of ['original','thumb'] as const) {
        await f.images.putImageBlob(f.id, tier, new Blob(['legacy']))
      }
      expect(await f.images.listImageRecoveryEntries()).toHaveLength(1)
      await expect(f.backup()).rejects.toThrow(/lock/i)
      expect(await f.imageRepository.getImageBlob(f.id, 'thumb')).toBeNull()
      await f.imageRepository.recoverPendingImageOperations()
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
    } finally { await f.close() }
  })
  it(engine + ' recovers an incomplete legacy repair without promoting or losing the original', async () => {
    const f = await setup(engine)
    try {
      await f.pull()
      const meta = (await f.images.getImageMeta(f.id))!
      await f.images.putImageMeta({ ...meta, isEncrypted: false, encryption: {} })
      await f.images.putImageBlob(f.id, 'original', new Blob(['legacy']))
      await f.images.putImageBlob(f.id, 'original.staged', new Blob(['incomplete']))
      f.keyring.clear()
      await f.imageRepository.recoverPendingImageOperations()
      expect(await (await f.images.getImageBlob(f.id, 'original'))!.text()).toBe('legacy')
      expect(await f.images.getImageBlob(f.id, 'original.staged')).toBeNull()
      await expect(f.backup()).rejects.toThrow(/lock/i)
      await f.repo.lockNote(await f.repo.createNote({ title: 'unlock' }), credentials)
      await f.imageRepository.unlockSweep(f.noteId)
      expect(await (await f.imageRepository.getImageBlob(f.id, 'original'))!.text()).toBe('legacy')
    } finally { await f.close() }
  })
  it(engine + ' serializes an export behind a pending lock and rejects an unsafe legacy restore', async () => {
    const f = await setup(engine)
    const target = await openLibrary(engine)
    try {
      const old = await f.backup()
      let release!: () => void
      const pause = new Promise<void>(resolve => { release = resolve })
      let start!: () => void
      const started = new Promise<void>(resolve => { start = resolve })
      const promote = f.images.promoteStagedImageBlob.bind(f.images)
      vi.spyOn(f.images, 'promoteStagedImageBlob').mockImplementationOnce(async (...args) => {
        start()
        await pause
        return promote(...args)
      })
      const lock = f.pull()
      await started
      const exportRequest = f.backup()
      release()
      await lock
      const encrypted = await exportRequest
      expect(encrypted.images[0].meta.isEncrypted).toBe(true)
      expect(encrypted.notes.find(note => note.id === f.noteId)?.isLocked).toBe(true)
      const dest = new DefaultNoteRepository({ ...identity, localStore: target.store })
      await expect(restoreBackup({ noteRepository: dest }, { ...encrypted, images: old.images }))
        .rejects.toThrow(/unprotected/i)
      expect(await target.store.listAllNotes()).toHaveLength(0)
    } finally { await f.close(); await target.close() }
  })
  it(engine + ' blocks backup during interrupted promotion and finishes safely on restart', async () => {
    const f = await setup(engine)
    try {
      vi.spyOn(f.images, 'promoteStagedImageBlob').mockRejectedValueOnce(new Error('disk busy'))
      await expect(f.pull()).rejects.toThrow('disk busy')
      await expect(f.backup()).rejects.toThrow(/lock/i)
      await f.imageRepository.recoverPendingImageOperations()
      await f.pull()
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
      expect(await (await f.imageRepository.getImageBlob(f.id, 'thumb'))!.text()).toBe('secret-thumb')
    } finally { await f.close() }
  })
}
