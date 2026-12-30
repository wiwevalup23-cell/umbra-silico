import { listChangeKey } from '@/local-store/contracts'
import type {
  BackupBatch, FolderDeletion, LocalNotesStore, NoteAcknowledgement, StoredNoteRow,
  StoredSyncOperationRow,
} from '@/local-store/contracts'
import { folderIdSchema, noteVersionSchema } from '@/shared/contracts'
import { chatTail, packStoredPair, packChatRow, readCompleteNote } from '@/local-store/chat-pages'
import {
  clearPages, fetchPages, migratePages, readPage, readRows, updatePages,
} from '@/local-store/dexie/dexie-chat-pages'
import {
  historyProjection, listProjection, searchProjection, type ListProjection,
} from '@/local-store/dexie/dexie-projections'
import { createDexieDatabase, type SiliconDexieDatabase } from '@/local-store/dexie/dexie-db'
import {
  assertOperation,
  automationEventToRow,
  compareOperationIds,
  cryptoProfileToRow,
  folderToRow,
  noteToRow,
  operationToRow,
  orderedOperations,
  rowToAutomationEvent,
  rowToCryptoProfile,
  rowToFolder,
  rowToListItem,
  startupHint,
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
    return [notes, noteOps, noteList, noteSearch, opHistory, this.db.chatPages, this.db.chatRefs, this.db.syncState]
  }

  // The read and increment are serialized with all writers of the projection,
  // including other tabs. No separate post-commit invalidation can be lost.
  private async markListChange(id = '') {
    const previous = await this.getSyncState(listChangeKey)
    const next = Number.parseInt(previous ?? '0', 10) + 1
    await this.setSyncState(listChangeKey, `${next}:${id}`)
  }

  private async writeNotes(rows: StoredNoteRow[], insert = false) {
    if (!rows.length) return
    const { notes, noteList, noteSearch } = this.db
    if (insert) await notes.bulkAdd(rows)
    else await notes.bulkPut(rows)
    await noteList.bulkPut(rows.map(listProjection))
    await noteSearch.bulkPut(rows.map(searchProjection))
    await this.markListChange(rows.length === 1 ? rows[0].id : '')
  }

  private async insertOps(operations: StoredSyncOperationRow[]) {
    if (!operations.length) return
    await this.db.noteOps.bulkAdd(operations)
    await this.db.opHistory.bulkAdd(operations.map(historyProjection))
  }

  async listFolderNoteIds(id: FolderId) {
    const rows = await this.db.noteList.where('parentFolderId').equals(id).toArray()
    return rows.filter(row => row.deletedAt === null).map(row => row.id as NoteId)
  }

  async listFolderNotes(id: FolderId) {
    return this.db.transaction('r', this.db.notes, this.db.chatPages, async () => {
      const rows = await this.db.notes.where('parentFolderId').equals(id).toArray()
      return (await readRows(this.db, rows.filter((row) => row.deletedAt === null))).map(rowToNote)
    })
  }

  async deleteFolderBatch({ folder, children, moves, deletedAt }: FolderDeletion) {
    const { folders, noteList } = this.db
    const pairs = await Promise.all(moves.map(({ note, op }) =>
      packStoredPair(note, op)))
    const notes = pairs.map((entry) => entry.note)
    const operations = pairs.map((entry) => entry.op)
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
      await updatePages(this.db, pairs.flatMap(({ note, op, pages }) =>
        [{ row: note, pages }, { row: op, pages }]))
      await this.writeNotes(notes)
      await this.insertOps(operations)
      await folders.update(folder.id, {
        deletedAt, updatedAt: deletedAt, localRevision: current.localRevision + 1, syncStatus: 'dirty',
      })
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
    const notes = await Promise.all(batch.notes.map((note) => packChatRow(noteToRow(note))))
    await this.db.transaction('rw', [...this.writeTables, folders, cryptoProfiles], async () => {
      if (batch.cryptoProfile) await cryptoProfiles.add(cryptoProfileToRow(batch.cryptoProfile))
      await folders.bulkAdd(batch.folders.map(folderToRow))
      await updatePages(this.db, notes, { insertOnly: true })
      await this.writeNotes(notes.map((entry) => entry.row), true)
    })
  }

  async listVersions(id: NoteId) {
    const { opHistory, noteList } = this.db
    return this.db.transaction('r', opHistory, noteList, async () => {
      const current = await noteList.get(id)
      if (!current) return []
      const rows = await opHistory.where('noteId').equals(id).toArray()
      return rows.filter((row) => !current.isLocked || row.isLocked)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) ||
          b.localRevision - a.localRevision || compareOperationIds(a.opId, b.opId))
        .map((row) => noteVersionSchema.parse({
          ...row, changeType: row.type, isCurrent: current.lastOpId === row.opId,
        }))
    })
  }

  async getNoteOp(id: NoteId, opId: string) {
    return this.db.transaction('r', this.db.noteOps, this.db.chatPages, async () => {
      const row = await this.db.noteOps.get(opId)
      if (row?.noteId !== id) return null
      return rowToOperation((await readRows(this.db, [row]))[0])
    })
  }

  readChatPage(id: NoteId, index: number) {
    return readPage(this.db, id, index)
  }

  migrateChatStorage(id: NoteId, mode: 'paged' | 'inline') {
    return migratePages(this.db, id, mode)
  }

  async listAllNotes() {
    return this.db.transaction('r', this.db.notes, this.db.chatPages, async () => {
      const rows = await readRows(this.db, await this.db.notes.toArray())
      return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt)).map(rowToNote)
    })
  }

  async listNotes(ids?: readonly NoteId[]) {
    if (ids?.length === 0) return []
    const selected = ids && new Set<string>(ids)
    // Sorted primary keys reproduce the tie order of objectStore.getAll().
    const rows = selected && selected.size <= 128
      ? await this.db.noteList.bulkGet([...selected].sort())
      : await this.db.noteList.toArray()
    return rows
      .filter((row): row is ListProjection =>
        row !== undefined && row.deletedAt === null && (!selected || selected.has(row.id)))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(rowToListItem)
  }

  async firstVisibleNoteId() {
    return (await this.firstVisibleNoteHint())?.id ?? null
  }

  async firstVisibleNoteHint() {
    const { notes, noteList } = this.db
    return this.db.transaction('r', notes, noteList, async () => {
      // Keep the usual two-key lookup. Only extend it when trash obscures
      // the first visible row or a possible tie. Never load note bodies.
      let head: ListProjection | undefined
      for (const [offset, size] of [[0, 2], [2, 6]] as const) {
        const ids = await notes.orderBy('updatedAt').reverse().offset(offset).limit(size).primaryKeys()
        const rows = ids.length ? await noteList.bulkGet(ids) : []
        for (const row of rows) {
          if (!row) return null
          if (head && row.updatedAt < head.updatedAt) return startupHint(head)
          if (row.deletedAt !== null) continue
          // Reverse cursors reverse tied primary keys too. Let the list decide.
          if (head) return null
          head = row
        }
        if (ids.length < size) return head ? startupHint(head) : null
      }
      // The next unseen key could still tie the candidate at the limit.
      return null
    })
  }

  async folderNoteCounts() {
    const counts = new Map<FolderId, number>()
    // Null parent ids are not indexed. Avoid reading unfiled notes, parsing
    // properties or constructing display models to count folder members.
    const filed = await this.db.noteList.orderBy('parentFolderId').toArray()
    for (const row of filed) {
      if (!row.parentFolderId || row.deletedAt !== null) continue
      const id = folderIdSchema.parse(row.parentFolderId)
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }

  async listDeletedNotes() {
    const { notes, noteList } = this.db
    // Null deletedAt values have no index entry.
    const rows = await this.db.transaction('r', notes, noteList, async () => {
      const ids = await notes.orderBy('deletedAt').primaryKeys()
      if (!ids.length) return []
      return ids.length <= 128
        ? (await noteList.bulkGet(ids.sort())).filter((row): row is ListProjection => !!row)
        : noteList.toArray()
    })
    const deleted = rows
      .filter((row) => row.deletedAt !== null)
      .sort((left, right) =>
        (right.deletedAt ?? right.updatedAt).localeCompare(left.deletedAt ?? left.updatedAt),
      )

    return deleted.map(rowToListItem)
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

  async getWorkspaceNote(id: NoteId, limit: number) {
    // Read the manifest and only its requested pages from the same snapshot.
    return this.db.transaction('r', this.db.notes, this.db.chatPages, async () => {
      const row = await this.db.notes.get(id)
      if (!row) return null
      const tail = await chatTail(row, limit, (ids) => fetchPages(this.db, ids))
      if (tail) {
        return { note: rowToNote(tail.row), total: tail.total, otherParticipant: tail.otherParticipant }
      }
      const note = await readCompleteNote(row, (ids) => fetchPages(this.db, ids))
      return { note, total: 0, otherParticipant: null }
    })
  }

  async getNote(id: NoteId) {
    // An implicit single-store read completes as soon as the request succeeds.
    // The editor needs that fast path even for a draft whose note was purged.
    const snapshot = await this.db.notes.get(id)
    if (!snapshot) return null
    if (!snapshot.document?.includes('"chatPages"')) return rowToNote(snapshot)
    // Re-read the manifest in the same transaction as the pages. A concurrent
    // lock, prune or edit may have invalidated the initial snapshot.
    return this.db.transaction('r', this.db.notes, this.db.chatPages, async () => {
      const row = await this.db.notes.get(id)
      return row ? readCompleteNote(row, (ids) => fetchPages(this.db, ids)) : null
    })
  }

  async putNote(note: LocalNote) {
    const packed = await packChatRow(noteToRow(note))
    await this.db.transaction('rw', this.writeTables, async () => {
      await updatePages(this.db, [packed])
      await this.writeNotes([packed.row])
    })
  }

  async putConflict(note: LocalNote, copy: LocalNote) {
    const current = await packChatRow(noteToRow(note))
    const extra = await packChatRow(noteToRow(copy))
    await this.db.transaction('rw', this.writeTables, async () => {
      await updatePages(this.db, [current, extra])
      await this.writeNotes([current.row])
      await this.writeNotes([extra.row], true)
      if (!note.isLocked && copy.isLocked) {
        // Keep the local draft, but never send it over a peer's lock.
        await this.setSyncState(`notes:hold:${note.id}`, '1')
      }
    })
  }

  async putNoteWithOp(note: LocalNote, op: SyncOperation) {
    const pair = await packStoredPair(note, op)
    await this.db.transaction('rw', this.writeTables, async () => {
      await updatePages(this.db, [{ row: pair.note, pages: pair.pages }, { row: pair.op, pages: pair.pages }])
      await this.writeNotes([pair.note])
      await this.insertOps([pair.op])
    })
  }

  async putNoteWithOpReplacingNoteOps(note: LocalNote, op?: SyncOperation, copy?: LocalNote) {
    const { noteOps, opHistory, syncState } = this.db
    const current = await packChatRow(noteToRow(note))
    const history = op ? await packChatRow(operationToRow(assertOperation(op))) : null
    const extra = copy ? await packChatRow(noteToRow(copy)) : null
    await this.db.transaction('rw', this.writeTables, async () => {
      await clearPages(this.db, note.id)
      await updatePages(this.db, [current, ...(history ? [history] : []), ...(extra ? [extra] : [])])
      await this.writeNotes([current.row])
      await noteOps.where('noteId').equals(note.id).delete()
      await opHistory.where('noteId').equals(note.id).delete()
      await syncState.delete(`notes:hold:${note.id}`)
      if (history) await this.insertOps([history.row])
      if (extra) await this.writeNotes([extra.row], true)
    })
  }

  async hardDeleteNote(id: NoteId) {
    const { notes, noteList, noteSearch } = this.db
    await this.db.transaction('rw', this.writeTables, async () => {
      await updatePages(this.db, [], { remove: ['note:' + id] })
      await notes.delete(id)
      await noteList.delete(id)
      await noteSearch.delete(id)
      await this.markListChange()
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
    await this.markListChange(id)
  }

  async softDeleteNoteWithOp(id: NoteId, deletedAt: string, op: SyncOperation) {
    const operation = await packChatRow(operationToRow(assertOperation(op)))
    await this.db.transaction('rw', this.writeTables, async () => {
      await this.trash(id, deletedAt)
      await updatePages(this.db, [operation])
      await this.insertOps([operation.row])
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
    const operation = await packChatRow(operationToRow(assertOperation(op)))
    await this.db.transaction('rw', this.writeTables, async () => {
      await updatePages(this.db, [operation])
      await this.insertOps([operation.row])
    })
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
          await updatePages(this.db, [], { remove: ['op:' + row.opId] })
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
    if (limit <= 0) return []
    const { noteOps, syncState, chatPages } = this.db
    return this.db.transaction('r', noteOps, syncState, chatPages, async () => {
      const prefix = 'notes:hold:'
      const [rows, holds] = await Promise.all([
        noteOps.where('status').anyOf('pending', 'failed').sortBy('createdAt'),
        syncState.where('key').startsWith(prefix).primaryKeys(),
      ])
      const blocked = new Set(holds.map((key) => key.slice(prefix.length)))
      for (const row of rows) {
        if (row.status === 'failed') blocked.add(row.noteId)
      }
      const pending = rows.filter((row) => !blocked.has(row.noteId))
      // Include the last timestamp tie so orderedOperations can resolve it by revision.
      let end = Math.min(limit, pending.length)
      while (end < pending.length && pending[end].createdAt === pending[end - 1].createdAt) end++
      return orderedOperations(await readRows(this.db, pending.slice(0, end)), 'oldest', limit)
    })
  }

  async listNoteOps(noteId: NoteId) {
    return this.db.transaction('r', this.db.noteOps, this.db.chatPages, async () => {
      const rows = await this.db.noteOps.where('noteId').equals(noteId).toArray()
      rows.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      return orderedOperations(await readRows(this.db, rows), 'newest')
    })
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
      await updatePages(this.db, [], { remove: opIds.map((id) => 'op:' + id) })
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
          await this.markListChange(ack.noteId)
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
