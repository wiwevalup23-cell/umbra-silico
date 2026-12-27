import type { LocalNotesStore, NoteAcknowledgement } from '@/local-store/contracts'
import { createDexieDatabase, type SiliconDexieDatabase } from '@/local-store/dexie/dexie-db'
import {
  assertOperation,
  automationEventToRow,
  cryptoProfileToRow,
  folderToRow,
  noteToRow,
  operationToRow,
  orderedOperations,
  rowToAutomationEvent,
  rowToCryptoProfile,
  rowToFolder,
  rowToListItem,
  rowToNote,
  rowMatchesSearch,
} from '@/local-store/serialization'
import type {
  AutomationEventId,
  AutomationEventRecord,
  FolderId,
  LocalCryptoProfile,
  LocalFolder,
  LocalNote,
  NoteId,
  SyncOperation,
} from '@/shared/contracts'

export type DexieNotesStoreOptions = {
  databaseName?: string
  database?: SiliconDexieDatabase
}

export class DexieNotesStore implements LocalNotesStore {
  readonly db: SiliconDexieDatabase

  constructor(options: DexieNotesStoreOptions = {}) {
    this.db = options.database ?? createDexieDatabase(options.databaseName)
  }

  async listAllNotes() {
    const rows = await this.db.notes.toArray()

    return rows
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(rowToNote)
  }

