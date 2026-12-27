import type { Table, Transaction } from 'dexie'
import type { StoredNoteRow, StoredSyncOperationRow } from '@/local-store/contracts'
import type { StoredNoteListRow } from '@/local-store/serialization'
import type { NoteProperties } from '@/shared/contracts'

export type ListProjection = StoredNoteListRow & Pick<StoredNoteRow,
  'deletedAt' | 'lastOpId' | 'localRevision' | 'remoteRevision' | 'baseRemoteRevision'>
export type SearchProjection = { id: string; fields: string[] }
export type HistoryProjection = Pick<StoredSyncOperationRow, 'opId' | 'noteId' | 'createdAt' | 'type'> & {
  localRevision: number
  title: string | null
  preview: string | null
  isLocked: boolean
}

export function listProjection(row: StoredNoteRow): ListProjection {
  return {
    id: row.id,
    title: row.isLocked ? null : row.title,
    preview: row.isLocked ? null : row.preview,
    properties: row.isLocked ? null : row.properties,
    isLocked: row.isLocked,
    parentFolderId: row.parentFolderId ?? null,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    lastOpId: row.lastOpId,
    localRevision: row.localRevision,
    remoteRevision: row.remoteRevision,
    baseRemoteRevision: row.baseRemoteRevision,
    syncStatus: row.syncStatus,
  }
}

export function searchProjection(row: StoredNoteRow): SearchProjection {
  if (row.isLocked || row.deletedAt !== null) return { id: row.id, fields: [] }
  const tags = row.properties ? (JSON.parse(row.properties) as Partial<NoteProperties>).tags : []
  // Keep fields separate. A match must never span the end of one tag and the next.
  return {
    id: row.id,
    fields: [
      row.title?.toLocaleLowerCase() ?? '',
      row.searchText ?? row.preview?.toLocaleLowerCase() ?? '',
      ...(tags ?? []).map((tag) => tag.toLocaleLowerCase()),
    ],
  }
}

export function historyProjection(row: StoredSyncOperationRow): HistoryProjection {
  const note = JSON.parse(row.payload)?.note
  const open = note?.isLocked === false
  return {
    opId: row.opId,
    noteId: row.noteId,
    createdAt: row.createdAt,
    type: row.type,
    localRevision: typeof note?.localRevision === 'number' ? note.localRevision : -1,
    title: open && typeof note.title === 'string' ? note.title : null,
    preview: open && typeof note.preview === 'string' ? note.preview : null,
    isLocked: note?.isLocked === true,
  }
}

// Bound memory during upgrades even if the outbox contains years of full snapshots.
// All batches remain inside the same IndexedDB version-change transaction.
async function backfill<T>(
  source: Table<T, string>, key: (row: T) => string, save: (rows: T[]) => Promise<void>,
) {
  const size = 64
  let last: string | undefined
  for (;;) {
    const batch: T[] = await (last === undefined
      ? source.toCollection()
      : source.where(':id').above(last)).limit(size).toArray()
    if (batch.length === 0) break
    await save(batch)
    if (batch.length < size) break
    last = key(batch[batch.length - 1])
  }
}

export async function upgradeProjections(tx: Transaction) {
  await backfill<StoredNoteRow>(tx.table('notes'), (row) => row.id, async (rows) => {
    await tx.table('noteList').bulkPut(rows.map(listProjection))
    await tx.table('noteSearch').bulkPut(rows.map(searchProjection))
  })
  await backfill<StoredSyncOperationRow>(tx.table('noteOps'), (row) => row.opId, async (rows) => {
    await tx.table('opHistory').bulkPut(rows.map(historyProjection))
  })
}
