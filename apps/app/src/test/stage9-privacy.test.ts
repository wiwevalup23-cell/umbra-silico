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
  // Match createRepositories: initialize the legacy staging journal before
  // the first user operation (an existing encrypted row is a recovery candidate).
  await imageRepository.recoverPendingImageOperations()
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
  async function makeRemoteLock() {
    const other = await openLibrary('Dexie')
    const peer = new DefaultNoteRepository({ ...identity, deviceId: 'peer', localStore: other.store })
    try {
      await peer.applyRemoteChange({ noteId, serverRevision: 1,
        changedByDeviceId: create.deviceId, payload: create.payload })
      await peer.lockNote(noteId, { masterPassword: 'remote test passphrase' })
      return (await peer.getPendingOps(1))[0]
    } finally { await other.close() }
  }
  // Local write failures and crash recovery do not need a second vault.
  let remote: ReturnType<typeof makeRemoteLock> | undefined
  const pull = async () => {
    const lock = await (remote ??= makeRemoteLock())
    return applyRemoteChange({ noteRepository: repo, clock: () => now,
      change: { noteId, serverRevision: 2, payload: lock.payload, changedByDeviceId: lock.deviceId } })
  }
  const backup = () => createBackup({ noteRepository: repo, imageRepository })
  return { store, images, imageRepository, repo, id, noteId, pull, backup, close, keyring, create }
}

for (const engine of engines) {
  it(engine + ' N2a clears a deferred lock after purge and permits new images on a reopened note', async () => {
    const f = await setup(engine, false)
    const marker = 'images:await-lock:' + f.noteId
    try {
      const original = (await f.images.getImageMeta(f.id))!
      await expect(f.pull()).rejects.toThrow(/unlock/i)
      expect(await f.store.getSyncState(marker)).toBe('1')
      await f.imageRepository.purgeNoteImages(f.noteId)
      expect(await f.pull()).toBe('applied')
      expect(await f.store.getSyncState(marker)).toBe('0')
      // An unlocked session still has a locked owner on disk. A newer open
      // revision from the owner makes a new plaintext import legitimate.
      await f.repo.applyRemoteChange({ noteId: f.noteId, serverRevision: 3,
        changedByDeviceId: f.create.deviceId, payload: f.create.payload })
      expect((await f.store.getNote(f.noteId))?.isLocked).toBe(false)
      const next = imageIdSchema.parse('img2')
      const bytes = new TextEncoder().encode('new')
      await f.imageRepository.restoreBackupImages([{
        meta: { ...original, id: next }, tiers: { original: bytes, thumb: bytes },
      }])
      expect(await (await f.imageRepository.getImageBlob(next, 'original'))!.text()).toBe('new')
      expect((await f.backup()).images.map(image => image.meta.id)).toEqual([next])
    } finally { await f.close() }
  })

  it(engine + ' N2b leaves the original readable after failed publication, rollback and restart', async () => {
    const f = await setup(engine, false)
    try {
      const promote = vi.spyOn(f.images, 'promoteStagedImageBlob')
      const write = vi.spyOn(f.store, 'putNoteWithOpReplacingNoteOps')
        .mockRejectedValueOnce(new Error('cannot publish lock'))
      await f.imageRepository.prepareNoteImagesLock(f.noteId, credentials)
      await expect(f.repo.lockNote(f.noteId, credentials, { callerPreparedImages: true })).rejects.toThrow('cannot publish lock')
      await f.imageRepository.rollbackPreparedNoteImagesLock(f.noteId)
      f.keyring.clear()
      await f.imageRepository.recoverPendingImageOperations()
      expect(write).toHaveBeenCalledTimes(1)
      expect((await f.store.getNote(f.noteId))?.isLocked).toBe(false)
      expect(await f.images.getImageMeta(f.id)).toMatchObject({ isEncrypted: false, encryption: null })
      expect(promote).not.toHaveBeenCalled()
      for (const tier of ['original', 'thumb'] as const) {
        expect(await f.images.getImageBlob(f.id, `${tier}.staged`)).toBeNull()
        expect(await (await f.imageRepository.getImageBlob(f.id, tier))!.text()).toBe('secret-' + tier)
      }
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(false)
    } finally { await f.close() }
  })

  it(engine + ' N2b publishes the lock before promoting each tier exactly once', async () => {
    const f = await setup(engine, false)
    try {
      const write = vi.spyOn(f.store, 'putNoteWithOpReplacingNoteOps')
      const promote = vi.spyOn(f.images, 'promoteStagedImageBlob')
      await f.imageRepository.prepareNoteImagesLock(f.noteId, credentials)
      await f.repo.lockNote(f.noteId, credentials, { callerPreparedImages: true })
      await f.imageRepository.commitPreparedNoteImagesLock(f.noteId)
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(promote.mock.invocationCallOrder[0])
      expect(promote).toHaveBeenCalledTimes(2)
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
    } finally { await f.close() }
  })
  it(engine + ' N2b recovers staged tiers after publication even if a late rollback is requested', async () => {
    const f = await setup(engine, false)
    try {
      await f.imageRepository.prepareNoteImagesLock(f.noteId, credentials)
      await f.repo.lockNote(f.noteId, credentials, { callerPreparedImages: true })
      expect((await f.store.getNote(f.noteId))?.isLocked).toBe(true)
      expect((await f.images.getImageMeta(f.id))?.isEncrypted).toBe(false)
      await f.imageRepository.rollbackPreparedNoteImagesLock(f.noteId)
      await expect(f.backup()).rejects.toThrow(/lock/i)
      f.keyring.clear()
      await f.imageRepository.recoverPendingImageOperations()
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
      await f.repo.unlockNoteForSession(f.noteId, credentials)
      expect(await (await f.imageRepository.getImageBlob(f.id, 'thumb'))!.text()).toBe('secret-thumb')
    } finally { await f.close() }
  })

  it(engine + ' N2b also stages and promotes a direct repository lock without the modal', async () => {
    const f = await setup(engine, false)
    try {
      const promote = vi.spyOn(f.images, 'promoteStagedImageBlob')
      await f.repo.lockNote(f.noteId, credentials)
      expect(promote).toHaveBeenCalledTimes(2)
      expect((await f.backup()).images[0].meta.isEncrypted).toBe(true)
    } finally { await f.close() }
  })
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
