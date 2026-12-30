import { z } from 'zod'
import {
  createCryptoService,
  createKeyring,
  type CryptoService,
  type Keyring,
} from '@/crypto'
import type { LocalNotesStore } from '@/local-store/contracts'
import type {
  LockNoteResult,
  NoteBackupData,
  NoteBackupRestoreReport,
  NoteRepository,
  NoteWriteSession,
  WorkspaceNote,
} from '@/repository/contracts/note-repository'
import {
  LiveQueryRegistry,
  noteListSignature,
  StoreBackedLiveQuery,
  type LiveQueryTag,
} from '@/repository/live-query'
import { mapLocalNoteToSyncPayload } from '@/repository/mappers/local-note-mapper'
import { mapRemoteChangeToLocalNote } from '@/repository/mappers/remote-note-mapper'
import {
  defaultNoteHistoryRetention,
  selectExpiredNoteOps,
  type NoteHistoryRetentionPolicy,
} from '@/repository/note-history'
import { createListReader, sameNoteList } from '@/repository/note-list-reader'
import { NoteWriteQueue } from '@/repository/note-write-queue'
import { migrateRetiredDocumentFonts } from '@/shared/document-fonts'
import { sanitizeNoteDocumentStyles } from '@/shared/document-styles'
import {
  createNotePreview,
  createNoteSearchText,
  deriveTitleFromDocument,
} from '@/shared/document-text'
import {
  createDraftLocalNote,
  createNoteInputSchema,
  deviceIdSchema,
  documentV1Contract,
  encryptedLocalNoteSchema,
  folderIdSchema,
  lockCredentialsSchema,
  noteDocumentSchema,
  notePropertiesSchema,
  localNoteSchema,
  noteIdSchema,
  operationIdSchema,
  plaintextLocalNoteSchema,
  toPlaintextListItem,
  unlockCredentialsSchema,
  updateNotePatchSchema,
  userIdSchema,
  wouldCreateCycle,
  type ConflictRecord,
  type CreateNoteInput,
  type DeviceId,
  type EncryptedLocalNote,
  type FolderId,
  type FolderTreeNode,
  type LocalFolder,
  type LocalNote,
  type NoteDocument,
  type NoteId,
  type NoteListItem,
  type NoteListQuery,
  type NoteVersion,
  type OperationId,
  type PlaintextLocalNote,
  type SyncOperation,
  type SyncOperationType,
  type UnlockedNoteSession,
  type UpdateNotePatch,
  type UserId,
  type AutomationEvent,
} from '@/shared/contracts'

export type RepositoryIdFactory = (prefix: 'folder' | 'note' | 'op') => string
export type RepositoryClock = () => string
export type RepositoryAutomationEventSink = {
  emit(event: AutomationEvent): Promise<unknown>
}

type ImageLockCoordinator = {
  withPreparedLocalImages(noteId: NoteId, masterKey: CryptoKey, write: () => Promise<void>): Promise<void>
  commitPreparedNoteImagesLock(noteId: NoteId): Promise<void>
  rollbackPreparedNoteImagesLock(noteId: NoteId): Promise<void>
  withProtectedImages(noteId: NoteId, write: () => Promise<void>): Promise<void>
}

export type DefaultNoteRepositoryDependencies = {
  imageRepository?: ImageLockCoordinator
  automationEvents?: RepositoryAutomationEventSink
  cryptoService?: CryptoService
  keyring?: Keyring
  localStore: LocalNotesStore
  userId: UserId | string
  deviceId: DeviceId | string
  clock?: RepositoryClock
  idFactory?: RepositoryIdFactory
  historyRetention?: NoteHistoryRetentionPolicy
  /** How many writes to a note pass before its history is re-evaluated. */
  historyPruneEveryWrites?: number
}

const defaultIdFactory: RepositoryIdFactory = (prefix) =>
  `${prefix}_${globalThis.crypto.randomUUID()}`

/**
 * The English word that used to stand in for a missing title. Kept only so the
 * migration below can recognise what earlier versions wrote.
 */
const untitledPlaceholder = 'Untitled'

function isUntitled(title: string): boolean {
  return title.trim().length === 0 || title === untitledPlaceholder
}

const defaultClock: RepositoryClock = () => new Date().toISOString()
const unlockedSessionDurationMs = 15 * 60 * 1000
const defaultPruneEveryWrites = 20

function matchesSyncDecision(current: LocalNote | null, expected: LocalNote | null) {
  return current?.lastOpId === expected?.lastOpId &&
    current?.localRevision === expected?.localRevision &&
    current?.remoteRevision === expected?.remoteRevision &&
    current?.baseRemoteRevision === expected?.baseRemoteRevision &&
    current?.syncStatus === expected?.syncStatus
}

const lockedNotePayloadSchema = z.object({
  version: z.literal(1),
  title: z.string().min(1),
  preview: z.string(),
  document: noteDocumentSchema,
  properties: notePropertiesSchema.default({ kind: 'standard', markers: [], status: 'none', tags: [] }),
})

type LockedNotePayload = z.infer<typeof lockedNotePayloadSchema>

/**
 * Reads the note snapshot an outbox operation carries, tolerating payloads
 * written by older builds rather than failing a whole history listing.
 */
function readOperationSnapshot(op: SyncOperation): LocalNote | null {
  const payload = op.payload as { note?: unknown }
  const parsed = localNoteSchema.safeParse(payload.note)

  return parsed.success ? parsed.data : null
}

/**
 * Both callers hand in either a plaintext note or the decrypted note from an
 * unlock session, so reaching the throw means that substitution was missed
 * rather than that the user did anything wrong — `requireUnlockedSession`
 * already reports the missing-session case.
 */
function assertPlaintextNote(note: LocalNote): PlaintextLocalNote {
  if (note.isLocked) {
    throw new Error(
      `Note ${note.id} is still encrypted here; an unlock session must supply its plaintext first.`,
    )
  }

  return note
}

function buildFolderTree(
  folders: LocalFolder[],
  noteCounts: ReadonlyMap<FolderId, number>,
): FolderTreeNode[] {
  const nodes = new Map<FolderId, FolderTreeNode>(
    folders.map((folder) => [
      folder.id,
      {
        children: [],
        folder,
        noteCount: noteCounts.get(folder.id) ?? 0,
      },
    ]),
  )
  const roots: FolderTreeNode[] = []

  for (const folder of folders) {
    const node = nodes.get(folder.id)

    if (!node) {
      continue
    }

    const parent = folder.parentFolderId ? nodes.get(folder.parentFolderId) : null

    if (parent) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  }

  function sortNodes(items: FolderTreeNode[]) {
    items.sort((left, right) => {
      const sortDiff = left.folder.sortIndex - right.folder.sortIndex
      return sortDiff === 0
        ? left.folder.name.localeCompare(right.folder.name)
        : sortDiff
    })
    items.forEach((item) => sortNodes(item.children))
  }

  sortNodes(roots)
  return roots
}

