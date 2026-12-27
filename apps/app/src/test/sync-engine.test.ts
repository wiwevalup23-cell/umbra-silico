import { describe, expect, it, vi } from 'vitest'
import type { LiveQuery, NoteRepository } from '@/repository/contracts'
import { mapLocalNoteToSyncPayload } from '@/repository/mappers/local-note-mapper'
import { mapRemoteChangeToLocalNote } from '@/repository/mappers/remote-note-mapper'
import {
  createDraftLocalNote,
  deviceIdSchema,
  documentV1Contract,
  noteIdSchema,
  operationIdSchema,
  userIdSchema,
  type ConflictRecord,
  type LocalNote,
  type NoteDetail,
  type NoteId,
  type NoteListItem,
  type RemoteNoteChange,
  type SyncOperation,
} from '@/shared/contracts'
import { DefaultSyncEngine } from '@/sync'
import type {
  NetworkState,
  NetworkStateMonitor,
  NetworkStateUnsubscribe,
} from '@/sync/network-state'
import type {
  SupabaseRemoteGateway,
  SupabaseRemoteGatewayUnsubscribe,
} from '@/sync/supabase'

const userId = userIdSchema.parse('sync_user')
const localDeviceId = deviceIdSchema.parse('sync_local_device')
const remoteDeviceId = deviceIdSchema.parse('sync_remote_device')
const noteId = noteIdSchema.parse('note_sync_1')
const now = '2026-07-05T13:00:00.000Z'

function createDocument(text: string) {
  return {
    ...documentV1Contract.createEmpty(),
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text }],
        },
      ],
    },
  }
}

function makeNote(
  id: NoteId,
  title: string,
  body: string,
  syncStatus: LocalNote['syncStatus'] = 'dirty',
): LocalNote {
  return {
    ...createDraftLocalNote({
      deviceId: localDeviceId,
      document: createDocument(body),
      id,
      now,
      title,
      userId,
    }),
    lastOpId: operationIdSchema.parse(`op_${id}`),
    localRevision: 1,
    preview: body,
    syncStatus,
  }
}

function makeOperation(note: LocalNote): SyncOperation {
  return {
    attemptCount: 0,
    baseRemoteRevision: note.baseRemoteRevision,
    createdAt: note.updatedAt,
    deviceId: note.deviceId,
    lastError: null,
    noteId: note.id,
    opId: note.lastOpId ?? operationIdSchema.parse(`op_${note.id}`),
    payload: mapLocalNoteToSyncPayload(note),
    status: 'pending',
    type: 'note.update',
    userId: note.userId,
  }
}

function makeRemoteChange(
  note: LocalNote,
  serverRevision: number,
  changedByDeviceId = remoteDeviceId,
): RemoteNoteChange {
  return {
    changedByDeviceId,
    noteId: note.id,
    payload: mapLocalNoteToSyncPayload(note),
    serverRevision,
  }
}

function toListItem(note: LocalNote): NoteListItem {
  return {
    id: note.id,
    isLocked: note.isLocked,
    parentFolderId: note.parentFolderId,
    preview: note.preview ?? '',
    syncStatus: note.syncStatus,
    title: note.isLocked ? 'Locked note' : note.title,
    updatedAt: note.updatedAt,
  }
}

function createStaticLiveQuery<TValue>(value: TValue): LiveQuery<TValue> {
  return {
    dispose: () => undefined,
    retain: () => undefined,
    getSnapshot: () => value,
    subscribe: () => () => undefined,
  }
}

async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown = null

  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      assertion()
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    }
  }

  throw lastError
}

class ManualNetworkStateMonitor implements NetworkStateMonitor {
  private readonly listeners = new Set<(state: NetworkState) => void>()
  private state: NetworkState

  constructor(state: NetworkState) {
    this.state = state
  }

  getState(): NetworkState {
    return this.state
  }

  setState(state: NetworkState): void {
    this.state = state

    for (const listener of this.listeners) {
      listener(state)
    }
  }

