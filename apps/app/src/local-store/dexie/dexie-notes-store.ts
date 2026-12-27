import type {
  BackupBatch, FolderDeletion, LocalNotesStore, NoteAcknowledgement, StoredNoteRow,
  StoredSyncOperationRow,
} from '@/local-store/contracts'
import { noteVersionSchema } from '@/shared/contracts'
import {
  historyProjection, listProjection, searchProjection,
} from '@/local-store/dexie/dexie-projections'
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
  rowToOperation,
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

  // Every canonical write and its projections share one transaction. Bulk adds
  // deliberately reject duplicate keys, including keys inserted by another tab.
  private get writeTables() {
    const { notes, noteOps, noteList, noteSearch, opHistory } = this.db
    return [notes, noteOps, noteList, noteSearch, opHistory]
  }

  private async writeNotes(rows: StoredNoteRow[], insert = false) {
    if (!rows.length) return
    const { notes, noteList, noteSearch } = this.db
    if (insert) await notes.bulkAdd(rows)
    else await notes.bulkPut(rows)
    await noteList.bulkPut(rows.map(listProjection))
    await noteSearch.bulkPut(rows.map(searchProjection))
  }

  private async insertOps(operations: StoredSyncOperationRow[]) {
    if (!operations.length) return
    await this.db.noteOps.bulkAdd(operations)
    await this.db.opHistory.bulkAdd(operations.map(historyProjection))
  }

  async listFolderNotes(id: FolderId) {
    const rows = await this.db.notes.where('parentFolderId').equals(id).toArray()
    return rows.filter((row) => row.deletedAt === null).map(rowToNote)
  }

  async deleteFolderBatch({ folder, children, moves, deletedAt }: FolderDeletion) {
    const { folders, noteList } = this.db
    const notes = moves.map(({ note }) => noteToRow(note))
    const operations = moves.map(({ op }) => operationToRow(assertOperation(op)))
    await this.db.transaction('rw', [...this.writeTables, folders], async () => {
      const [current, nested, members] = await Promise.all([
        folders.get(folder.id),
        folders.where('parentFolderId').equals(folder.id).toArray(),
        noteList.where('parentFolderId').equals(folder.id).toArray(),
      ])
      const activeChildren = nested.filter((row) => row.deletedAt === null)
      const activeMembers = members.filter((row) => row.deletedAt === null)
      const nextChild = new Map(children.map((row) => [String(row.id), row]))
      const nextNote = new Map(notes.map((row) => [row.id, row]))
      if (!current || current.deletedAt !== null || current.parentFolderId !== folder.parentFolderId ||
        current.localRevision !== folder.localRevision ||
        activeChildren.length !== children.length || activeMembers.length !== notes.length ||
        activeChildren.some((row) => nextChild.get(row.id)?.localRevision !== row.localRevision + 1) ||
        activeMembers.some((row) => {
          const next = nextNote.get(row.id)
          return !next || next.localRevision !== row.localRevision + 1 ||
            next.remoteRevision !== row.remoteRevision || next.baseRemoteRevision !== row.baseRemoteRevision ||
            next.isLocked !== row.isLocked
        })) {
        throw new Error('Folder contents changed during deletion. Please retry.')
      }
      await folders.bulkPut(children.map(folderToRow))
      await this.writeNotes(notes)
      await this.insertOps(operations)
      await this.softDeleteFolder(folder.id, deletedAt)
    })
  }

  async listLibraryIds() {
    const { notes, folders } = this.db
    return this.db.transaction('r', notes, folders, async () => ({
      notes: await notes.toCollection().primaryKeys(),
      folders: await folders.toCollection().primaryKeys(),
    }))
  }

  async insertBackupBatch(batch: BackupBatch) {
    const { folders, cryptoProfiles } = this.db
    const notes = batch.notes.map(noteToRow)
    await this.db.transaction('rw', [...this.writeTables, folders, cryptoProfiles], async () => {
      if (batch.cryptoProfile) await cryptoProfiles.add(cryptoProfileToRow(batch.cryptoProfile))
      await folders.bulkAdd(batch.folders.map(folderToRow))
      await this.writeNotes(notes, true)
    })
  }

  async listVersions(id: NoteId) {
    const { opHistory, noteList } = this.db
    return this.db.transaction('r', opHistory, noteList, async () => {
      const current = await noteList.get(id)
      const rows = await opHistory.where('noteId').equals(id).toArray()
      return rows.filter((row) => !current?.isLocked || row.isLocked)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.localRevision - a.localRevision)
        .map((row) => noteVersionSchema.parse({
          ...row, changeType: row.type, isCurrent: current?.lastOpId === row.opId,
        }))
    })
  }

  async getNoteOp(id: NoteId, opId: string) {
    const row = await this.db.noteOps.get(opId)
    return row?.noteId === id ? rowToOperation(row) : null
  }

  async listAllNotes() {
    const rows = await this.db.notes.toArray()

    return rows
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(rowToNote)
  }

  async listNotes() {
    const rows = (await this.db.noteList.toArray())
      .filter((row) => row.deletedAt === null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

    return rows.map(rowToListItem)
  }

  async listDeletedNotes() {
    const rows = (await this.db.noteList.toArray())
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

    const rows = await this.db.noteSearch.toArray()

    return rows
      .filter((row) => row.fields.some((field) => field.includes(normalizedTerm)))
      .map((row) => row.id as NoteId)
  }

  async getNote(id: NoteId) {
    const row = await this.db.notes.get(id)
    return row ? rowToNote(row) : null
  }

  async putNote(note: LocalNote) {
    await this.db.transaction('rw', this.writeTables, () => this.writeNotes([noteToRow(note)]))
  }

  async putConflict(note: LocalNote, copy: LocalNote) {
    await this.db.transaction('rw', [...this.writeTables, this.db.syncState], async () => {
      await this.writeNotes([noteToRow(note)])
      await this.writeNotes([noteToRow(copy)], true)
      if (!note.isLocked && copy.isLocked) {
        // Keep the local draft, but never send it over a peer's lock.
        await this.setSyncState(`notes:hold:${note.id}`, '1')
      }
    })
  }

  async putNoteWithOp(note: LocalNote, op: SyncOperation) {
    const operation = assertOperation(op)
    await this.db.transaction('rw', this.writeTables, async () => {
      await this.writeNotes([noteToRow(note)])
      await this.insertOps([operationToRow(operation)])
    })
  }

  async putNoteWithOpReplacingNoteOps(note: LocalNote, op?: SyncOperation, copy?: LocalNote) {
    const { noteOps, opHistory, syncState } = this.db
    await this.db.transaction('rw', [...this.writeTables, syncState], async () => {
      await this.writeNotes([noteToRow(note)])
      await noteOps.where('noteId').equals(note.id).delete()
      await opHistory.where('noteId').equals(note.id).delete()
      await syncState.delete(`notes:hold:${note.id}`)
      if (op) await this.insertOps([operationToRow(assertOperation(op))])
      if (copy) await this.writeNotes([noteToRow(copy)], true)
    })
  }

  async hardDeleteNote(id: NoteId) {
    const { notes, noteList, noteSearch } = this.db
    await this.db.transaction('rw', notes, noteList, noteSearch, async () => {
      await notes.delete(id)
      await noteList.delete(id)
      await noteSearch.delete(id)
    })
  }

  async softDeleteNote(id: NoteId) {
    await this.db.transaction('rw', this.writeTables, () => this.trash(id, new Date().toISOString()))
  }

  private async trash(id: NoteId, deletedAt: string) {
    const patch = { deletedAt, syncStatus: 'dirty' }
    await this.db.notes.update(id, patch)
    await this.db.noteList.update(id, patch)
    await this.db.noteSearch.delete(id)
  }

  async softDeleteNoteWithOp(id: NoteId, deletedAt: string, op: SyncOperation) {
    const operation = assertOperation(op)
    await this.db.transaction('rw', this.writeTables, async () => {
      await this.trash(id, deletedAt)
      await this.insertOps([operationToRow(operation)])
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
    await this.db.transaction('rw', this.writeTables, () =>
      this.insertOps([operationToRow(assertOperation(op))]))
  }

  countPendingOps() {
    return this.db.noteOps.where('status').equals('pending').count()
  }

  countFailedOps() {
    return this.db.noteOps.where('status').equals('failed').count()
  }

  async retryFailedOps() {
    const { notes, noteOps } = this.db
    await this.db.transaction('rw', this.writeTables, async () => {
      const failed = await noteOps.where('status').equals('failed').toArray()
      for (const row of failed) {
        const note = await notes.get(row.noteId)
        // Earlier versions could retain plaintext operations after a remote lock.
        if (note?.isLocked && JSON.parse(row.payload)?.note?.isLocked !== true) {
          await noteOps.delete(row.opId)
          await this.db.opHistory.delete(row.opId)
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
    const rows = await this.db.opHistory.where('noteId').equals(noteId).toArray()

    return rows
      .map((row) => ({ opId: row.opId, createdAt: row.createdAt }))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async deleteOps(opIds: readonly string[]) {
    if (opIds.length === 0) {
      return
    }

    await this.db.transaction('rw', this.writeTables, async () => {
      await this.db.noteOps.bulkDelete([...opIds])
      await this.db.opHistory.bulkDelete([...opIds])
    })
  }

  async markOpSynced(opId: string, ack?: NoteAcknowledgement) {
    return this.db.transaction('rw', this.writeTables, async () => {
      const op = await this.db.noteOps.get(opId)
      if (!op || (ack && op.noteId !== ack.noteId)) return false
      if (op.status !== 'synced') {
        await this.db.noteOps.update(opId, { status: 'synced', lastError: null })
      }
      if (ack) {
        const note = await this.db.notes.get(ack.noteId)
        if (note?.lastOpId === opId && note.syncStatus !== 'conflict' &&
          ack.remoteRevision > Math.max(note.remoteRevision ?? 0, note.baseRemoteRevision ?? 0)) {
          const patch = {
            remoteRevision: ack.remoteRevision,
            baseRemoteRevision: ack.remoteRevision,
            syncStatus: 'synced',
          }
          await this.db.notes.update(ack.noteId, patch)
          await this.db.noteList.update(ack.noteId, patch)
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
