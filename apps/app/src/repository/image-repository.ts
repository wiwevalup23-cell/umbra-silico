import {
  createCryptoService,
  createKeyring,
  type CryptoService,
  type Keyring,
} from '@/crypto'
import type { ImageProcessor } from '@/images'
import type { LocalImagesStore, LocalNotesStore } from '@/local-store/contracts'
import type {
  BackupImagePayload,
  ImageRepository,
  ImportedImage,
  ImportImageInput,
  PrepareNoteImagesLockResult,
} from '@/repository/contracts/image-repository'
import { LiveQueryRegistry, StoreBackedLiveQuery } from '@/repository/live-query'
import {
  deviceIdSchema,
  imageIdSchema,
  imageTierValues,
  localImageMetaSchema,
  lockCredentialsSchema,
  noteIdSchema,
  toNoteImageListItem,
  userIdSchema,
  type DeviceId,
  type ImageId,
  type ImageTier,
  type LocalImageMeta,
  type LockCredentials,
  type NoteEncryptionMetadata,
  type NoteId,
  type NoteImageListItem,
  type UserId,
} from '@/shared/contracts'

export type ImageRepositoryClock = () => string
export type ImageRepositoryIdFactory = (prefix: 'image') => string

export type DefaultImageRepositoryDependencies = {
  localImagesStore: LocalImagesStore
  imageProcessor: ImageProcessor
  localNotesStore: Pick<
    LocalNotesStore,
    'getCryptoProfile' | 'setCryptoProfile' | 'getNote'
  > & Partial<Pick<LocalNotesStore, 'getSyncState' | 'setSyncState'>>
  cryptoService?: CryptoService
  keyring?: Keyring
  userId: UserId | string
  deviceId: DeviceId | string
  clock?: ImageRepositoryClock
  idFactory?: ImageRepositoryIdFactory
  gracePeriodMs?: number
  // Reserved for the future sync module: the local-only build never enqueues
  // image sync operations.
  enqueueSyncOps?: boolean
}

const defaultClock: ImageRepositoryClock = () => new Date().toISOString()
const defaultIdFactory: ImageRepositoryIdFactory = (prefix) =>
  `${prefix}_${globalThis.crypto.randomUUID()}`
const defaultGracePeriodMs = 7 * 24 * 60 * 60 * 1000

const tierFallbackOrder: Record<ImageTier, ImageTier[]> = {
  original: ['original'],
  display: ['display', 'original'],
  thumb: ['thumb', 'display', 'original'],
}

export class DefaultImageRepository implements ImageRepository {
  private readonly store: LocalImagesStore
  private readonly processor: ImageProcessor
  private readonly notesStore: DefaultImageRepositoryDependencies['localNotesStore']
  private readonly cryptoService: CryptoService
  private readonly keyring: Keyring
  private readonly userId: UserId
  private readonly deviceId: DeviceId
  private readonly clock: ImageRepositoryClock
  private readonly idFactory: ImageRepositoryIdFactory
  private readonly gracePeriodMs: number
  private readonly liveQueries = new LiveQueryRegistry()

  constructor(dependencies: DefaultImageRepositoryDependencies) {
    this.store = dependencies.localImagesStore
    this.processor = dependencies.imageProcessor
    this.notesStore = dependencies.localNotesStore
    this.cryptoService = dependencies.cryptoService ?? createCryptoService()
    this.keyring = dependencies.keyring ?? createKeyring(this.cryptoService)
    this.userId = userIdSchema.parse(dependencies.userId)
    this.deviceId = deviceIdSchema.parse(dependencies.deviceId)
    this.clock = dependencies.clock ?? defaultClock
    this.idFactory = dependencies.idFactory ?? defaultIdFactory
    this.gracePeriodMs = dependencies.gracePeriodMs ?? defaultGracePeriodMs
  }

  liveNoteImages(noteId: NoteId) {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const liveQuery = new StoreBackedLiveQuery<NoteImageListItem[]>({
      initialSnapshot: [],
      loadSnapshot: async () =>
        (await this.store.listNoteImages(parsedNoteId)).map(toNoteImageListItem),
      onDispose: (disposed) => this.liveQueries.unregister(disposed),
        onRetain: (retained) => this.liveQueries.register(retained),
      tags: [`note:${parsedNoteId}`],
    })

    this.liveQueries.register(liveQuery)
    return liveQuery
  }