  subscribe(listener: (state: NetworkState) => void): NetworkStateUnsubscribe {
    this.listeners.add(listener)

    return () => {
      this.listeners.delete(listener)
    }
  }
}

class MemoryNoteRepository implements NoteRepository {
  // Version history is exercised elsewhere; the sync engine never reads it.
  readonly readBackupData = async () => ({ cryptoProfile: null, folders: [], notes: [] })
  readonly restoreBackupData = async () => ({
    cryptoProfileRestored: false,
    foldersAdded: 0,
    foldersSkipped: 0,
    notesAdded: 0,
    notesSkipped: 0,
  })
  readonly listNoteVersions = async () => []
  readonly restoreNoteVersion = async () => undefined
  readonly appliedChanges: RemoteNoteChange[] = []
  readonly conflicts: ConflictRecord[] = []
  readonly conflictCopies: LocalNote[] = []
  readonly failedOps: string[] = []
  private lastServerRevision = 0
  private readonly notes = new Map<NoteId, LocalNote>()
  private readonly operations: SyncOperation[] = []

  constructor(notes: LocalNote[] = [], operations: SyncOperation[] = []) {
    for (const note of notes) {
      this.notes.set(note.id, note)
    }

    this.operations.push(...operations)
  }

  liveNoteList(): LiveQuery<NoteListItem[]> {
    return createStaticLiveQuery([...this.notes.values()].map(toListItem))
  }

  liveTrashList(): LiveQuery<NoteListItem[]> {
    return createStaticLiveQuery([])
  }

  liveFolderTree() {
    return createStaticLiveQuery([])
  }

  liveNote(noteId: NoteId): LiveQuery<NoteDetail | null> {
    return createStaticLiveQuery(this.notes.get(noteId) ?? null)
  }

  async getNote(id: NoteId): Promise<NoteDetail | null> {
    return this.notes.get(id) ?? null
  }