export class DefaultNoteRepository implements NoteRepository {
  private readonly imageRepository?: ImageLockCoordinator
  private readonly automationEvents: RepositoryAutomationEventSink | null
  private readonly cryptoService: CryptoService
  private readonly localStore: LocalNotesStore
  private readonly userId: UserId
  private readonly deviceId: DeviceId
  private readonly clock: RepositoryClock
  private readonly idFactory: RepositoryIdFactory
  private readonly keyring: Keyring
  private readonly liveQueries = new LiveQueryRegistry()
  private readonly noteWrites = new NoteWriteQueue()
  private readonly historyRetention: NoteHistoryRetentionPolicy
  private readonly historyPruneEveryWrites: number
  // Pruning reads a note's whole op list, so it runs on a cadence rather than
  // on every keystroke-driven save.
  private readonly writesSincePrune = new Map<NoteId, number>()
  private readonly unlockedSessions = new Map<
    NoteId,
    {
      expiresAt: string
      note: PlaintextLocalNote
    }
  >()

  constructor(dependencies: DefaultNoteRepositoryDependencies) {
    this.automationEvents = dependencies.automationEvents ?? null
    this.cryptoService = dependencies.cryptoService ?? createCryptoService()
    this.imageRepository = dependencies.imageRepository
    this.localStore = dependencies.localStore
    this.userId = userIdSchema.parse(dependencies.userId)
    this.deviceId = deviceIdSchema.parse(dependencies.deviceId)
    this.clock = dependencies.clock ?? defaultClock
    this.idFactory = dependencies.idFactory ?? defaultIdFactory
    this.keyring = dependencies.keyring ?? createKeyring(this.cryptoService)
    this.historyRetention = dependencies.historyRetention ?? defaultNoteHistoryRetention
    this.historyPruneEveryWrites =
      dependencies.historyPruneEveryWrites ?? defaultPruneEveryWrites
  }

  liveNoteList(query: NoteListQuery = {}) {
    return this.registerLiveQuery(
      new StoreBackedLiveQuery<NoteListItem[]>({
        initialSnapshot: [],
        loadSnapshot: createListReader(
          this.localStore, query, () => this.unlockedSessions.size > 0,
          ids => this.loadNoteList(query, ids),
        ),
        onDispose: (disposed) => this.liveQueries.unregister(disposed),
        onRetain: (retained) => this.liveQueries.register(retained),
        equals: sameNoteList,
        tags: ['notes'],
      }),
    )
  }

  liveTrashList() {
    return this.registerLiveQuery(
      new StoreBackedLiveQuery<NoteListItem[]>({
        initialSnapshot: [],
        loadSnapshot: () => this.getVisibleTrashList(),
        onDispose: (disposed) => this.liveQueries.unregister(disposed),
        onRetain: (retained) => this.liveQueries.register(retained),
        signature: noteListSignature,
        tags: ['trash'],
      }),
    )
  }

  firstVisibleNoteId() {
    return this.localStore.firstVisibleNoteId()
  }

  firstVisibleNoteHint() {
    return this.localStore.firstVisibleNoteHint()
  }

  liveFolderTree() {
    return this.registerLiveQuery(
      new StoreBackedLiveQuery<FolderTreeNode[]>({
        initialSnapshot: [],
        loadSnapshot: async () => {
          const folders = await this.localStore.listFolders()
          return folders.length ? buildFolderTree(folders, await this.localStore.folderNoteCounts()) : []
        },
        onDispose: (disposed) => this.liveQueries.unregister(disposed),
        onRetain: (retained) => this.liveQueries.register(retained),
        tags: ['folders'],
      }),
    )
  }

  liveNote(noteId: NoteId) {
    return this.watchNote(noteId, false)
  }

  liveWorkspaceNote(noteId: NoteId) {
    return this.watchNote(noteId, true)
  }

  private watchNote(noteId: NoteId, workspace: boolean) {
    let limit = 100
    let expansion = Promise.resolve()
    const read = async (size: number): Promise<WorkspaceNote | null> => {
      if (!workspace) return this.getVisibleNote(noteId)
      const result = await this.localStore.getWorkspaceNote(noteId, size)
      if (!result) return null
      const { note, total, otherParticipant } = result
      if (note.isLocked) return this.getUnlockedSession(noteId)?.note ?? note
      if (!total) return note
      return { ...note, chatWindow: { total, otherParticipant, loadMore } }
    }
    const loadMore = (requested: number): Promise<void> => {
      // Background invalidations must keep the last accepted size even
      // during a full-history request that fails or is superseded.
      const next = expansion.then(async () => {
        if (requested <= limit || !query.getSnapshot()?.chatWindow) return
        const accept = () => { limit = requested }
        await query.refresh(() => read(requested), accept)
        if (limit < requested && query.getSnapshot()?.chatWindow) {
          await query.refresh(() => read(requested), accept)
          if (limit < requested && query.getSnapshot()?.chatWindow) {
            throw new Error('Chat changed while loading. Please retry.')
          }
        }
      })
      expansion = next.catch(() => undefined)
      return next
    }
    const query: StoreBackedLiveQuery<WorkspaceNote | null> = new StoreBackedLiveQuery<WorkspaceNote | null>({
      initialSnapshot: null,
      loadSnapshot: () => read(limit),
      onDispose: (disposed) => this.liveQueries.unregister(disposed),
      onRetain: (retained) => this.liveQueries.register(retained),
      // A window can expand without a revision change. No document serialization.
      signature: (note) => note ? JSON.stringify([
        note.id, note.localRevision, note.remoteRevision, note.updatedAt, note.syncStatus,
        note.isLocked, note.parentFolderId, note.chatWindow ? limit : null,
      ]) : '',
      tags: [`note:${noteId}`],
    })
    return this.registerLiveQuery(query)
  }

  private registerLiveQuery<TValue>(
    liveQuery: StoreBackedLiveQuery<TValue>,
  ): StoreBackedLiveQuery<TValue> {
    this.liveQueries.register(liveQuery)
    return liveQuery
  }

  getNote(noteId: NoteId) {
    return this.localStore.getNote(noteId)
  }

  async createNote(input: CreateNoteInput = {}): Promise<NoteId> {
    const parsedInput = createNoteInputSchema.parse(input)
    const now = this.clock()
    const noteId = noteIdSchema.parse(this.idFactory('note'))
    const opId = this.createOperationId()
    const document = sanitizeNoteDocumentStyles(
      parsedInput.document ?? documentV1Contract.createEmpty(),
    )
    const note = createDraftLocalNote({
      id: noteId,
      userId: this.userId,
      deviceId: this.deviceId,
      now,
      // A caller that hands in ready-made content (import, templates without
      // their own title) gets the same implicit title a blank note would earn
      // on its first save, instead of sitting at "Untitled" until next edit.
      title: parsedInput.title ?? (deriveTitleFromDocument(document) || undefined),
      document,
      parentFolderId: parsedInput.parentFolderId ?? null,
      properties: parsedInput.properties,
    })

    const noteWithOp: PlaintextLocalNote = {
      ...note,
      preview: createNotePreview(note.document),
      localRevision: 1,
      lastOpId: opId,
    }
    const op = this.createOperation('note.create', noteWithOp, opId)

    await this.persistNoteWithOp(noteWithOp, op)
    await this.emitAutomationEvent({ type: 'note.created', noteId })
    await this.invalidateNote(noteId, ['folders'])

    return noteId
  }