  // Both adapters can span more than one transaction (and files on desktop).
  // Serialize imports, restoration and backup with the final lock transition.
  private imageTail: Promise<void> = Promise.resolve()

  withImageSnapshot<T>(read: () => Promise<T>): Promise<T> {
    // Also serialize independent tabs sharing the same IndexedDB origin.
    const result = this.imageTail.then(() => {
      const locks = globalThis.navigator?.locks
      return locks ? locks.request('umbra:images:' + this.userId, read) : read()
    })
    this.imageTail = result.then(() => undefined, () => undefined)
    return result
  }

  // An empty note can still have a deferred remote lock after its last image
  // was purged. Clear that marker in the same exclusive section as publication.
  private async publishLock(noteId: NoteId, write: () => Promise<void>) {
    const marker = 'images:await-lock:' + noteId
    const waiting = await this.notesStore.getSyncState?.(marker) === '1'
    if (waiting) await this.notesStore.setSyncState?.(marker, '0')
    try {
      await write()
    } catch (error) {
      if (waiting) await this.notesStore.setSyncState?.(marker, '1')
      throw error
    }
  }

  // The modal has normally staged every tier already. Check again under the
  // import/backup lock, including any images added since preparation. Direct
  // callers also pass through here. Keep active bytes intact until publication.
  withPreparedLocalImages(noteId: NoteId, masterKey: CryptoKey, write: () => Promise<void>) {
    return this.withImageSnapshot(async () => {
      await this.preparePlaintextImages(noteId, masterKey)
      await this.assertPreparedImagesComplete(await this.store.listAllImagesForNote(noteId))
      await this.publishLock(noteId, write)
    })
  }

  async withProtectedImages(noteId: NoteId, write: () => Promise<void>): Promise<void> {
    await this.withImageSnapshot(async () => {
      const all = await this.store.listAllImagesForNote(noteId)
      if (!all.length) return this.publishLock(noteId, write)

      // A peer can supply a locked note, never the local vault key. Stop the
      // pull before advancing its cursor. A persistent flag also guards export
      // across a restart while the original note is still explicitly open.
      const marker = 'images:await-lock:' + noteId
      const plain = all.some(meta => !meta.isEncrypted)
      if (plain && this.keyring.getState(this.userId) !== 'unlocked') {
        await this.notesStore.setSyncState?.(marker, '1')
        throw new Error('Unlock the local vault or lock the note locally, then retry sync.')
      }

      // Promote before publication. A failed note write can leave protected
      // tiers on an open note, but never the reverse. Retry is idempotent.
      if (plain) {
        const key = await this.requireCachedMasterKey()
        try {
          await this.preparePlaintextImages(noteId, key)
          await this.assertPreparedImagesComplete(await this.store.listAllImagesForNote(noteId))
        } catch (error) {
          await this.rollbackExclusive(noteId)
          throw error
        }
      }
      await this.commitExclusive(noteId)
      if ((await this.store.listAllImagesForNote(noteId)).some(meta => !meta.isEncrypted)) {
        throw new Error('Image lock incomplete. Please retry.')
      }
      await this.publishLock(noteId, write)
    })
    await this.invalidateNote(noteId).catch(() => undefined)
  }

  importImage(input: ImportImageInput): Promise<ImportedImage> {
    return this.withImageSnapshot(() => this.importExclusive(input))
  }