  async createNote(): Promise<NoteId> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async createFolder(): Promise<never> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async deleteFolder(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async moveFolder(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async moveNoteToFolder(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async renameFolder(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  openWriteSession(): never {
    throw new Error('Not implemented in sync engine tests.')
  }

  async updateNote(): Promise<number> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async deleteNote(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async purgeNote(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async restoreNote(): Promise<void> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async lockNote(): Promise<{ recoveryKey: string | null }> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async unlockNoteForSession(): Promise<never> {
    throw new Error('Not implemented in sync engine tests.')
  }

  async countPendingOps(): Promise<number> {
    return this.operations.filter((operation) => operation.status === 'pending').length
  }

  async countFailedOps() {
    return this.operations.filter((op) => op.status === 'failed').length
  }

  async retryFailedOps() {
    for (const op of this.operations) {
      if (op.status !== 'failed') continue
      op.status = 'pending'
      op.attemptCount = 0
      op.lastError = null
    }
  }

  async isOpPending(id: NoteId, opId: string) {
    return this.operations.some((op) => op.noteId === id && op.opId === opId && op.status === 'pending')
  }

  async getPendingOps(limit: number): Promise<SyncOperation[]> {
    const blocked = new Set(this.operations.filter((op) => op.status === 'failed').map((op) => op.noteId))
    return this.operations.filter((op) => op.status === 'pending' && !blocked.has(op.noteId)).slice(0, limit)
  }

  async getLastServerRevision(): Promise<number> {
    return this.lastServerRevision
  }

  async markOpSynced(opId: string, remoteRevision: number, id: NoteId) {
    const operation = this.operations.find((op) => op.opId === opId && op.noteId === id)
    if (!operation) return false
    operation.status = 'synced'
    const note = this.notes.get(id)
    if (note?.lastOpId === opId && note.syncStatus !== 'conflict' &&
      remoteRevision > (note.remoteRevision ?? 0)) {
      this.notes.set(id, { ...note, syncStatus: 'synced', remoteRevision, baseRemoteRevision: remoteRevision })
    }
    return true
  }

  async markOpFailed(opId: string, error: string): Promise<void> {
    const operation = this.operations.find((candidate) => candidate.opId === opId)

    if (operation) {
      operation.status = 'failed'
      operation.lastError = error
      operation.attemptCount += 1
    }

    this.failedOps.push(opId)
  }

  async setLastServerRevision(remoteRevision: number): Promise<void> {
    this.lastServerRevision = Math.max(this.lastServerRevision, remoteRevision)
  }

  async applyRemoteChange(change: RemoteNoteChange) {
    this.appliedChanges.push(change)
    this.notes.set(change.noteId, mapRemoteChangeToLocalNote(change))
    return true
  }

  async markConflict(
    noteId: NoteId,
    conflict: ConflictRecord,
    remoteChange?: RemoteNoteChange,
  ): Promise<boolean> {
    const note = this.notes.get(noteId)

    if (note) {
      this.notes.set(noteId, {
        ...note,
        syncStatus: 'conflict',
      })
    }

    if (remoteChange) {
      const remoteNote = mapRemoteChangeToLocalNote(remoteChange)
      const copyId = noteIdSchema.parse(
        `note_conflict_copy_${this.conflictCopies.length + 1}`,
      )
      const conflictCopy: LocalNote = remoteNote.isLocked
        ? {
            ...remoteNote,
            id: copyId,
            deviceId: localDeviceId,
            localRevision: 0,
            remoteRevision: null,
            baseRemoteRevision: null,
            syncStatus: 'synced',
            lastOpId: null,
          }
        : {
            ...remoteNote,
            id: copyId,
            deviceId: localDeviceId,
            localRevision: 0,
            remoteRevision: null,
            baseRemoteRevision: null,
            syncStatus: 'synced',
            lastOpId: null,
            title: `${remoteNote.title} (Conflict copy)`,
          }

      this.notes.set(conflictCopy.id, conflictCopy)
      this.conflictCopies.push(conflictCopy)
    }

    this.conflicts.push(conflict)
    return true
  }
}

class FakeRemoteGateway implements SupabaseRemoteGateway {
  readonly pushedOperations: SyncOperation[] = []
  pullRequests: Array<{ limit?: number; serverRevision: number }> = []
  pushFailuresRemaining = 0
  pushRevision = 10
  private readonly listeners = new Set<(change: RemoteNoteChange) => void>()
  private readonly remoteChanges: RemoteNoteChange[]

  constructor(remoteChanges: RemoteNoteChange[] = []) {
    this.remoteChanges = remoteChanges
  }

  async pullSince(serverRevision: number, limit?: number): Promise<RemoteNoteChange[]> {
    this.pullRequests.push({ limit, serverRevision })
    return this.remoteChanges.filter((change) => change.serverRevision > serverRevision)
  }

  async pushOperation(operation: SyncOperation): Promise<number> {
    this.pushedOperations.push(operation)

    if (this.pushFailuresRemaining > 0) {
      this.pushFailuresRemaining -= 1
      throw new Error('temporary remote failure')
    }

    return this.pushRevision
  }

  subscribeToChanges(
    onChange: (change: RemoteNoteChange) => void,
  ): SupabaseRemoteGatewayUnsubscribe {
    this.listeners.add(onChange)

    return () => {
      this.listeners.delete(onChange)
    }
  }

  emit(change: RemoteNoteChange): void {
    for (const listener of this.listeners) {
      listener(change)
    }
  }

  listenerCount(): number {
    return this.listeners.size
  }
}

describe('DefaultSyncEngine', () => {
  function queueFixture(size: number) {
    const note = makeNote(noteId, 'Draft', 'Queue')
    const operations = Array.from({ length: size }, (_, i) => ({
      ...makeOperation(note), opId: operationIdSchema.parse('op_' + i),
    }))
    const repository = new MemoryNoteRepository([note], operations)
    const gateway = new FakeRemoteGateway()
    const network = new ManualNetworkStateMonitor('online')
    const engine = new DefaultSyncEngine({
      networkState: network,
      noteRepository: repository,
      remoteGateway: gateway,
      sleep: async () => undefined,
    })
    return { engine, gateway, network, repository, operations }
  }

  it.each([0, 50, 51, 1001])('drains %i operations in one cycle of bounded batches', async (size) => {
    const { engine, gateway, repository, operations } = queueFixture(size)
    const read = vi.spyOn(repository, 'getPendingOps')
    await engine.start()
    await engine.whenSettled()
    expect(gateway.pullRequests).toHaveLength(1)
    expect(gateway.pushedOperations.map((op) => op.opId)).toEqual(operations.map((op) => op.opId))
    expect(read).toHaveBeenCalledTimes(Math.ceil(size / 50))
    expect(read.mock.calls.every(([limit]) => limit === 50)).toBe(true)
    expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    await engine.stop()
  })

  it('stops a stalled outbox without replaying the first batch', async () => {
    const { engine, gateway, repository } = queueFixture(51)
    vi.spyOn(repository, 'markOpSynced').mockResolvedValue(false)
    await engine.start()
    await waitFor(() => expect(engine.getStatus().status).toBe('error'))
    expect(gateway.pushedOperations).toHaveLength(50)
    expect(engine.getStatus().pendingOperations).toBe(51)
    expect(engine.getStatus().lastError).toMatch(/progress/i)
    await engine.stop()
  })

  it('does not retry an operation already confirmed over realtime', async () => {
    const { engine, gateway, repository } = queueFixture(1)
    const push = vi.spyOn(gateway, 'pushOperation').mockImplementation(async (op) => {
      await repository.markOpSynced(op.opId, 20, op.noteId)
      throw new Error('HTTP response lost')
    })
    await engine.start()
    await engine.whenSettled()
    expect(push).toHaveBeenCalledTimes(1)
    expect(repository.failedOps).toEqual([])
    expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    await engine.stop()
  })

  it('waits for a reconnected cycle coalesced behind an earlier request', async () => {
    const { engine, gateway, network } = queueFixture(1)
    let finish!: (revision: number) => void
    const delay = new Promise<number>((resolve) => { finish = resolve })
    const push = vi.spyOn(gateway, 'pushOperation').mockReturnValueOnce(delay)
    await engine.start()
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    network.setState('offline')
    network.setState('online')
    engine.requestSync('manual')
    let complete = false
    const done = engine.whenSettled().then(() => { complete = true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(complete).toBe(false)
    finish(20)
    await done
    expect(gateway.pullRequests).toHaveLength(1)
    expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    await engine.stop()
  })

  it('pulls every page in order and stops a repeated page', async () => {
    const { network, gateway, repository } = queueFixture(0)
    const peer = makeNote(noteId, 'Peer', 'Body', 'synced')
    const page = [makeRemoteChange(peer, 8), makeRemoteChange(peer, 9)]
    const pull = vi.spyOn(gateway, 'pullSince').mockResolvedValueOnce(page)
      .mockResolvedValueOnce([makeRemoteChange(peer, 10)])
    const engine = new DefaultSyncEngine({
      networkState: network, noteRepository: repository, remoteGateway: gateway, pullLimit: 2,
    })
    await engine.start()
    await engine.whenSettled()
    expect(pull.mock.calls).toEqual([[0, 2], [9, 2]])
    expect(await repository.getLastServerRevision()).toBe(10)
    pull.mockResolvedValue(page)
    engine.requestSync('manual')
    await engine.whenSettled()
    expect(engine.getStatus()).toMatchObject({ status: 'error' })
    expect(await repository.getLastServerRevision()).toBe(10)
    expect(pull).toHaveBeenCalledTimes(3)
    await engine.stop()
  })

  it('retains a manual retry coalesced with a later automatic sync and accepts a missed ACK', async () => {
    const { engine, gateway, repository, operations } = queueFixture(1)
    const [op] = operations
    gateway.pushFailuresRemaining = 3
    await engine.start()
    await engine.whenSettled()
    expect(gateway.pushedOperations).toHaveLength(3)
    engine.requestSync('outbox-change')
    engine.requestSync('manual')
    engine.requestSync('outbox-change')
    await engine.whenSettled()
    expect(gateway.pushedOperations).toHaveLength(4)
    expect(engine.getStatus()).toMatchObject({ pendingOperations: 0, status: 'idle' })

    op.status = 'pending'
    await repository.markOpFailed(op.opId, 'response lost')
    const note = (await repository.getNote(op.noteId))!
    vi.spyOn(gateway, 'pullSince').mockResolvedValueOnce([
      makeRemoteChange({ ...note, lastOpId: op.opId }, 50),
    ])
    engine.requestSync('manual')
    await engine.whenSettled()
    expect(gateway.pushedOperations).toHaveLength(4)
    expect(engine.getStatus()).toMatchObject({ pendingOperations: 0, status: 'idle' })
    await engine.stop()
  })

  it('halts on a permanent failure and leaves later operations pending', async () => {
    const { engine, gateway, repository } = queueFixture(51)
    gateway.pushFailuresRemaining = 3
    await engine.start()
    await waitFor(() => expect(engine.getStatus().status).toBe('error'))
    expect(repository.failedOps).toEqual(['op_0'])
    expect(gateway.pushedOperations).toHaveLength(3)
    // The failed operation is still unsent, alongside the 50 pending rows.
    expect(await repository.countPendingOps()).toBe(50)
    expect(engine.getStatus().pendingOperations).toBe(51)
    expect(gateway.pullRequests).toHaveLength(0)
    await engine.stop()
  })

  it.each(['stop', 'offline'])('halts mid-batch on %s and resumes after reconnect', async (action) => {
    const { engine, gateway, network } = queueFixture(51)
    let finish!: (revision: number) => void
    const delayed = new Promise<number>((resolve) => { finish = resolve })
    const push = vi.spyOn(gateway, 'pushOperation').mockReturnValueOnce(delayed)
    await engine.start()
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    if (action === 'stop') await engine.stop()
    else network.setState('offline')
    finish(10)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(push).toHaveBeenCalledTimes(1)
    expect(gateway.pullRequests).toHaveLength(0)
    expect(engine.getStatus().status).toBe(action === 'stop' ? 'idle' : 'offline')
    if (action === 'stop') await engine.start()
    else network.setState('online')
    await waitFor(() => expect(gateway.pullRequests).toHaveLength(1))
    expect(push).toHaveBeenCalledTimes(51)
    expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingOperations: 0 })
    await engine.stop()
  })

  it('leaves an interrupted retry pending while offline', async () => {
    const { gateway, network, repository } = queueFixture(1)
    gateway.pushFailuresRemaining = 3
    const engine = new DefaultSyncEngine({
      networkState: network, noteRepository: repository, remoteGateway: gateway,
      sleep: async () => { network.setState('offline') },
    })
    await engine.start()
    await waitFor(() => expect(gateway.pushedOperations.length).toBeGreaterThan(0))
    expect(gateway.pushedOperations).toHaveLength(1)
    expect(repository.failedOps).toEqual([])
    expect(engine.getStatus()).toMatchObject({ status: 'offline', pendingOperations: 1 })
    await engine.stop()
  })

  it('discards an older rejected offline count after a newer result', async () => {
    const { engine, network, repository } = queueFixture(0)
    network.setState('offline')
    await engine.start()
    let fail!: (error: Error) => void
    const earlier = new Promise<number>((_, reject) => { fail = reject })
    vi.spyOn(repository, 'countPendingOps').mockReturnValueOnce(earlier).mockResolvedValueOnce(7)
    engine.requestSync('outbox-change')
    engine.requestSync('manual')
    await waitFor(() => expect(engine.getStatus().pendingOperations).toBe(7))
    fail(new Error('stale count'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(engine.getStatus()).toMatchObject({ status: 'offline', pendingOperations: 7, lastError: null })
    await engine.stop()
  })

  it.each([0, 51, 1001])('reports %i pending operations plus failures without loading a batch', async (size) => {
    const note = makeNote(noteId, 'Draft', 'Test')
    const operations = Array.from({ length: size + 2 }, (_, i) => ({
      ...makeOperation(note),
      opId: operationIdSchema.parse('op_' + i),
    }))
    operations[0].status = 'synced'
    operations[1].status = 'failed'
    const repository = new MemoryNoteRepository([note], operations)
    const readBatch = vi.spyOn(repository, 'getPendingOps')
    const engine = new DefaultSyncEngine({
      networkState: new ManualNetworkStateMonitor('offline'),
      noteRepository: repository,
      remoteGateway: new FakeRemoteGateway(),
      outboxLimit: 50,
    })
    await engine.start()
    expect(await repository.countPendingOps()).toBe(size)
    expect(engine.getStatus().pendingOperations).toBe(size + 1)
    operations[0].status = 'pending'
    engine.requestSync('outbox-change')
    await waitFor(() => expect(engine.getStatus().pendingOperations).toBe(size + 2))
    operations[0].status = 'syncing'
    engine.requestSync('manual')
    await waitFor(() => expect(engine.getStatus().pendingOperations).toBe(size + 1))
    expect(engine.getStatus().status).toBe('offline')
    await engine.stop()
    expect(readBatch).not.toHaveBeenCalled()
  })

  it('ignores an offline count that finishes after a newer refresh', async () => {
    const repository = new MemoryNoteRepository()
    const engine = new DefaultSyncEngine({
      networkState: new ManualNetworkStateMonitor('offline'),
      noteRepository: repository,
      remoteGateway: new FakeRemoteGateway(),
    })
    await engine.start()
    let finish!: (count: number) => void
    const older = new Promise<number>((resolve) => { finish = resolve })
    vi.spyOn(repository, 'countPendingOps').mockReturnValueOnce(older).mockResolvedValueOnce(2)
    engine.requestSync('outbox-change')
    engine.requestSync('manual')
    await waitFor(() => expect(engine.getStatus().pendingOperations).toBe(2))
    finish(1)
    await older
    expect(engine.getStatus().pendingOperations).toBe(2)
    await engine.stop()
  })

  it('sleeps offline, then pushes durable outbox operations after reconnect', async () => {
    const note = makeNote(noteId, 'Offline draft', 'Local text')
    const operation = makeOperation(note)
    const repository = new MemoryNoteRepository([note], [operation])
    const readBatch = vi.spyOn(repository, 'getPendingOps')
    const remoteGateway = new FakeRemoteGateway()
    const networkState = new ManualNetworkStateMonitor('offline')
    const engine = new DefaultSyncEngine({
      clock: () => now,
      networkState,
      noteRepository: repository,
      remoteGateway,
      sleep: async () => undefined,
    })

    await engine.start()

    expect(engine.getStatus()).toMatchObject({
      pendingOperations: 1,
      status: 'offline',
    })
    expect(remoteGateway.pushedOperations).toEqual([])

    networkState.setState('online')

    await waitFor(() => {
      expect(remoteGateway.pushedOperations).toHaveLength(1)
      expect(engine.getStatus()).toMatchObject({
        pendingOperations: 0,
        status: 'idle',
      })
    })

    expect((await repository.getNote(note.id))?.syncStatus).toBe('synced')
    expect((await repository.getNote(note.id))?.remoteRevision).toBe(10)
    expect(remoteGateway.pullRequests[0].serverRevision).toBe(0)
    expect(await repository.getLastServerRevision()).toBe(0)
    await engine.stop()
    expect(readBatch).toHaveBeenCalledExactlyOnceWith(50)
  })

  it('retries outbox pushes with injected backoff before marking success', async () => {
    const note = makeNote(noteId, 'Retry draft', 'Retry body')
    const repository = new MemoryNoteRepository([note], [makeOperation(note)])
    const remoteGateway = new FakeRemoteGateway()
    const networkState = new ManualNetworkStateMonitor('online')
    const sleeps: number[] = []
    remoteGateway.pushFailuresRemaining = 2
    const engine = new DefaultSyncEngine({
      networkState,
      noteRepository: repository,
      remoteGateway,
      retryPolicy: {
        baseDelayMs: 100,
        maxAttempts: 3,
      },
      sleep: async (durationMs) => {
        sleeps.push(durationMs)
      },
    })

    await engine.start()

    await waitFor(() => {
      expect(remoteGateway.pushedOperations).toHaveLength(3)
      expect(engine.getStatus().status).toBe('idle')
    })

    expect(sleeps).toEqual([100, 200])
    expect(repository.failedOps).toEqual([])
    await engine.stop()
  })

  it('pulls remote changes through Repository and advances the server revision', async () => {
    const remoteNote = makeNote(noteId, 'Remote draft', 'Remote body', 'synced')
    const remoteGateway = new FakeRemoteGateway([makeRemoteChange(remoteNote, 22)])
    const repository = new MemoryNoteRepository()
    const engine = new DefaultSyncEngine({
      clock: () => now,
      networkState: new ManualNetworkStateMonitor('online'),
      noteRepository: repository,
      remoteGateway,
      sleep: async () => undefined,
    })

    await engine.start()

    await waitFor(() => {
      expect(repository.appliedChanges).toHaveLength(1)
      expect(engine.getStatus().status).toBe('idle')
    })

    expect((await repository.getNote(noteId))?.syncStatus).toBe('synced')
    expect(await repository.getLastServerRevision()).toBe(22)
    await engine.stop()
  })

  it('preserves local dirty text as a conflict instead of applying remote overwrite', async () => {
    const localNote = makeNote(noteId, 'Local draft', 'Keep this local text')
    const remoteNote = {
      ...makeNote(noteId, 'Remote draft', 'Remote overwrite', 'synced'),
      deviceId: remoteDeviceId,
      lastOpId: operationIdSchema.parse('op_remote_conflict'),
    }
    const repository = new MemoryNoteRepository([localNote])
    const remoteGateway = new FakeRemoteGateway([
      makeRemoteChange(remoteNote, 31, remoteDeviceId),
    ])
    const engine = new DefaultSyncEngine({
      clock: () => now,
      networkState: new ManualNetworkStateMonitor('online'),
      noteRepository: repository,
      remoteGateway,
      sleep: async () => undefined,
    })

    await engine.start()

    await waitFor(() => {
      expect(repository.conflicts).toHaveLength(1)
      expect(engine.getStatus().status).toBe('conflict')
    })

    const preservedNote = await repository.getNote(noteId)
    expect(preservedNote?.syncStatus).toBe('conflict')
    expect(preservedNote && !preservedNote.isLocked ? preservedNote.preview : '').toBe(
      'Keep this local text',
    )
    expect(repository.conflictCopies).toHaveLength(1)
    expect(repository.conflictCopies[0]).toMatchObject({
      preview: 'Remote overwrite',
      syncStatus: 'synced',
      title: 'Remote draft (Conflict copy)',
    })
    expect(repository.appliedChanges).toEqual([])
    expect(await repository.getLastServerRevision()).toBe(31)
    await engine.stop()
  })

  it('applies realtime changes through the same remote-change path', async () => {
    const repository = new MemoryNoteRepository()
    const remoteGateway = new FakeRemoteGateway()
    const engine = new DefaultSyncEngine({
      clock: () => now,
      networkState: new ManualNetworkStateMonitor('online'),
      noteRepository: repository,
      remoteGateway,
      sleep: async () => undefined,
    })
    const remoteNote = makeNote(noteId, 'Realtime draft', 'Realtime body', 'synced')

    await engine.start()
    expect(remoteGateway.listenerCount()).toBe(1)

    remoteGateway.emit(makeRemoteChange(remoteNote, 44))

    await waitFor(() => {
      expect(repository.appliedChanges).toHaveLength(1)
      expect(engine.getStatus()).toMatchObject({
        status: 'idle',
      })
    })

    expect((await repository.getNote(noteId))?.syncStatus).toBe('synced')
    expect((await repository.getNote(noteId))?.remoteRevision).toBe(44)
    expect(await repository.getLastServerRevision()).toBe(0)
    await engine.stop()
    expect(remoteGateway.listenerCount()).toBe(0)
  })
})