  async createFolder(input: {
    name: string
    parentFolderId?: FolderId | null
  }): Promise<FolderId> {
    const name = input.name.trim()

    if (!name) {
      throw new Error('Folder name is required.')
    }

    const folders = await this.localStore.listFolders()
    const parentFolderId = input.parentFolderId ?? null

    if (parentFolderId && !folders.some((folder) => folder.id === parentFolderId)) {
      throw new Error(`Folder ${parentFolderId} does not exist.`)
    }

    const now = this.clock()
    const folder: LocalFolder = {
      id: folderIdSchema.parse(this.idFactory('folder')),
      userId: this.userId,
      name,
      parentFolderId,
      sortIndex: folders.length,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      localRevision: 1,
      syncStatus: 'dirty',
      deviceId: this.deviceId,
    }

    await this.localStore.putFolder(folder)
    await this.liveQueries.invalidate(['folders'])
    return folder.id
  }

  async renameFolder(folderId: FolderId, name: string): Promise<void> {
    const folder = await this.requireFolder(folderId)
    const nextName = name.trim()

    if (!nextName) {
      throw new Error('Folder name is required.')
    }

    await this.localStore.putFolder({
      ...folder,
      name: nextName,
      updatedAt: this.clock(),
      localRevision: folder.localRevision + 1,
      syncStatus: 'dirty',
    })
    await this.liveQueries.invalidate(['folders'])
  }

  async moveFolder(folderId: FolderId, parentFolderId: FolderId | null): Promise<void> {
    const folders = await this.localStore.listFolders()
    const folder = folders.find((candidate) => candidate.id === folderId)

    if (!folder) {
      throw new Error(`Folder ${folderId} does not exist.`)
    }

    if (parentFolderId && !folders.some((candidate) => candidate.id === parentFolderId)) {
      throw new Error(`Folder ${parentFolderId} does not exist.`)
    }

    if (wouldCreateCycle(folders, folderId, parentFolderId)) {
      throw new Error('Cannot move a folder inside itself or one of its children.')
    }

    await this.localStore.putFolder({
      ...folder,
      parentFolderId,
      updatedAt: this.clock(),
      localRevision: folder.localRevision + 1,
      syncStatus: 'dirty',
    })
    await this.liveQueries.invalidate(['folders'])
  }

  async deleteFolder(folderId: FolderId): Promise<void> {
    const folders = await this.localStore.listFolders()
    const folder = folders.find(candidate => candidate.id === folderId)
    if (!folder) throw new Error(`Folder ${folderId} does not exist.`)

    const ids = await this.localStore.listFolderNoteIds(folderId)
    const reserved = new Set(ids)
    const stale = 'Folder contents changed during deletion. Please retry.'
    await this.noteWrites.runMany(ids, async () => {
      // An autosave or acknowledgement may have finished while we waited.
      // Only move members whose queues we actually hold. The transaction
      // independently guards any later cross-window changes.
      const notes = await this.localStore.listFolderNotes(folderId)
      if (notes.length !== ids.length || notes.some(note => !reserved.has(note.id))) {
        throw new Error(stale)
      }
      const deletedAt = this.clock()
      const children = folders.filter(child => child.parentFolderId === folderId).map(child => ({
        ...child,
        parentFolderId: folder.parentFolderId,
        updatedAt: deletedAt,
        localRevision: child.localRevision + 1,
        syncStatus: 'dirty' as const,
      }))
      const moves = notes.map(note => this.prepareMove(note, folder.parentFolderId))
      // Both adapters reject a stale snapshot, including a new child or an intervening edit.
      try {
        await this.localStore.deleteFolderBatch({ folder, deletedAt, children, moves })
      } catch (error) {
        if (String(error).includes('stale_library_snapshot')) throw new Error(stale, { cause: error })
        throw error
      }
      for (const { note, op } of moves) {
        this.reparentUnlockedSession(note.id, note.parentFolderId, note.updatedAt, note.localRevision, op.opId)
      }
    })

    // Event handlers may re-enter the repository. Release all reservations first.
    await this.liveQueries.invalidate(['folders', 'notes', ...ids.map(id => `note:${id}` as const)])
    for (const noteId of ids) {
      await this.emitAutomationEvent({ type: 'note.updated', noteId, changedFields: ['parentFolderId'] })
    }
    for (const id of ids) {
      await this.noteWrites.run(id, async () => {
        if ((this.writesSincePrune.get(id) ?? 0) + 1 < this.historyPruneEveryWrites) {
          this.writesSincePrune.set(id, (this.writesSincePrune.get(id) ?? 0) + 1)
          return
        }
        await this.pruneNoteHistory(id, (await this.localStore.getNote(id))?.lastOpId ?? null)
      })
    }
  }

  moveNoteToFolder(noteId: NoteId, folderId: FolderId | null): Promise<void> {
    return this.reparentNote(noteId, folderId)
  }

  /**
   * Moves a note between folders by updating only the parentFolderId metadata.
   * parentFolderId lives outside the encrypted payload, so this works for locked
   * notes without an unlock session and never touches ciphertext.
   */
  private async reparentNote(
    noteId: NoteId,
    folderId: FolderId | null,
  ): Promise<void> {
    const moved = await this.noteWrites.run(noteId, () => this.commitMove(noteId, folderId))
    if (!moved) {
      return
    }
    await this.emitAutomationEvent({
      type: 'note.updated',
      noteId,
      changedFields: ['parentFolderId'],
    })
    await this.invalidateNote(noteId, ['folders'])
  }

  private async commitMove(noteId: NoteId, folderId: FolderId | null): Promise<boolean> {
    const existing = await this.requireNote(noteId)

    if (existing.parentFolderId === folderId) {
      return false
    }

    const { note, op } = this.prepareMove(existing, folderId)
    await this.persistNoteWithOp(note, op)
    this.reparentUnlockedSession(noteId, folderId, note.updatedAt, note.localRevision, op.opId)
    return true
  }

  private prepareMove(existing: LocalNote, folderId: FolderId | null) {
    const opId = this.createOperationId()
    const note: LocalNote = {
      ...existing,
      parentFolderId: folderId,
      updatedAt: this.nextNoteTime(existing),
      localRevision: existing.localRevision + 1,
      syncStatus: 'dirty',
      lastOpId: opId,
    }
    return { note, op: this.createOperation('note.update', note, opId) }
  }

  /**
   * Keeps an active unlocked session consistent after a metadata-only reparent so
   * the next edit does not fail the stale-session revision check.
   */
  private reparentUnlockedSession(
    noteId: NoteId,
    folderId: FolderId | null,
    updatedAt: string,
    localRevision: number,
    lastOpId: OperationId,
  ): void {
    const session = this.unlockedSessions.get(noteId)

    if (!session) {
      return
    }

    this.unlockedSessions.set(noteId, {
      ...session,
      note: {
        ...session.note,
        parentFolderId: folderId,
        updatedAt,
        localRevision,
        lastOpId,
        syncStatus: 'dirty',
      },
    })
  }