  private async importExclusive(input: ImportImageInput): Promise<ImportedImage> {
    const noteId = noteIdSchema.parse(input.noteId)
    const note = await this.notesStore.getNote(noteId)

    if (!note || note.userId !== this.userId) {
      throw new Error(`Note ${noteId} does not exist.`)
    }

    const processed = await this.processor.process(input.file)
    const imageId = imageIdSchema.parse(this.idFactory('image'))
    const now = this.clock()
    const processedTiers: Array<{
      blob: Blob
      tier: ImageTier
    }> = [
      { blob: processed.original.blob, tier: 'original' },
      ...(processed.display
        ? [{ blob: processed.display.blob, tier: 'display' as const }]
        : []),
      { blob: processed.thumb.blob, tier: 'thumb' },
    ]
    const encryption: Partial<Record<ImageTier, NoteEncryptionMetadata>> = {}
    const blobs = new Map<ImageTier, Blob>()

    if (note.isLocked) {
      const masterKey = await this.requireCachedMasterKey()

      for (const { blob, tier } of processedTiers) {
        const encrypted = await this.cryptoService.encryptBinaryPayload(
          new Uint8Array(await blob.arrayBuffer()),
          masterKey,
        )
        encryption[tier] = encrypted.encryption
        blobs.set(
          tier,
          new Blob([encrypted.ciphertext as BlobPart], {
            type: 'application/octet-stream',
          }),
        )
      }
    } else {
      for (const { blob, tier } of processedTiers) {
        blobs.set(tier, blob)
      }
    }

    const meta = localImageMetaSchema.parse({
      id: imageId,
      noteId,
      userId: this.userId,
      sourceFileName: input.fileName ?? null,
      mimeType: processed.original.info.mimeType,
      byteSize: processed.original.info.byteSize,
      width: processed.width,
      height: processed.height,
      renditions: {
        original: processed.original.info,
        ...(processed.display ? { display: processed.display.info } : {}),
        thumb: processed.thumb.info,
      },
      isEncrypted: note.isLocked,
      encryption: note.isLocked ? encryption : null,
      createdAt: now,
      deletedAt: null,
      localRevision: 0,
      syncStatus: 'dirty',
      deviceId: this.deviceId,
    })

    // The initial tombstone is a durable import marker. A crash can leave
    // partial blobs, but never an undiscoverable blob: the normal expiration
    // sweep eventually hard-deletes this row and every tier.
    await this.store.putImageMeta({ ...meta, deletedAt: now })

    try {
      for (const [tier, blob] of blobs) {
        await this.store.putImageBlob(imageId, tier, blob)
      }

      await this.store.putImageMeta(meta)
    } catch (error) {
      // Best effort now; if cleanup itself fails, the durable tombstone above
      // remains available to the startup expiration sweep.
      try {
        await this.store.hardDeleteImage(imageId)
      } catch {
        // The tombstone is deliberately retained for retry.
      }
      throw error
    }

    await this.invalidateNote(noteId)

    return {
      imageId,
      width: processed.width,
      height: processed.height,
    }
  }

  async getImageBlob(imageId: ImageId, tier: ImageTier): Promise<Blob | null> {
    const meta = await this.store.getImageMeta(imageId)

    if (!meta) {
      return null
    }

    for (const candidate of tierFallbackOrder[tier]) {
      if (candidate !== 'original' && !meta.renditions[candidate]) {
        continue
      }

      const blob = await this.store.getImageBlob(imageId, candidate)

      if (!blob) {
        continue
      }

      if (!meta.isEncrypted) {
        // Older clients could close an owner without preparing attachments.
        if (meta.encryption !== null || (await this.blockedOwners([meta.noteId])).size) return null
        return blob
      }

      const encryption = meta.encryption?.[candidate]

      if (!encryption) {
        continue
      }

      const plaintext = await this.decryptBlob(blob, encryption)
      const mimeType = meta.renditions[candidate]?.mimeType ?? meta.mimeType

      return new Blob([plaintext as BlobPart], { type: mimeType })
    }

    return null
  }

  async reconcileNoteImages(noteId: NoteId, referencedImageIds: ImageId[]): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const referenced = new Set<string>(referencedImageIds)
    const all = await this.store.listAllImagesForNote(parsedNoteId)
    const now = this.clock()
    let changed = false

    for (const meta of all) {
      if (!referenced.has(meta.id) && meta.deletedAt === null) {
        await this.store.markImageDeleted(meta.id, now)
        changed = true
      } else if (referenced.has(meta.id) && meta.deletedAt !== null) {
        await this.store.restoreImage(meta.id)
        changed = true
      }
    }

