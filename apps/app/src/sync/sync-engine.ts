import type { NoteRepository } from '@/repository/contracts'
import {
  type SyncReason,
  type SyncStatusSnapshot,
  syncStatusSnapshotSchema,
} from '@/shared/contracts'
import {
  processOutbox,
  type RetryPolicy,
  type SyncSleep,
} from '@/sync/outbox-processor'
import { applyRemoteChange, pullRemoteChanges } from '@/sync/remote-pull'
import {
  createRealtimeListener,
  type RealtimeListener,
} from '@/sync/realtime-listener'
import {
  createBrowserNetworkStateMonitor,
  type NetworkState,
  type NetworkStateMonitor,
  type NetworkStateUnsubscribe,
} from '@/sync/network-state'
import type { SupabaseRemoteGateway } from '@/sync/supabase'

export type SyncEngineUnsubscribe = () => void

export interface SyncEngine {
  start(): Promise<void>
  stop(): Promise<void>
  requestSync(reason: SyncReason): void
  /** Wait for the requested cycle and any request coalesced into it. */
  whenSettled(): Promise<void>
  getStatus(): SyncStatusSnapshot
  subscribe(listener: (status: SyncStatusSnapshot) => void): SyncEngineUnsubscribe
}

export type SyncEngineDependencies = {
  clock?: () => string
  noteRepository: NoteRepository
  outboxLimit?: number
  pullLimit?: number
  realtimeListener?: RealtimeListener
  remoteGateway: SupabaseRemoteGateway
  retryPolicy?: Partial<RetryPolicy>
  sleep?: SyncSleep
  networkState?: NetworkStateMonitor
}

const defaultClock = () => new Date().toISOString()

function isOnline(state: NetworkState): boolean {
  return state === 'online' || state === 'unknown'
}