  openWriteSession(noteId: NoteId): NoteWriteSession {
    const token = this.noteWrites.openEditor(noteId)
    return {
      update: (patch) => this.updateNote(noteId, patch, token),
      close: () => this.noteWrites.closeEditor(noteId, token),
    }
  }

  async updateNote(noteId: NoteId, patch: UpdateNotePatch, editor?: symbol): Promise<number> {
    const parsedPatch = updateNotePatchSchema.parse(patch)
    const { localRevision, folderTags } = await this.noteWrites.run(noteId, () =>
      this.commitPatch(noteId, parsedPatch, editor),
    )

    // A handler may itself write this note. Notify only after releasing the writer.
    await this.emitAutomationEvent({
      type: 'note.updated',
      noteId,
      changedFields: Object.keys(parsedPatch),
    })
    await this.invalidateNote(noteId, folderTags)
    return localRevision
  }

  private async commitPatch(noteId: NoteId, parsedPatch: UpdateNotePatch, editor?: symbol) {
    this.noteWrites.assertCurrentEditor(noteId, editor)
    const existing = await this.requireNote(noteId)
    const plaintextNote = assertPlaintextNote(
      existing.isLocked ? this.requireUnlockedSession(noteId, existing) : existing,
    )
    const document = parsedPatch.document
      ? sanitizeNoteDocumentStyles(parsedPatch.document)
      : plaintextNote.document
    const opId = this.createOperationId()
    const updatedNote: PlaintextLocalNote = {
      ...plaintextNote,
      title: this.resolveNoteTitle(parsedPatch, plaintextNote, document),
      parentFolderId:
        parsedPatch.parentFolderId !== undefined
          ? parsedPatch.parentFolderId
          : plaintextNote.parentFolderId,
      preview: parsedPatch.document ? createNotePreview(document) : plaintextNote.preview,
      document,
      properties: parsedPatch.properties ?? plaintextNote.properties,
      updatedAt: this.nextNoteTime(existing),
      localRevision: plaintextNote.localRevision + 1,
      syncStatus: 'dirty',
      lastOpId: opId,
    }
    // The folder tree carries per-folder note counts, so it only needs
    // refreshing when this write actually moved the note between folders.
    const folderTags: LiveQueryTag[] =
      updatedNote.parentFolderId === existing.parentFolderId ? [] : ['folders']

    const stored = existing.isLocked
      ? await this.encryptPlaintextNote(updatedNote, existing, opId, 'dirty')
      : updatedNote
    // A newer mount can take over while the read or encryption is in flight.
    this.noteWrites.assertCurrentEditor(noteId, editor)
    await this.persistNoteWithOp(stored, this.createOperation('note.update', stored, opId))
    if (existing.isLocked) {
      this.storeUnlockedSession(updatedNote)
    }
    return { localRevision: updatedNote.localRevision, folderTags }
  }

  async deleteNote(noteId: NoteId): Promise<void> {
    await this.noteWrites.run(noteId, () => this.commitTrashChange(noteId, 'delete'))
    await this.emitAutomationEvent({ type: 'note.deleted', noteId })
    await this.invalidateNote(noteId, ['trash', 'folders'])
  }

  async restoreNote(noteId: NoteId): Promise<void> {
    await this.noteWrites.run(noteId, () => this.commitTrashChange(noteId, 'restore'))
    await this.emitAutomationEvent({
      type: 'note.updated',
      noteId,
      changedFields: ['deletedAt'],
    })
    await this.invalidateNote(noteId, ['trash', 'folders'])
  }

  private async commitTrashChange(noteId: NoteId, action: 'delete' | 'restore') {
    const existing = await this.requireNote(noteId)
    const now = this.nextNoteTime(existing)
    const opId = this.createOperationId()
    const note: LocalNote = {
      ...existing,
      deletedAt: action === 'delete' ? now : null,
      updatedAt: now,
      localRevision: existing.localRevision + 1,
      syncStatus: 'dirty',
      lastOpId: opId,
    }
    const type = action === 'delete' ? 'note.delete' : 'note.update'

    await this.persistNoteWithOp(note, this.createOperation(type, note, opId))
    if (action === 'delete') {
      this.endEditing(noteId)
    }
  }

  async purgeNote(noteId: NoteId): Promise<void> {
    await this.noteWrites.run(noteId, async () => {
      await this.localStore.hardDeleteNote(noteId)
      // Purge is local only. The server keeps the tombstone from note.delete.
      this.endEditing(noteId)
      this.writesSincePrune.delete(noteId)
    })
    await this.invalidateNote(noteId, ['trash', 'folders'])
  }

  private withProtectedImages(id: NoteId, write: () => Promise<void>) {
    return this.imageRepository ? this.imageRepository.withProtectedImages(id, write) : write()
  }

  async lockNote(
    noteId: NoteId,
    credentials: Parameters<NoteRepository['lockNote']>[1],
    options?: Parameters<NoteRepository['lockNote']>[2],
  ): Promise<LockNoteResult> {
    const parsedCredentials = lockCredentialsSchema.parse(credentials)
    const images = options?.callerPreparedImages ? undefined : this.imageRepository
    let published = false
    try {
      return await this.noteWrites.run(noteId, async () => {
        const result = await this.commitLock(noteId, parsedCredentials, images)
        published = true
        await images?.commitPreparedNoteImagesLock(noteId)
        return result
      })
    } finally {
      // A failed promotion must still revoke the old editor and notify the UI.
      if (published) {
        await this.emitAutomationEvent({ type: 'note.locked', noteId })
        await this.invalidateNote(noteId)
      }
    }
  }

  private async commitLock(
    noteId: NoteId,
    parsedCredentials: Parameters<NoteRepository['lockNote']>[1],
    rollbackOwner?: ImageLockCoordinator,
  ): Promise<LockNoteResult> {
    const existing = await this.requireNote(noteId)
    const plaintextNote = assertPlaintextNote(
      existing.isLocked ? this.requireUnlockedSession(noteId, existing) : existing,
    )
    const now = this.nextNoteTime(existing)
    const opId = this.createOperationId()
    const profile = await this.localStore.getCryptoProfile(this.userId)
    const resolvedMasterKey = await this.keyring.resolveMasterKeyForLock({
      credentials: parsedCredentials,
      now,
      profile,
      userId: this.userId,
    })
    const noteToEncrypt: PlaintextLocalNote = {
      ...plaintextNote,
      updatedAt: now,
      localRevision: plaintextNote.localRevision + 1,
      syncStatus: 'dirty',
      lastOpId: opId,
    }
    const encryptedNote = await this.encryptPlaintextNote(
      noteToEncrypt,
      existing,
      opId,
      'dirty',
      resolvedMasterKey.masterKey,
    )
    const op = this.createOperation('note.lock', encryptedNote, opId)

    if (resolvedMasterKey.createdProfile) {
      await this.localStore.setCryptoProfile(resolvedMasterKey.profile)
    }

    const write = () => this.localStore.putNoteWithOpReplacingNoteOps(encryptedNote, op)
    try {
      if (this.imageRepository) {
        await this.imageRepository.withPreparedLocalImages(noteId, resolvedMasterKey.masterKey, write)
      } else {
        await write()
      }
    } catch (error) {
      await rollbackOwner?.rollbackPreparedNoteImagesLock(noteId)
      throw error
    }
    this.endEditing(noteId)

    return { recoveryKey: resolvedMasterKey.recoveryKey }
  }