  async listNotes() {
    const rows = (await this.db.notes.toArray())
      .filter((row) => row.deletedAt === null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

    return rows.map(rowToListItem)
  }

  async listDeletedNotes() {
    const rows = (await this.db.notes.toArray())
      .filter((row) => row.deletedAt !== null)
      .sort((left, right) =>
        (right.deletedAt ?? right.updatedAt).localeCompare(left.deletedAt ?? left.updatedAt),
      )

    return rows.map(rowToListItem)
  }

  async searchNoteIds(term: string) {
    const normalizedTerm = term.trim().toLocaleLowerCase()

    if (!normalizedTerm) {
      return []
    }

    const rows = await this.db.notes.toArray()

    return rows
      .filter((row) => row.deletedAt === null && rowMatchesSearch(row, normalizedTerm))
      .map((row) => row.id as NoteId)
  }

  async getNote(id: NoteId) {
    const row = await this.db.notes.get(id)
    return row ? rowToNote(row) : null
  }

  async putNote(note: LocalNote) {
    await this.db.notes.put(noteToRow(note))
  }

  async putConflict(note: LocalNote, copy: LocalNote) {
    await this.db.transaction('rw', this.db.notes, this.db.syncState, async () => {
      await this.db.notes.put(noteToRow(note))
      await this.db.notes.add(noteToRow(copy))
      if (!note.isLocked && copy.isLocked) {
        // Keep the local draft, but never send it over a peer's lock.
        await this.setSyncState(`notes:hold:${note.id}`, '1')
      }
    })
  }

  async putNoteWithOp(note: LocalNote, op: SyncOperation) {
    const operation = assertOperation(op)

    await this.db.transaction('rw', this.db.notes, this.db.noteOps, async () => {
      await this.db.notes.put(noteToRow(note))
      await this.db.noteOps.add(operationToRow(operation))
    })
  }

  async putNoteWithOpReplacingNoteOps(note: LocalNote, op?: SyncOperation, copy?: LocalNote) {
    const { notes, noteOps, syncState } = this.db
    await this.db.transaction('rw', notes, noteOps, syncState, async () => {
      await notes.put(noteToRow(note))
      await noteOps.where('noteId').equals(note.id).delete()
      await syncState.delete(`notes:hold:${note.id}`)
      if (op) await noteOps.add(operationToRow(assertOperation(op)))
      if (copy) await notes.add(noteToRow(copy))
    })
  }

  async hardDeleteNote(id: NoteId) {
    await this.db.notes.delete(id)
  }

  async softDeleteNote(id: NoteId) {
    await this.db.notes.update(id, {
      deletedAt: new Date().toISOString(),
      syncStatus: 'dirty',
    })
  }

  async softDeleteNoteWithOp(id: NoteId, deletedAt: string, op: SyncOperation) {
    const operation = assertOperation(op)

    await this.db.transaction('rw', this.db.notes, this.db.noteOps, async () => {
      await this.db.notes.update(id, {
        deletedAt,
        syncStatus: 'dirty',
      })
      await this.db.noteOps.add(operationToRow(operation))
    })
  }

  async listFolders() {
    const rows = (await this.db.folders.toArray())
      .filter((row) => row.deletedAt === null)
      .sort((left, right) => {
        const sortDiff = left.sortIndex - right.sortIndex
        return sortDiff === 0 ? left.name.localeCompare(right.name) : sortDiff
      })

    return rows.map(rowToFolder)
  }

  async putFolder(folder: LocalFolder) {
    await this.db.folders.put(folderToRow(folder))
  }

  async softDeleteFolder(id: FolderId, deletedAt: string) {
    await this.db.folders.update(id, {
      deletedAt,
      updatedAt: deletedAt,
      syncStatus: 'dirty',
    })
  }

  async enqueueOp(op: SyncOperation) {
    await this.db.noteOps.add(operationToRow(assertOperation(op)))
  }

  countPendingOps() {
    return this.db.noteOps.where('status').equals('pending').count()
  }

  countFailedOps() {
    return this.db.noteOps.where('status').equals('failed').count()
  }

  async retryFailedOps() {
    const { notes, noteOps } = this.db
    await this.db.transaction('rw', notes, noteOps, async () => {
      const failed = await noteOps.where('status').equals('failed').toArray()
      for (const row of failed) {
        const note = await notes.get(row.noteId)
        // Earlier versions could retain plaintext operations after a remote lock.
        if (note?.isLocked && JSON.parse(row.payload)?.note?.isLocked !== true) {
          await noteOps.delete(row.opId)
        } else {
          await noteOps.update(row.opId, { status: 'pending', attemptCount: 0, lastError: null })
        }
      }
    })
  }

  async isOpPending(opId: string) {
    const op = await this.db.noteOps.get(opId)
    return op?.status === 'pending' && !(await this.db.syncState.get(`notes:hold:${op.noteId}`))
  }

  async listPendingOps(limit: number) {
    const prefix = 'notes:hold:'
    const [rows, holds] = await Promise.all([
      this.db.noteOps.where('status').anyOf('pending', 'failed').sortBy('createdAt'),
      this.db.syncState.where('key').startsWith(prefix).primaryKeys(),
    ])
    const blocked = new Set(holds.map((key) => key.slice(prefix.length)))
    for (const row of rows) {
      if (row.status === 'failed') blocked.add(row.noteId)
    }
    return orderedOperations(rows.filter((row) => !blocked.has(row.noteId)), 'oldest', limit)
  }

  async listNoteOps(noteId: NoteId) {
    const rows = await this.db.noteOps.where('noteId').equals(noteId).toArray()

    rows.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    return orderedOperations(rows, 'newest')
  }

  async listNoteOpSummaries(noteId: NoteId) {
    const rows = await this.db.noteOps.where('noteId').equals(noteId).toArray()

    return rows
      .map((row) => ({ opId: row.opId, createdAt: row.createdAt }))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async deleteOps(opIds: readonly string[]) {
    if (opIds.length === 0) {
      return
    }

    await this.db.noteOps.bulkDelete([...opIds])
  }

  async markOpSynced(opId: string, ack?: NoteAcknowledgement) {
    return this.db.transaction('rw', this.db.notes, this.db.noteOps, async () => {
      const op = await this.db.noteOps.get(opId)
      if (!op || (ack && op.noteId !== ack.noteId)) return false
      if (op.status !== 'synced') {
        await this.db.noteOps.update(opId, { status: 'synced', lastError: null })
      }
      if (ack) {
        const note = await this.db.notes.get(ack.noteId)
        if (note?.lastOpId === opId && note.syncStatus !== 'conflict' &&
          ack.remoteRevision > Math.max(note.remoteRevision ?? 0, note.baseRemoteRevision ?? 0)) {
          await this.db.notes.update(ack.noteId, {
            remoteRevision: ack.remoteRevision,
            baseRemoteRevision: ack.remoteRevision,
            syncStatus: 'synced',
          })
        }
      }
      return true
    })
  }

  async markOpFailed(opId: string, error: string) {
    await this.db.transaction('rw', this.db.noteOps, async () => {
      const row = await this.db.noteOps.get(opId)
      if (row?.status !== 'pending') return
      await this.db.noteOps.update(opId, {
        status: 'failed',
        lastError: error,
        attemptCount: row.attemptCount + 1,
      })
    })
  }

  async appendAutomationEvent(event: AutomationEventRecord) {
    await this.db.automationEvents.add(automationEventToRow(event))
  }

  async listAutomationEvents(limit: number) {
    const rows = await this.db.automationEvents
      .orderBy('createdAt')
      .limit(limit)
      .toArray()

    return rows.map(rowToAutomationEvent)
  }

  async markAutomationEventDelivered(
    eventId: AutomationEventId,
    deliveredAt: string,
  ) {
    await this.db.automationEvents.update(eventId, {
      deliveredAt,
    })
  }

  async getCryptoProfile(userId: string) {
    const row = await this.db.cryptoProfiles.get(userId)
    return row ? rowToCryptoProfile(row) : null
  }

  async setCryptoProfile(profile: LocalCryptoProfile) {
    await this.db.cryptoProfiles.put(cryptoProfileToRow(profile))
  }

  async getSyncState(key: string) {
    const row = await this.db.syncState.get(key)
    return row?.value ?? null
  }

  async setSyncState(key: string, value: string) {
    await this.db.syncState.put({
      key,
      value,
      updatedAt: new Date().toISOString(),
    })
  }
}

export function createDexieNotesStore(options?: DexieNotesStoreOptions): DexieNotesStore {
  return new DexieNotesStore(options)
}