function errorToString(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class DefaultSyncEngine implements SyncEngine {
  private readonly clock: () => string
  private readonly listeners = new Set<(status: SyncStatusSnapshot) => void>()
  private readonly networkState: NetworkStateMonitor
  private readonly noteRepository: NoteRepository
  private readonly outboxLimit: number
  private readonly pullLimit: number
  private readonly realtimeListener: RealtimeListener
  private readonly remoteGateway: SupabaseRemoteGateway
  private readonly retryPolicy?: Partial<RetryPolicy>
  private readonly sleep?: SyncSleep
  private networkUnsubscribe: NetworkStateUnsubscribe | null = null
  private pendingSyncReason: SyncReason | null = null
  private pendingCountRequest = 0
  private generation = 0
  private onlineRequest: Promise<void> = Promise.resolve()
  private offlineRequest: Promise<void> = Promise.resolve()
  private realtimeUnsubscribe: SyncEngineUnsubscribe | null = null
  private running = false
  private syncing = false
  private status: SyncStatusSnapshot = syncStatusSnapshotSchema.parse({
    lastError: null,
    lastSyncedAt: null,
    pendingOperations: 0,
    status: 'idle',
  })

  constructor(dependencies: SyncEngineDependencies) {
    this.clock = dependencies.clock ?? defaultClock
    this.networkState = dependencies.networkState ?? createBrowserNetworkStateMonitor()
    this.noteRepository = dependencies.noteRepository
    this.outboxLimit = dependencies.outboxLimit ?? 50
    this.pullLimit = dependencies.pullLimit ?? 500
    this.remoteGateway = dependencies.remoteGateway
    this.realtimeListener =
      dependencies.realtimeListener ??
      createRealtimeListener({ remoteGateway: dependencies.remoteGateway })
    this.retryPolicy = dependencies.retryPolicy
    this.sleep = dependencies.sleep
  }

  async start(): Promise<void> {
    if (this.running) {
      return
    }

    this.running = true
    const generation = ++this.generation
    this.networkUnsubscribe = this.networkState.subscribe((state) => this.handleNetworkChange(state))

    try {
      await this.refreshPendingOperations()
      if (generation !== this.generation) return
      this.ensureRealtimeSubscription()
      if (isOnline(this.networkState.getState())) this.requestSync('startup')
      else this.setStatus({ lastError: null, status: 'offline' })
    } catch (error) {
      if (generation === this.generation) {
        this.setStatus({ lastError: errorToString(error), status: 'error' })
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false
    this.generation++
    this.pendingCountRequest++
    this.pendingSyncReason = null
    this.networkUnsubscribe?.()
    this.networkUnsubscribe = null
    this.realtimeUnsubscribe?.()
    this.realtimeUnsubscribe = null
    this.setStatus({ lastError: null, status: 'idle' })
  }

  requestSync(reason: SyncReason): void {
    if (!this.running) return
    if (!isOnline(this.networkState.getState())) {
      this.offlineRequest = this.refreshOffline()
    } else if (this.syncing) {
      // A later background refresh must not consume an explicit retry.
      if (this.pendingSyncReason !== 'manual') this.pendingSyncReason = reason
    } else {
      this.onlineRequest = this.runSync(reason)
    }
  }

  async whenSettled(): Promise<void> {
    const current = () => isOnline(this.networkState.getState()) ? this.onlineRequest : this.offlineRequest
    let request: Promise<void>
    do {
      request = current()
      await request
    } while (this.running && request !== current())
  }

  private async refreshOffline(): Promise<void> {
    this.setStatus({ status: 'offline', lastError: null })
    try {
      await this.refreshPendingOperations()
    } catch (error) {
      if (this.running && !isOnline(this.networkState.getState())) {
        this.setStatus({ lastError: errorToString(error) })
      }
    }
  }

  getStatus(): SyncStatusSnapshot {
    return this.status
  }

  subscribe(listener: (status: SyncStatusSnapshot) => void): SyncEngineUnsubscribe {
    this.listeners.add(listener)
    listener(this.status)

    return () => {
      this.listeners.delete(listener)
    }
  }

  private handleNetworkChange(state: NetworkState): void {
    if (!this.running) return
    this.generation++
    this.pendingCountRequest++
    if (!isOnline(state)) {
      this.pendingSyncReason = null
      this.realtimeUnsubscribe?.()
      this.realtimeUnsubscribe = null
      this.offlineRequest = this.refreshOffline()
      return
    }
    this.ensureRealtimeSubscription()
    this.requestSync('network-online')
  }

  private ensureRealtimeSubscription(): void {
    if (this.realtimeUnsubscribe || !this.running || !isOnline(this.networkState.getState())) {
      return
    }

    this.realtimeUnsubscribe = this.realtimeListener.subscribe((change) => {
      void this.handleRealtimeChange(change)
    })
  }

  private async handleRealtimeChange(
    change: Parameters<RealtimeListener['subscribe']>[0] extends (
      value: infer TValue,
    ) => void
      ? TValue
      : never,
  ): Promise<void> {
    if (!this.running || !isOnline(this.networkState.getState())) {
      return
    }

    const generation = this.generation
    try {
      const result = await applyRemoteChange({
        change,
        clock: this.clock,
        noteRepository: this.noteRepository,
      })
      if (generation !== this.generation) return
      await this.refreshPendingOperations()
      if (generation !== this.generation) return
      if (result === 'conflict') {
        this.setStatus({ lastError: null, status: 'conflict' })
      } else if (!this.syncing && result === 'applied' && !this.status.pendingOperations) {
        this.setStatus({ lastError: null, lastSyncedAt: this.clock(), status: 'idle' })
      }
    } catch (error) {
      if (generation === this.generation) {
        this.setStatus({ lastError: errorToString(error), status: 'error' })
      }
    }
  }

  private async pullPages(active: () => boolean): Promise<number> {
    let sinceRevision = await this.noteRepository.getLastServerRevision()
    let conflicts = 0
    while (active()) {
      const page = await pullRemoteChanges({
        clock: this.clock,
        limit: this.pullLimit,
        noteRepository: this.noteRepository,
        remoteGateway: this.remoteGateway,
        sinceRevision,
        shouldContinue: active,
      })
      if (!active()) return conflicts
      conflicts += page.conflicts
      if (page.changes.length < this.pullLimit) break
      if (page.nextRevision === null || page.nextRevision <= sinceRevision) {
        throw new Error('Remote pull made no progress.')
      }
      sinceRevision = page.nextRevision
    }
    return conflicts
  }

  private async runSync(reason: SyncReason): Promise<void> {
    const generation = this.generation
    const active = () => this.running && generation === this.generation &&
      isOnline(this.networkState.getState())

    this.syncing = true
    this.setStatus({ lastError: null, status: 'syncing' })
    try {
      let conflicts = 0
      const initial = await this.refreshPendingOperations()
      let pending = initial.pending
      if (active() && initial.failed) {
        // A missed ACK or peer lock can obsolete the failed plaintext. Pull
        // before retrying it, and never push a later revision past a failure.
        conflicts = await this.pullPages(active)
        if (!active()) return
        if (reason === 'manual') await this.noteRepository.retryFailedOps()
        if (!active()) return
        pending = (await this.refreshPendingOperations()).pending
      }
      let held = false
      while (active() && pending > 0) {
        const batch = await processOutbox({
          limit: this.outboxLimit,
          noteRepository: this.noteRepository,
          remoteGateway: this.remoteGateway,
          retryPolicy: this.retryPolicy,
          sleep: this.sleep,
          shouldContinue: active,
        })
        if (!active()) return
        const { pending: remaining } = await this.refreshPendingOperations()
        if (batch.failed.length) throw new Error(`${batch.failed.length} outbox operation(s) failed.`)
        if (!batch.pushed.length && remaining >= pending) {
          // Only held or dependent edits remain. Keep pulling peer changes.
          held = true
          break
        }
        if (remaining > 0 && remaining >= pending) {
          // A concurrent local save schedules another pass and can replace
          // the rows we just sent. Otherwise stop instead of spinning.
          if (this.pendingSyncReason === 'outbox-change') return
          throw new Error('Outbox made no progress.')
        }
        pending = remaining
      }

      if (!active()) return
      conflicts += await this.pullPages(active)
      if (!active()) return
      const final = await this.refreshPendingOperations()
      if (final.failed) throw new Error('Unsent operations need a manual retry.')
      if (active()) {
        this.setStatus({
          lastError: null,
          lastSyncedAt: this.clock(),
          status: conflicts || (held && final.pending) || this.status.status === 'conflict'
            ? 'conflict' : 'idle',
        })
      }
    } catch (error) {
      if (active()) this.setStatus({ lastError: errorToString(error), status: 'error' })
    } finally {
      this.syncing = false
      if (this.pendingSyncReason) {
        const nextReason = this.pendingSyncReason
        this.pendingSyncReason = null
        this.requestSync(nextReason)
      } else if (this.running && !isOnline(this.networkState.getState())) {
        // The last in-flight operation may have been acknowledged after disconnect.
        this.offlineRequest = this.refreshOffline()
      }
    }
  }

  private async refreshPendingOperations() {
    const request = ++this.pendingCountRequest
    try {
      const [pending, failed] = await Promise.all([
        this.noteRepository.countPendingOps(), this.noteRepository.countFailedOps(),
      ])
      if (request === this.pendingCountRequest) this.setStatus({ pendingOperations: pending + failed })
      return { pending, failed }
    } catch (error) {
      if (request === this.pendingCountRequest) throw error
      return { pending: this.status.pendingOperations, failed: 0 }
    }
  }

  private setStatus(patch: Partial<SyncStatusSnapshot>): void {
    this.status = syncStatusSnapshotSchema.parse({
      ...this.status,
      ...patch,
    })

    for (const listener of this.listeners) {
      listener(this.status)
    }
  }
}

export function createSyncEngine(dependencies: SyncEngineDependencies): SyncEngine {
  return new DefaultSyncEngine(dependencies)
}