  async unlockNoteForSession(
    noteId: NoteId,
    credentials: Parameters<NoteRepository['unlockNoteForSession']>[1],
  ): Promise<UnlockedNoteSession> {
    const parsedCredentials = unlockCredentialsSchema.parse(credentials)
    const { session, wasLocked } = await this.noteWrites.run(noteId, () =>
      this.openSession(noteId, parsedCredentials),
    )
    if (wasLocked) {
      await this.emitAutomationEvent({ type: 'note.unlocked', noteId })
    }
    await this.invalidateNote(noteId)
    return session
  }

  private async openSession(
    noteId: NoteId,
    parsedCredentials: Parameters<NoteRepository['unlockNoteForSession']>[1],
  ) {
    const existing = await this.requireNote(noteId)

    if (!existing.isLocked) {
      return { session: this.storeUnlockedSession(existing), wasLocked: false }
    }

    const profile = await this.localStore.getCryptoProfile(this.userId)

    if (!profile) {
      throw new Error('Crypto profile is missing for this user.')
    }

    const masterKey = await this.keyring.unlockMasterKey({
      credentials: parsedCredentials,
      profile,
      userId: this.userId,
    })
    const plaintextNote = await this.decryptEncryptedNote(existing, masterKey)
    this.noteWrites.closeEditor(noteId)
    return { session: this.storeUnlockedSession(plaintextNote), wasLocked: true }
  }

  async readBackupData(): Promise<NoteBackupData> {
    const [cryptoProfile, folders, notes] = await Promise.all([
      this.localStore.getCryptoProfile(this.userId),
      this.localStore.listFolders(),
      this.localStore.listAllNotes(),
    ])

    return { cryptoProfile, folders, notes }
  }

  /**
   * Merges a backup into the live library.
   *
   * Restoring is additive on purpose: a backup is usually opened after
   * something went wrong, and silently overwriting a note that is newer than
   * the file would turn a recovery into a second loss. Existing ids are
   * reported as skipped instead.
   */
  async restoreBackupData(data: NoteBackupData): Promise<NoteBackupRestoreReport> {
    const existing = await this.localStore.listLibraryIds()
    const folderIds = new Set(existing.folders)
    const noteIds = new Set(existing.notes)
    const folders: LocalFolder[] = []
    const notes: LocalNote[] = []
    const cryptoProfile = data.cryptoProfile && !(await this.localStore.getCryptoProfile(this.userId))
      ? { ...data.cryptoProfile, userId: this.userId }
      : null

    for (const folder of data.folders) {
      if (folderIds.has(folder.id)) continue
      folderIds.add(folder.id)
      folders.push({ ...folder, userId: this.userId })
    }
    for (const note of data.notes) {
      if (noteIds.has(note.id)) continue
      noteIds.add(note.id)
      const clean = note.isLocked ? note : { ...note, document: sanitizeNoteDocumentStyles(note.document) }
      notes.push({ ...clean, userId: this.userId, syncStatus: 'dirty' })
    }

    if (cryptoProfile || folders.length || notes.length) {
      await this.localStore.insertBackupBatch({ cryptoProfile, folders, notes })
      await this.liveQueries.invalidate(['notes', 'trash', 'folders', ...notes.map(n => `note:${n.id}` as const)])
    }
    return {
      cryptoProfileRestored: Boolean(cryptoProfile),
      foldersAdded: folders.length,
      foldersSkipped: data.folders.length - folders.length,
      notesAdded: notes.length,
      notesSkipped: data.notes.length - notes.length,
    }
  }

  /**
   * One-time backfill for notes written before preview/title used a per-block
   * text extraction: their `preview` can carry the old flat-join word damage,
   * and a note with real content can still be sitting at the literal
   * "Untitled" default. Runs once per device (tracked in sync state) so
   * notes correct themselves without the user needing to reopen and resave
   * each one. Locked notes are skipped — their fields live in the encrypted
   * payload and self-heal the next time the note is unlocked and saved.
   */
  async migrateDocumentTextFields(): Promise<void> {
    const migrationKey = 'migrations:document-text-v2'

    if (await this.localStore.getSyncState(migrationKey)) {
      return
    }

    const notes = await this.localStore.listAllNotes()
    let changed = false

    for (const note of notes) {
      if (note.isLocked) {
        continue
      }

      const preview = createNotePreview(note.document)
      const title = isUntitled(note.title)
        ? deriveTitleFromDocument(note.document) || note.title
        : note.title

      if (preview === note.preview && title === note.title) {
        continue
      }

      await this.localStore.putNote({ ...note, preview, title })
      changed = true
    }

    await this.localStore.setSyncState(migrationKey, '1')

    if (changed) {
      await this.liveQueries.invalidate(['notes', 'trash'])
    }
  }

  /**
   * Rewrites references to fonts the editor no longer offers, so a note
   * written in a retired face keeps a face the product actually ships rather
   * than falling through to a browser default. Like the text backfill above
   * this runs once per device; locked notes self-heal on their next save.
   */
  async migrateRetiredFonts(): Promise<void> {
    const migrationKey = 'migrations:document-fonts-v1'

    if (await this.localStore.getSyncState(migrationKey)) {
      return
    }

    const notes = await this.localStore.listAllNotes()
    let changed = false

    for (const note of notes) {
      if (note.isLocked) {
        continue
      }

      const migrated = migrateRetiredDocumentFonts(note.document)

      if (!migrated.changed) {
        continue
      }

      await this.localStore.putNote({ ...note, document: migrated.document })
      changed = true
    }

    await this.localStore.setSyncState(migrationKey, '1')

    if (changed) {
      await this.liveQueries.invalidate(['notes', 'trash'])
    }
  }

  /**
   * One-time scrub of style attributes no document is entitled to carry.
   *
   * Everything arriving from now on is cleaned at the door, but a note that
   * was restored from a backup or synced before that has the value sitting in
   * storage. Nothing renders it — both surfaces refuse — yet it would travel
   * on through the next export and wait there for a reader whose renderer
   * forgets to check. Runs once per device; locked notes carry their document
   * inside the encrypted payload and are cleaned when next unlocked and saved.
   */
  async migrateDocumentStyles(): Promise<void> {
    const migrationKey = 'migrations:document-styles-v1'

    if (await this.localStore.getSyncState(migrationKey)) {
      return
    }

    const notes = await this.localStore.listAllNotes()
    let changed = false

    for (const note of notes) {
      if (note.isLocked) {
        continue
      }

      const sanitized = sanitizeNoteDocumentStyles(note.document)

      // Identity, not a deep compare: the scrub hands back the very object it
      // was given when there was nothing to strip.
      if (sanitized === note.document) {
        continue
      }

      await this.localStore.putNote({ ...note, document: sanitized })
      changed = true
    }

    await this.localStore.setSyncState(migrationKey, '1')

    if (changed) {
      await this.liveQueries.invalidate(['notes', 'trash'])
    }
  }