    if (changed) {
      await this.invalidateNote(noteId)
    }
  }

  lockNoteImages(noteId: NoteId): Promise<void> {
    return this.withImageSnapshot(() => this.lockExclusive(noteId))
  }

  private async lockExclusive(noteId: NoteId): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    await this.commitExclusive(parsedNoteId)
    const masterKey = await this.requireCachedMasterKey()
    await this.preparePlaintextImages(parsedNoteId, masterKey)
    await this.commitExclusive(parsedNoteId)

    await this.invalidateNote(parsedNoteId)
  }

  prepareNoteImagesLock(noteId: NoteId, credentials: LockCredentials): Promise<PrepareNoteImagesLockResult> {
    return this.withImageSnapshot(() => this.prepareExclusive(noteId, credentials))
  }

  private async prepareExclusive(
    noteId: NoteId,
    credentials: LockCredentials,
  ): Promise<PrepareNoteImagesLockResult> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const note = await this.notesStore.getNote(parsedNoteId)

    if (!note || note.userId !== this.userId) {
      throw new Error(`Note ${parsedNoteId} does not exist.`)
    }

    const profile = await this.notesStore.getCryptoProfile(this.userId)
    const resolved = await this.keyring.resolveMasterKeyForLock({
      credentials: lockCredentialsSchema.parse(credentials),
      now: this.clock(),
      profile,
      userId: this.userId,
    })

    if (resolved.createdProfile) {
      await this.notesStore.setCryptoProfile(resolved.profile)
    }

    if (note.isLocked) {
      await this.commitExclusive(parsedNoteId)
    } else {
      await this.rollbackExclusive(parsedNoteId)
    }

    try {
      await this.preparePlaintextImages(parsedNoteId, resolved.masterKey)
      await this.assertPreparedImagesComplete(await this.store.listAllImagesForNote(parsedNoteId))
    } catch (error) {
      await this.rollbackExclusive(parsedNoteId)
      throw error
    }

    return { recoveryKey: resolved.recoveryKey }
  }

  commitPreparedNoteImagesLock(noteId: NoteId): Promise<void> {
    return this.withImageSnapshot(() => this.commitExclusive(noteId))
  }

  private async commitExclusive(noteId: NoteId): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const all = await this.store.listAllImagesForNote(parsedNoteId)
    await this.commitPreparedImages(all)
    await this.store.finishImageStaging?.(all.map((meta) => meta.id))
  }

  private async commitPreparedImages(all: LocalImageMeta[]) {
    await this.assertPreparedImagesComplete(all)
    for (const meta of all) {
      if (meta.isEncrypted) {
        await this.promoteStagedBlobs(meta)
        continue
      }

      if (meta.encryption === null) {
        continue
      }

      const lockedMeta = localImageMetaSchema.parse({
        ...meta,
        isEncrypted: true,
        localRevision: meta.localRevision + 1,
        syncStatus: 'dirty',
      })

      await this.store.putImageMeta(lockedMeta)
      await this.promoteStagedBlobs(lockedMeta)
    }
  }

  rollbackPreparedNoteImagesLock(noteId: NoteId): Promise<void> {
    return this.withImageSnapshot(async () => {
      // A notification may fail after the note transaction committed. The
      // staged bytes now belong to crash recovery, never discard them.
      if ((await this.notesStore.getNote(noteId))?.isLocked) return
      await this.rollbackExclusive(noteId)
    })
  }

  private async rollbackExclusive(noteId: NoteId): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const plain = (await this.store.listAllImagesForNote(parsedNoteId)).filter((meta) => !meta.isEncrypted)
    await this.rollbackPreparedImages(plain)
    await this.store.finishImageStaging?.(plain.map((meta) => meta.id))
  }

  private async rollbackPreparedImages(all: LocalImageMeta[]) {
    for (const meta of all) {
      for (const tier of imageTierValues) {
        await this.store.deleteImageBlob(meta.id, `${tier}.staged`)
      }

      if (meta.encryption !== null) {
        await this.store.putImageMeta({
          ...meta,
          encryption: null,
        })
      }
    }
  }

  async unlockSweep(noteId: NoteId): Promise<void> {
    // Self-heal after a failed lock: encrypt any image the lock pass missed.
    await this.lockNoteImages(noteId)
  }

  async purgeNoteImages(noteId: NoteId): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    const all = await this.store.listAllImagesForNote(parsedNoteId)

    for (const meta of all) {
      await this.store.hardDeleteImage(meta.id)
    }

    if (all.length > 0) {
      await this.invalidateNote(parsedNoteId)
    }
  }

  /**
   * Reads every stored image, tier by tier, exactly as persisted. Encrypted
   * tiers stay encrypted: a backup must not become a way to smuggle locked
   * attachments out in the clear.
   */
  async readBackupImages(): Promise<BackupImagePayload[]> {
    // In a partially promoted row isEncrypted may already be true while
    // some active files still contain plaintext. Never export such a mixture.
    const pending = await this.store.listImageRecoveryEntries()
    if (pending.some(entry => entry.ownerLocked !== null)) {
      throw new Error('Finish the pending image lock before creating a backup.')
    }
    const all = await this.store.listAllImages()
    const blocked = new Set(pending.map(entry => entry.meta.id))
    const owners = new Set(all.filter(meta => !meta.isEncrypted && !blocked.has(meta.id))
      .map(meta => meta.noteId))
    if ((await this.blockedOwners([...owners])).size) {
      throw new Error('Unlock the local vault and retry sync before creating a backup.')
    }
    const payloads: BackupImagePayload[] = []

    for (const meta of all) {
      if (blocked.has(meta.id)) continue
      const tiers: Record<string, Uint8Array> = {}

      for (const tier of imageTierValues) {
        const blob = await this.store.getImageBlob(meta.id, tier)

        if (blob) {
          tiers[tier] = new Uint8Array(await blob.arrayBuffer())
        }
      }

      if (Object.keys(tiers).length > 0) {
        payloads.push({ meta, tiers })
      }
    }

    return payloads
  }

  restoreBackupImages(images: readonly BackupImagePayload[]): Promise<number> {
    return this.withImageSnapshot(() => this.restoreExclusive(images))
  }

  private async blockedOwners(ids: NoteId[]): Promise<Set<NoteId>> {
    if (!ids.length) return new Set()
    if (this.store.blockedPlaintextOwners) return this.store.blockedPlaintextOwners(ids)
    const blocked = new Set<NoteId>()
    for (const id of ids) {
      const owner = await this.notesStore.getNote(id)
      if (!owner || owner.isLocked ||
        await this.notesStore.getSyncState?.('images:await-lock:' + id) === '1') blocked.add(id)
    }
    return blocked
  }

  private async restoreExclusive(images: readonly BackupImagePayload[]): Promise<number> {
    const owners = new Set(images.filter(i => !i.meta.isEncrypted).map(i => i.meta.noteId))
    if ((await this.blockedOwners([...owners])).size) {
      throw new Error('Cannot restore plaintext images without an open owner.')
    }
    let restored = 0

    for (const image of images) {
      if (await this.store.getImageMeta(image.meta.id)) {
        continue
      }

      for (const [tier, bytes] of Object.entries(image.tiers)) {
        await this.store.putImageBlob(
          image.meta.id,
          tier as ImageTier,
          new Blob([bytes as BlobPart], { type: image.meta.mimeType }),
        )
      }

      // Metadata last: an interrupted restore then leaves orphan blobs, which
      // the existing GC sweeps, rather than metadata pointing at missing bytes.
      await this.store.putImageMeta(image.meta)
      restored += 1
    }

    if (restored > 0) {
      await this.refreshLiveQueries()
    }

    return restored
  }

  async purgeExpiredImages(): Promise<number> {
    const cutoff = new Date(Date.parse(this.clock()) - this.gracePeriodMs).toISOString()
    const expired = await this.store.listDeletedImagesBefore(cutoff)

    for (const meta of expired) {
      await this.store.hardDeleteImage(meta.id)
    }

    if (expired.length > 0) {
      await this.refreshLiveQueries()
    }

    return expired.length
  }

  recoverPendingImageOperations(): Promise<void> {
    return this.withImageSnapshot(() => this.recoverExclusive())
  }

  private async recoverExclusive(): Promise<void> {
    const legacy = new Set<NoteId>()
    const pending = new Map<NoteId, LocalImageMeta[]>()
    const rollback: LocalImageMeta[] = []
    const orphans: ImageId[] = []
    const entries = await this.store.listImageRecoveryEntries()
    for (const { meta, ownerLocked } of entries) {
      if (ownerLocked === null) {
        orphans.push(meta.id)
      } else if (ownerLocked && !meta.isEncrypted &&
        this.storedTiers(meta).some(tier => !meta.encryption?.[tier])) {
        // An interrupted legacy sweep left a partial preparation. No active
        // file was promoted yet. Discard only staged bytes and retry on unlock.
        if (meta.encryption !== null) rollback.push(meta)
        legacy.add(meta.noteId)
      } else if (ownerLocked || meta.isEncrypted) {
        // Keep the validation barrier per note. A missing tier must stop
        // promotion before the first sibling's metadata changes.
        const group = pending.get(meta.noteId) ?? []
        group.push(meta)
        pending.set(meta.noteId, group)
      } else {
        rollback.push(meta)
      }
    }
    for (const group of pending.values()) await this.commitPreparedImages(group)
    await this.rollbackPreparedImages(rollback)
    await this.store.finishImageStaging?.(
      entries.filter((entry) => entry.ownerLocked !== null).map((entry) => entry.meta.id),
    )

    if (this.keyring.getState(this.userId) === 'unlocked') {
      for (const id of legacy) await this.lockExclusive(id)
    }
    for (const id of orphans) {
      try {
        await this.store.hardDeleteImage(id)
      } catch {
        // The metadata is deleted last, so the next boot can retry cleanup.
      }
    }
  }

  private async preparePlaintextImages(
    noteId: NoteId,
    masterKey: CryptoKey,
  ): Promise<void> {
    const all = await this.store.listAllImagesForNote(noteId)

    for (const meta of all) {
      if (!meta.isEncrypted && meta.encryption === null) {
        await this.prepareImageEncryption(meta, masterKey)
      }
    }
  }

  private async assertPreparedImagesComplete(all: LocalImageMeta[]): Promise<void> {
    // Preparation runs this before the note lock is published; commit repeats
    // it before flipping image metadata so corruption cannot produce a partial
    // promotion.
    for (const meta of all) {
      if (meta.isEncrypted || meta.encryption === null) {
        continue
      }

      for (const tier of this.storedTiers(meta)) {
        if (!meta.encryption[tier]) {
          throw new Error(`Prepared encryption metadata is missing for ${meta.id}/${tier}.`)
        }

        if (!(await this.store.getImageBlob(meta.id, `${tier}.staged`))) {
          throw new Error(`Prepared ciphertext is missing for ${meta.id}/${tier}.`)
        }
      }
    }
  }

  private async prepareImageEncryption(
    meta: LocalImageMeta,
    masterKey: CryptoKey,
  ): Promise<void> {
    const encryption: Partial<Record<ImageTier, NoteEncryptionMetadata>> = {}

    // Persist the pending marker before writing any staged bytes. Startup can
    // now either roll the preparation back (plain note) or finish it (locked
    // note), including after a process crash.
    await this.store.putImageMeta({ ...meta, encryption })

    for (const tier of this.storedTiers(meta)) {

      const blob = await this.store.getImageBlob(meta.id, tier)

      if (!blob) {
        throw new Error(`Image payload is missing for ${meta.id}/${tier}.`)
      }

      const plaintext = new Uint8Array(await blob.arrayBuffer())
      const encrypted = await this.cryptoService.encryptBinaryPayload(plaintext, masterKey)

      await this.store.putImageBlob(
        meta.id,
        `${tier}.staged`,
        new Blob([encrypted.ciphertext as BlobPart], { type: 'application/octet-stream' }),
      )
      encryption[tier] = encrypted.encryption
      await this.store.putImageMeta({ ...meta, encryption: { ...encryption } })
    }
  }

  private storedTiers(meta: LocalImageMeta): ImageTier[] {
    return imageTierValues.filter(
      (tier) => tier === 'original' || Boolean(meta.renditions[tier]),
    )
  }

  private async promoteStagedBlobs(meta: LocalImageMeta): Promise<void> {
    for (const tier of this.storedTiers(meta)) {
      await this.store.promoteStagedImageBlob(meta.id, tier)
    }
  }

  private async decryptBlob(
    blob: Blob,
    encryption: NoteEncryptionMetadata,
  ): Promise<Uint8Array> {
    const masterKey = await this.requireCachedMasterKey()
    const ciphertext = new Uint8Array(await blob.arrayBuffer())

    return this.cryptoService.decryptBinaryPayload(ciphertext, encryption, masterKey)
  }

  private async requireCachedMasterKey(): Promise<CryptoKey> {
    const profile = await this.notesStore.getCryptoProfile(this.userId)

    if (!profile) {
      throw new Error('Crypto profile is missing for this user.')
    }

    return this.keyring.unlockMasterKey({
      credentials: {
        localPin: 'session',
      },
      profile,
      userId: this.userId,
    })
  }

  private invalidateNote(noteId: NoteId): Promise<void> {
    return this.liveQueries.invalidate([`note:${noteId}`])
  }

  /** Used by sweeps that can touch images belonging to any note. */
  private refreshLiveQueries(): Promise<void> {
    return this.liveQueries.refreshAll()
  }
}