  /**
   * One-time replacement of the stored `'Untitled'` placeholder with a real
   * empty title.
   *
   * The word used to be written into the database, so a Russian reader was
   * shown an English one and switching language did not change it. Notes
   * created from now on are stored untitled; this brings the ones already
   * saved into line, and it is what lets the note list stop asking whether a
   * title *is* the placeholder. A note the user deliberately called "Untitled"
   * loses that name — the list has always refused to show it anyway, drawing
   * the translated placeholder in its place, so nothing on screen changes.
   *
   * Runs once per device; locked notes carry their title inside the encrypted
   * payload and are corrected when next unlocked and saved.
   */
  async migrateUntitledPlaceholders(): Promise<void> {
    const migrationKey = 'migrations:untitled-placeholder-v1'

    if (await this.localStore.getSyncState(migrationKey)) {
      return
    }

    const notes = await this.localStore.listAllNotes()
    let changed = false

    for (const note of notes) {
      if (note.isLocked || note.title !== untitledPlaceholder) {
        continue
      }

      await this.localStore.putNote({ ...note, title: '' })
      changed = true
    }

    await this.localStore.setSyncState(migrationKey, '1')

    if (changed) {
      await this.liveQueries.invalidate(['notes', 'trash'])
    }
  }

  /**
   * A note's retained edit history, newest first, read out of the operations
   * the outbox already stores. Locked snapshots list without title or preview.
   */
  async listNoteVersions(noteId: NoteId): Promise<NoteVersion[]> {
    return this.localStore.listVersions(noteIdSchema.parse(noteId))
  }

  /**
   * Rewinds a note to a retained version by writing that snapshot back as a
   * new revision, so the restore is itself an entry in the history and can be
   * undone. Encrypted snapshots are written back as ciphertext: their data key
   * is wrapped by the same master key, so no unlock is needed to restore one.
   */
  async restoreNoteVersion(noteId: NoteId, opId: string): Promise<void> {
    const parsedNoteId = noteIdSchema.parse(noteId)
    await this.noteWrites.run(parsedNoteId, () => this.commitVersionRestore(parsedNoteId, opId))
    await this.emitAutomationEvent({
      type: 'note.updated',
      noteId: parsedNoteId,
      changedFields: ['document', 'title'],
    })
    await this.invalidateNote(parsedNoteId)
  }

  private async commitVersionRestore(parsedNoteId: NoteId, opId: string) {
    const op = await this.localStore.getNoteOp(parsedNoteId, opId)

    if (!op) {
      throw new Error(`Version ${opId} is no longer available for note ${parsedNoteId}.`)
    }

    const snapshot = readOperationSnapshot(op)

    if (!snapshot) {
      throw new Error(`Version ${opId} does not carry a restorable snapshot.`)
    }

    const existing = await this.requireNote(parsedNoteId)
    if (existing.isLocked && !snapshot.isLocked) {
      throw new Error('Cannot restore a plaintext version of a locked note.')
    }
    const restoreOpId = this.createOperationId()
    const now = this.nextNoteTime(existing)
    // Content comes from the snapshot; identity, placement and sync bookkeeping
    // stay with the live row so a restore cannot resurrect a deleted note or
    // rewind the note past a revision the server already knows about.
    const restored = {
      ...snapshot,
      id: existing.id,
      userId: existing.userId,
      createdAt: existing.createdAt,
      deletedAt: existing.deletedAt,
      parentFolderId: existing.parentFolderId,
      remoteRevision: existing.remoteRevision,
      baseRemoteRevision: existing.baseRemoteRevision,
      deviceId: this.deviceId,
      updatedAt: now,
      localRevision: existing.localRevision + 1,
      syncStatus: 'dirty' as const,
      lastOpId: restoreOpId,
    } as LocalNote
    const restoreOp = this.createOperation('note.update', restored, restoreOpId)

    await this.persistNoteWithOp(restored, restoreOp)
    // The cached plaintext belongs to the revision we just replaced.
    this.endEditing(parsedNoteId)
  }

  countPendingOps() {
    return this.localStore.countPendingOps()
  }

  countFailedOps() {
    return this.localStore.countFailedOps()
  }

  retryFailedOps() {
    return this.localStore.retryFailedOps()
  }

  isOpPending(noteId: NoteId, opId: string) {
    // A concurrent lock removes the prefetched plaintext operations.
    // Wait for that local write, then release the queue before any network I/O.
    return this.noteWrites.run(noteId, () => this.localStore.isOpPending(opId))
  }

  getPendingOps(limit: number) {
    return this.localStore.listPendingOps(limit)
  }

  async getLastServerRevision(): Promise<number> {
    const revision = await this.localStore.getSyncState('notes:last_server_revision')
    return revision ? Number(revision) : 0
  }

  async markOpSynced(opId: string, remoteRevision: number, noteId: NoteId) {
    const known = await this.noteWrites.run(noteId, async () => {
      const found = await this.localStore.markOpSynced(opId, { noteId, remoteRevision })
      const session = this.unlockedSessions.get(noteId)
      if (found && session?.note.lastOpId === opId && session.note.syncStatus !== 'conflict' &&
        remoteRevision > Math.max(session.note.remoteRevision ?? 0, session.note.baseRemoteRevision ?? 0)) {
        session.note = { ...session.note, remoteRevision, baseRemoteRevision: remoteRevision, syncStatus: 'synced' }
      }
      return found
    })
    if (known) await this.invalidateNote(noteId, ['trash'])
    return known
  }

  markOpFailed(opId: string, error: string) {
    return this.localStore.markOpFailed(opId, error)
  }

  async setLastServerRevision(remoteRevision: number): Promise<void> {
    const currentRevision = await this.getLastServerRevision()
    const nextRevision = Math.max(currentRevision, remoteRevision)
    await this.localStore.setSyncState('notes:last_server_revision', String(nextRevision))
  }

  async applyRemoteChange(
    change: Parameters<NoteRepository['applyRemoteChange']>[0],
    expected?: LocalNote | null,
  ) {
    const applied = await this.noteWrites.run(change.noteId, async () => {
      const current = await this.localStore.getNote(change.noteId)
      if (expected !== undefined && !matchesSyncDecision(current, expected)) return false
      // Purge deletes the row but keeps its outbox, including the tombstone.
      // An echo predating a lock may no longer have its own retained op.
      if (expected === null && (await this.localStore.listNoteOpSummaries(change.noteId)).length) {
        return false
      }
      const remote = mapRemoteChangeToLocalNote(change)
      if (remote.isLocked && !current?.isLocked) {
        if (current && current.syncStatus !== 'synced') return false
        await this.withProtectedImages(change.noteId, () => this.localStore.putNoteWithOpReplacingNoteOps({
          ...remote,
          localRevision: Math.max(remote.localRevision, (current?.localRevision ?? 0) + 1),
        }))
        this.writesSincePrune.delete(change.noteId)
      } else {
        await this.localStore.putNote(remote)
      }
      this.unlockedSessions.delete(change.noteId)
      if (remote.isLocked || remote.deletedAt) this.noteWrites.closeEditor(change.noteId)
      return true
    })
    if (applied) await this.invalidateNote(change.noteId, ['trash', 'folders'])
    return applied
  }

  async markConflict(
    noteId: NoteId,
    conflict: ConflictRecord,
    remoteChange?: Parameters<NoteRepository['markConflict']>[2],
    expected?: LocalNote,
  ): Promise<boolean> {
    const marked = await this.noteWrites.run(noteId, async () => {
      const existing = await this.localStore.getNote(noteId)
      if (!existing || (expected && !matchesSyncDecision(existing, expected))) return false
      const markedNote = { ...existing, syncStatus: 'conflict' as const }
      if (remoteChange) {
        const copy = this.createConflictCopy(remoteChange, conflict)
        // Remember delivery independently of the local draft's upload base.
        // Editing the draft changes its status and must not duplicate the peer copy.
        if (copy.isLocked) markedNote.remoteRevision = remoteChange.serverRevision
        if (copy.isLocked && !existing.isLocked && this.keyring.getState(this.userId) === 'unlocked') {
          const draft = {
            ...existing, remoteRevision: remoteChange.serverRevision,
            updatedAt: this.nextNoteTime(existing), localRevision: existing.localRevision + 1,
          }
          const sealed = await this.encryptPlaintextNote(draft, existing, null, 'conflict')
          await this.withProtectedImages(noteId, () =>
            this.localStore.putNoteWithOpReplacingNoteOps(sealed, undefined, copy))
          this.endEditing(noteId)
          this.writesSincePrune.delete(noteId)
        } else {
          // Without a local key this remains an explicitly open conflict.
          // The store holds all sends for it until the user locks the draft.
          await this.localStore.putConflict(markedNote, copy)
        }
      } else {
        await this.localStore.putNote(markedNote)
      }
      // A failed transaction must leave the live session retryable as well.
      const session = this.unlockedSessions.get(noteId)
      if (session) {
        session.note = { ...session.note, remoteRevision: markedNote.remoteRevision, syncStatus: 'conflict' }
      }
      return true
    })
    if (!marked) return false
    await this.emitAutomationEvent({ type: 'sync.conflict', noteId })
    await this.invalidateNote(noteId, ['trash', 'folders'])
    return true
  }

  private createConflictCopy(
    change: Parameters<NoteRepository['applyRemoteChange']>[0],
    conflict: ConflictRecord,
  ): LocalNote {
    const remoteNote = mapRemoteChangeToLocalNote(change)
    const noteId = noteIdSchema.parse(this.idFactory('note'))
    const baseCopy = {
      ...remoteNote,
      id: noteId,
      deviceId: this.deviceId,
      createdAt: conflict.detectedAt,
      updatedAt: conflict.detectedAt,
      deletedAt: null,
      localRevision: 0,
      remoteRevision: null,
      baseRemoteRevision: null,
      syncStatus: 'synced' as const,
      lastOpId: null,
    }

    if (baseCopy.isLocked) {
      return baseCopy
    }

    return {
      ...baseCopy,
      title: `${baseCopy.title} (Conflict copy)`,
    }
  }

  private async getVisibleNote(noteId: NoteId): Promise<LocalNote | null> {
    const note = await this.localStore.getNote(noteId)

    if (!note?.isLocked) {
      return note
    }

    return this.getUnlockedSession(noteId)?.note ?? note
  }

  private async loadNoteList(query: NoteListQuery, selected?: NoteId[]): Promise<NoteListItem[]> {
    const term = query.search?.trim()
    let matching = selected
    if (term) {
      const ids = new Set(await this.localStore.searchNoteIds(term))
      // Unlocked plaintext stays in memory. Recheck lock state after the read.
      for (const id of this.matchUnlockedSessions(term)) ids.add(id)
      if (!ids.size) return []
      matching = [...ids]
    }
    const rows = await this.localStore.listNotes(matching)
    const folders = query.folderId === null
      ? new Set((await this.localStore.listFolders()).map(folder => folder.id))
      : null
    const result: NoteListItem[] = []
    for (const row of rows) {
      const session = this.getUnlockedSession(row.id)
      if (term && row.isLocked && !session) continue
      const item = session ? toPlaintextListItem(session.note) : row
      if (query.folderId === undefined || item.parentFolderId === query.folderId ||
        (folders && item.parentFolderId !== null && !folders.has(item.parentFolderId))) {
        result.push(item)
      }
    }
    return result
  }

  private async getVisibleTrashList(): Promise<NoteListItem[]> {
    const notes = await this.localStore.listDeletedNotes()

    return notes.map((note) => {
      const session = this.getUnlockedSession(note.id)
      return session ? toPlaintextListItem(session.note) : note
    })
  }

  private endEditing(noteId: NoteId) {
    this.unlockedSessions.delete(noteId)
    this.noteWrites.closeEditor(noteId)
  }

  private getUnlockedSession(
    noteId: NoteId,
  ): { expiresAt: string; note: PlaintextLocalNote } | null {
    const session = this.unlockedSessions.get(noteId)

    if (!session) {
      return null
    }

    if (Date.parse(session.expiresAt) <= Date.parse(this.clock())) {
      this.endEditing(noteId)
      return null
    }

    return session
  }

  private requireUnlockedSession(
    noteId: NoteId,
    lockedNote: EncryptedLocalNote,
  ): PlaintextLocalNote {
    const session = this.getUnlockedSession(noteId)

    if (!session) {
      throw new Error('Locked notes require an active unlock session before editing.')
    }

    if (session.note.localRevision !== lockedNote.localRevision) {
      throw new Error('Unlocked note session is stale.')
    }

    return session.note
  }

  private storeUnlockedSession(note: PlaintextLocalNote): UnlockedNoteSession {
    const expiresAt = new Date(
      Date.parse(this.clock()) + unlockedSessionDurationMs,
    ).toISOString()
    this.unlockedSessions.set(note.id, {
      expiresAt,
      note,
    })

    return {
      noteId: note.id,
      expiresAt,
    }
  }

  private createLockedPayload(note: PlaintextLocalNote): LockedNotePayload {
    return lockedNotePayloadSchema.parse({
      version: 1,
      title: note.title,
      preview: note.preview,
      document: note.document,
      properties: note.properties ?? { status: 'none', tags: [] },
    })
  }

  private async requireCachedMasterKey(masterKey?: CryptoKey): Promise<CryptoKey> {
    if (masterKey) {
      return masterKey
    }

    const profile = await this.localStore.getCryptoProfile(this.userId)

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

  private async encryptPlaintextNote(
    note: PlaintextLocalNote,
    persistedNote: LocalNote,
    opId: OperationId | null,
    syncStatus: LocalNote['syncStatus'],
    masterKey?: CryptoKey,
  ): Promise<EncryptedLocalNote> {
    const activeMasterKey = await this.requireCachedMasterKey(masterKey)
    const encrypted = await this.cryptoService.encryptNotePayload(
      JSON.stringify(this.createLockedPayload(note)),
      activeMasterKey,
    )

    return encryptedLocalNoteSchema.parse({
      ...persistedNote,
      title: null,
      preview: null,
      isLocked: true,
      document: null,
      encryptedPayload: encrypted.encryptedPayload,
      encryption: encrypted.encryption,
      updatedAt: note.updatedAt,
      deletedAt: note.deletedAt,
      parentFolderId: note.parentFolderId,
      localRevision: note.localRevision,
      remoteRevision: note.remoteRevision,
      baseRemoteRevision: note.baseRemoteRevision,
      syncStatus,
      lastOpId: opId,
    })
  }

  private async decryptEncryptedNote(
    note: EncryptedLocalNote,
    masterKey: CryptoKey,
  ): Promise<PlaintextLocalNote> {
    const payload = lockedNotePayloadSchema.parse(
      JSON.parse(
        await this.cryptoService.decryptNotePayload(
          note.encryptedPayload,
          note.encryption,
          masterKey,
        ),
      ),
    )

    return plaintextLocalNoteSchema.parse({
      ...note,
      title: payload.title,
      preview: payload.preview,
      isLocked: false,
      document: payload.document,
      properties: payload.properties,
      encryptedPayload: null,
      encryption: null,
    })
  }

  /** Ids of unlocked-session notes matching `search`, using in-memory plaintext. */
  private matchUnlockedSessions(search: string): NoteId[] {
    const normalizedSearch = search.toLocaleLowerCase()
    const matched: NoteId[] = []

    for (const noteId of this.unlockedSessions.keys()) {
      const session = this.getUnlockedSession(noteId)

      if (!session) {
        continue
      }

      const { note } = session
      const matches =
        note.title.toLocaleLowerCase().includes(normalizedSearch) ||
        createNoteSearchText(note.document).includes(normalizedSearch) ||
        (note.properties?.tags.some((tag) =>
          tag.toLocaleLowerCase().includes(normalizedSearch),
        ) ??
          false)

      if (matches) {
        matched.push(noteId)
      }
    }

    return matched
  }

  /**
   * A title typed into the title field always wins. Otherwise the title keeps
   * tracking the document's first line only for as long as it still matches
   * what that line would derive — the moment it diverges, a manual title was
   * typed at some point and auto-derivation freezes for good.
   */
  private resolveNoteTitle(
    patch: { title?: string },
    existing: PlaintextLocalNote,
    nextDocument: NoteDocument,
  ): string {
    if (patch.title !== undefined) {
      return patch.title
    }

    if (nextDocument === existing.document) return existing.title

    const wasAutoTitled =
      isUntitled(existing.title) ||
      existing.title === deriveTitleFromDocument(existing.document)

    if (!wasAutoTitled) {
      return existing.title
    }

    return deriveTitleFromDocument(nextDocument) || existing.title
  }

  private async requireFolder(folderId: FolderId): Promise<LocalFolder> {
    const folder = (await this.localStore.listFolders()).find(
      (candidate) => candidate.id === folderId,
    )

    if (!folder) {
      throw new Error(`Folder ${folderId} does not exist.`)
    }

    return folder
  }

  private async requireNote(noteId: NoteId): Promise<LocalNote> {
    const note = await this.localStore.getNote(noteId)

    if (!note) {
      throw new Error(`Note ${noteId} does not exist.`)
    }

    return note
  }

  private async emitAutomationEvent(event: AutomationEvent): Promise<void> {
    await this.automationEvents?.emit(event)
  }

  /** The persisted row is the clock floor, even after a restart or a wall-clock rollback. */
  private nextNoteTime(existing: LocalNote): string {
    const now = Date.parse(this.clock())
    return new Date(Math.max(now, Date.parse(existing.updatedAt) + 1)).toISOString()
  }

  private createOperationId(): OperationId {
    return operationIdSchema.parse(this.idFactory('op'))
  }

  private createOperation(
    type: SyncOperationType,
    note: LocalNote,
    opId: OperationId,
  ): SyncOperation {
    return {
      opId,
      noteId: note.id,
      userId: this.userId,
      deviceId: this.deviceId,
      type,
      payload: mapLocalNoteToSyncPayload(note),
      baseRemoteRevision: note.baseRemoteRevision,
      createdAt: note.updatedAt,
      attemptCount: 0,
      lastError: null,
      status: 'pending',
    }
  }

  /**
   * Every note write changes the note itself and its row in any note list.
   * Callers add `trash`/`folders` when the write also crossed one of those.
   */
  private invalidateNote(
    noteId: NoteId,
    extraTags: readonly LiveQueryTag[] = [],
  ): Promise<void> {
    return this.liveQueries.invalidate(['notes', `note:${noteId}`, ...extraTags])
  }

  /**
   * Every op-producing write goes through here so history retention cannot be
   * forgotten at a new call site.
   */
  private async persistNoteWithOp(note: LocalNote, op: SyncOperation): Promise<void> {
    await this.localStore.putNoteWithOp(note, op)
    await this.pruneNoteHistory(note.id, note.lastOpId)
  }

  /**
   * Thins a note's retained history once enough writes have piled up. Without
   * this the outbox grows by a full note snapshot on every autosave and is
   * never reclaimed in a local-only install, where operations never drain.
   */
  private async pruneNoteHistory(noteId: NoteId, currentOpId: OperationId | null): Promise<void> {
    const writes = (this.writesSincePrune.get(noteId) ?? 0) + 1

    if (writes < this.historyPruneEveryWrites) {
      this.writesSincePrune.set(noteId, writes)
      return
    }

    this.writesSincePrune.set(noteId, 0)
    const ops = await this.localStore.listNoteOpSummaries(noteId)
    const expired = selectExpiredNoteOps(ops, this.clock(), this.historyRetention, currentOpId)

    if (expired.length > 0) {
      await this.localStore.deleteOps(expired)
    }
  }
}

export function createRepositoryNotConfiguredError(): Error {
  return new Error('NoteRepository is not configured yet. Provide a LocalNotesStore.')
}

export function createUnavailableNoteRepository(): NoteRepository {
  const fail = () => Promise.reject(createRepositoryNotConfiguredError())

  const inert = <TValue>(value: TValue) => () => ({
    dispose: () => undefined,
    retain: () => undefined,
    getSnapshot: () => value,
    subscribe: () => () => undefined,
  })

  return {
    liveNote: inert(null),
    liveNoteList: inert([]),
    liveTrashList: inert([]),
    liveFolderTree: inert([]),
    listNoteVersions: () => Promise.resolve([]),
    restoreNoteVersion: fail,
    readBackupData: fail,
    restoreBackupData: fail,
    applyRemoteChange: fail,
    createFolder: fail,
    createNote: fail,
    deleteFolder: fail,
    deleteNote: fail,
    getLastServerRevision: () => Promise.resolve(0),
    getNote: () => Promise.resolve(null),
    countPendingOps: () => Promise.resolve(0),
    countFailedOps: () => Promise.resolve(0),
    retryFailedOps: fail,
    isOpPending: () => Promise.resolve(false),
    getPendingOps: () => Promise.resolve([]),
    lockNote: fail,
    markConflict: fail,
    markOpFailed: fail,
    markOpSynced: fail,
    moveFolder: fail,
    moveNoteToFolder: fail,
    purgeNote: fail,
    renameFolder: fail,
    restoreNote: fail,
    setLastServerRevision: fail,
    unlockNoteForSession: fail,
    openWriteSession: () => ({ update: fail, close: () => undefined }),
    updateNote: fail,
  }
}
