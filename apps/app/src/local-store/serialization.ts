import { createNoteSearchText } from '@/shared/document-text'
import type {
  StoredAutomationEventRow,
  StoredCryptoProfileRow,
  StoredFolderRow,
  StoredImageMetaRow,
  StoredNoteRow,
  StoredSyncOperationRow,
} from '@/local-store/contracts'
import {
  localCryptoProfileSchema,
  localFolderSchema,
  localImageMetaSchema,
  localNoteSchema,
  noteListItemSchema,
  noteIdSchema,
  parseAutomationEventRecord,
  type JsonValue,
  syncOperationSchema,
  toLockedListItem,
  toPlaintextListItem,
  type AutomationEventRecord,
  type LocalCryptoProfile,
  type LocalFolder,
  type LocalImageMeta,
  type LocalNote,
  type NoteListItem,
  type NoteProperties,
  type SyncOperation,
} from '@/shared/contracts'

function stringify(value: unknown): string {
  return JSON.stringify(value)
}

function parseJson(value: string): unknown {
  return JSON.parse(value)
}

export function noteToRow(note: LocalNote): StoredNoteRow {
  return noteToRowWithDocument(note, note.document ? stringify(note.document) : null)
}

export function noteToRowWithDocument(note: LocalNote, document: string | null): StoredNoteRow {
  return {
    id: note.id,
    userId: note.userId,
    schemaVersion: note.schemaVersion,
    title: note.title,
    preview: note.preview,
    isLocked: note.isLocked ? 1 : 0,
    document,
    searchText: note.isLocked ? null : createNoteSearchText(note.document),
    properties: note.isLocked ? null : stringify(note.properties ?? { status: 'none', tags: [] }),
    encryptedPayload: note.encryptedPayload,
    encryption: note.encryption ? stringify(note.encryption) : null,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deletedAt: note.deletedAt,
    parentFolderId: note.parentFolderId,
    localRevision: note.localRevision,
    remoteRevision: note.remoteRevision,
    baseRemoteRevision: note.baseRemoteRevision,
    syncStatus: note.syncStatus,
    lastOpId: note.lastOpId,
    deviceId: note.deviceId,
  }
}

export function rowToNote(row: StoredNoteRow): LocalNote {
  return rowToNoteWithDocument(row, row.document ? parseJson(row.document) : null)
}

export function rowToNoteWithDocument(row: StoredNoteRow, document: unknown): LocalNote {
  return localNoteSchema.parse({
    id: row.id,
    userId: row.userId,
    schemaVersion: row.schemaVersion,
    title: row.title,
    preview: row.preview,
    isLocked: row.isLocked === 1,
    document,
    properties: row.properties ? parseJson(row.properties) : undefined,
    encryptedPayload: row.encryptedPayload,
    encryption: row.encryption ? parseJson(row.encryption) : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    parentFolderId: row.parentFolderId ?? null,
    localRevision: row.localRevision,
    remoteRevision: row.remoteRevision,
    baseRemoteRevision: row.baseRemoteRevision,
    syncStatus: row.syncStatus,
    lastOpId: row.lastOpId,
    deviceId: row.deviceId,
  })
}

export function imageMetaToRow(meta: LocalImageMeta): StoredImageMetaRow {
  return {
    id: meta.id,
    noteId: meta.noteId,
    userId: meta.userId,
    sourceFileName: meta.sourceFileName,
    mimeType: meta.mimeType,
    byteSize: meta.byteSize,
    width: meta.width,
    height: meta.height,
    renditions: stringify(meta.renditions),
    isEncrypted: meta.isEncrypted ? 1 : 0,
    encryption: meta.encryption ? stringify(meta.encryption) : null,
    createdAt: meta.createdAt,
    deletedAt: meta.deletedAt,
    localRevision: meta.localRevision,
    syncStatus: meta.syncStatus,
    deviceId: meta.deviceId,
  }
}

export function rowToImageMeta(row: StoredImageMetaRow): LocalImageMeta {
  return localImageMetaSchema.parse({
    id: row.id,
    noteId: row.noteId,
    userId: row.userId,
    sourceFileName: row.sourceFileName,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    renditions: parseJson(row.renditions),
    isEncrypted: row.isEncrypted === 1,
    encryption: row.encryption ? parseJson(row.encryption) : null,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    localRevision: row.localRevision,
    syncStatus: row.syncStatus,
    deviceId: row.deviceId,
  })
}

export function folderToRow(folder: LocalFolder): StoredFolderRow {
  return {
    id: folder.id,
    userId: folder.userId,
    name: folder.name,
    parentFolderId: folder.parentFolderId,
    sortIndex: folder.sortIndex,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
    deletedAt: folder.deletedAt,
    localRevision: folder.localRevision,
    syncStatus: folder.syncStatus,
    deviceId: folder.deviceId,
  }
}

export function rowToFolder(row: StoredFolderRow): LocalFolder {
  return localFolderSchema.parse({
    id: row.id,
    userId: row.userId,
    name: row.name,
    parentFolderId: row.parentFolderId,
    sortIndex: row.sortIndex,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    localRevision: row.localRevision,
    syncStatus: row.syncStatus,
    deviceId: row.deviceId,
  })
}

export function noteToListItem(note: LocalNote): NoteListItem {
  return note.isLocked ? toLockedListItem(note) : toPlaintextListItem(note)
}

/**
 * The subset of a note row a list item is built from. Declaring it separately
 * lets SQL adapters project only these columns, so the document never leaves
 * the database for a list query.
 */
export type StoredNoteListRow = Pick<
  StoredNoteRow,
  | 'id'
  | 'title'
  | 'preview'
  | 'isLocked'
  | 'properties'
  | 'parentFolderId'
  | 'updatedAt'
  | 'syncStatus'
>

export const storedNoteListColumns = [
  'id',
  'title',
  'preview',
  'isLocked',
  'properties',
  'parentFolderId',
  'updatedAt',
  'syncStatus',
] as const satisfies ReadonlyArray<keyof StoredNoteListRow>

/** A loading hint, never a source of visible content. Older notes have no kind. */
export function startupHint(row: Pick<StoredNoteListRow, 'id' | 'isLocked' | 'properties'>) {
  const id = noteIdSchema.parse(row.id)
  if (row.isLocked !== 0) return { id, preloadEditor: false }
  const kind = row.properties ? (parseJson(row.properties) as Partial<NoteProperties>)?.kind : undefined
  return { id, preloadEditor: kind === undefined || kind === 'standard' }
}

/**
 * Builds a list item straight from the stored row, without ever touching the
 * `document` column. List queries only need the metadata, and a note document
 * can be megabytes, so going through `rowToNote` would spend a full JSON.parse
 * plus document validation per note only to discard the result.
 */
export function rowToListItem(row: StoredNoteListRow): NoteListItem {
  if (row.isLocked === 1) {
    return noteListItemSchema.parse({
      id: row.id,
      title: 'Locked note',
      preview: '',
      isLocked: true,
      parentFolderId: row.parentFolderId ?? null,
      updatedAt: row.updatedAt,
      syncStatus: row.syncStatus,
    })
  }

  const properties = row.properties
    ? (parseJson(row.properties) as Partial<NoteProperties>)
    : null

  return noteListItemSchema.parse({
    id: row.id,
    title: row.title,
    preview: row.preview,
    isLocked: false,
    parentFolderId: row.parentFolderId ?? null,
    updatedAt: row.updatedAt,
    syncStatus: row.syncStatus,
    kind: properties?.kind,
    propertyMarkers: properties?.markers,
    propertyStatus: properties?.status,
    tags: properties?.tags,
  })
}

/** The columns a search has to look at. */
export type StoredNoteSearchRow = Pick<
  StoredNoteRow,
  'id' | 'title' | 'preview' | 'searchText' | 'properties' | 'deletedAt'
>

export const storedNoteSearchColumns = [
  'id',
  'title',
  'preview',
  'searchText',
  'properties',
  'deletedAt',
] as const satisfies ReadonlyArray<keyof StoredNoteSearchRow>

/**
 * Decides whether a stored note matches a search term, shared by every adapter
 * so search means the same thing on SQLite and IndexedDB.
 *
 * `searchText` is absent on rows written before full-text search existed; those
 * fall back to title and preview and are upgraded the next time they are saved.
 * A locked note stores no search text at all, so it can only match on metadata.
 */
export function rowMatchesSearch(
  row: StoredNoteSearchRow,
  normalizedTerm: string,
): boolean {
  if (!normalizedTerm) {
    return true
  }

  if (row.title?.toLocaleLowerCase().includes(normalizedTerm)) {
    return true
  }

  // searchText already holds the whole body lowercased; preview is the legacy
  // fallback and only covers the first 180 characters.
  const body = row.searchText ?? row.preview?.toLocaleLowerCase() ?? null

  if (body?.includes(normalizedTerm)) {
    return true
  }

  const tags = row.properties
    ? (parseJson(row.properties) as Partial<NoteProperties>).tags
    : null

  return tags?.some((tag) => tag.toLocaleLowerCase().includes(normalizedTerm)) ?? false
}

export function operationToRow(op: SyncOperation): StoredSyncOperationRow {
  return {
    opId: op.opId,
    noteId: op.noteId,
    userId: op.userId,
    deviceId: op.deviceId,
    type: op.type,
    payload: stringify(op.payload),
    baseRemoteRevision: op.baseRemoteRevision,
    createdAt: op.createdAt,
    attemptCount: op.attemptCount,
    lastError: op.lastError,
    status: op.status,
  }
}

export function rowToOperation(row: StoredSyncOperationRow): SyncOperation {
  return validateStoredOperation({
    opId: row.opId,
    noteId: row.noteId,
    userId: row.userId,
    deviceId: row.deviceId,
    type: row.type,
    payload: parseJson(row.payload) as JsonValue,
    baseRemoteRevision: row.baseRemoteRevision,
    createdAt: row.createdAt,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    status: row.status,
  })
}

function snapshotRevision(operation: SyncOperation): number {
  const payload = operation.payload as { note?: { localRevision?: unknown } } | null
  const revision = payload?.note?.localRevision
  return typeof revision === 'number' ? revision : -1
}

// Match SQLite's BINARY order on UTF-8 identifiers, independent of locale.
// Comparing UTF-16 code units directly would put some emoji before BMP characters.
export function compareOperationIds(left: string, right: string): number {
  const length = Math.min(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const difference = left.codePointAt(i)! - right.codePointAt(i)!
    if (difference) return difference
  }
  return left.length - right.length
}

/**
 * Input is already in timestamp order. Only legacy ties need the revision in
 * the payload. Include the whole last tie before slicing a pending batch.
 */
export function orderedOperations(
  rows: StoredSyncOperationRow[],
  order: 'oldest' | 'newest',
  limit = rows.length,
): SyncOperation[] {
  const result: SyncOperation[] = []
  const sign = order === 'oldest' ? 1 : -1
  for (let i = 0; i < rows.length && i < limit;) {
    let end = i + 1
    while (end < rows.length && rows[end].createdAt === rows[i].createdAt) end++
    if (end === i + 1) {
      result.push(rowToOperation(rows[i]))
    } else {
      const group = rows.slice(i, end).map(rowToOperation)
      group.sort((a, b) => a.noteId.localeCompare(b.noteId) ||
        sign * (snapshotRevision(a) - snapshotRevision(b)) ||
        compareOperationIds(a.opId, b.opId))
      for (const op of group) {
        if (result.length === limit) break
        result.push(op)
      }
    }
    i = end
  }
  return result
}

export function cryptoProfileToRow(
  profile: LocalCryptoProfile,
): StoredCryptoProfileRow {
  return {
    userId: profile.userId,
    version: profile.version,
    kdf: stringify(profile.kdf),
    salt: profile.salt,
    wrappedMasterKey: profile.wrappedMasterKey,
    wrapNonce: profile.wrapNonce,
    recovery: profile.recovery ? stringify(profile.recovery) : null,
    updatedAt: profile.updatedAt,
  }
}

export function rowToCryptoProfile(row: StoredCryptoProfileRow): LocalCryptoProfile {
  return localCryptoProfileSchema.parse({
    userId: row.userId,
    version: row.version,
    kdf: parseJson(row.kdf),
    salt: row.salt,
    wrappedMasterKey: row.wrappedMasterKey,
    wrapNonce: row.wrapNonce,
    recovery: row.recovery ? parseJson(row.recovery) : null,
    updatedAt: row.updatedAt,
  })
}

export function automationEventToRow(
  event: AutomationEventRecord,
): StoredAutomationEventRow {
  return {
    id: event.id,
    userId: event.userId,
    noteId: event.noteId,
    eventType: event.eventType,
    payload: stringify(event.event),
    createdAt: event.createdAt,
    deliveredAt: event.deliveredAt,
  }
}

export function rowToAutomationEvent(row: StoredAutomationEventRow): AutomationEventRecord {
  return parseAutomationEventRecord({
    id: row.id,
    userId: row.userId,
    noteId: row.noteId,
    event: parseJson(row.payload),
    eventType: row.eventType,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
  })
}

// A large document can contain hundreds of thousands of JSON nodes. Dispatch
// on their actual shape once, preserving the schema parser for unusual input.
const envelope = syncOperationSchema.omit({ payload: true })
const unsupported = Symbol('non-JSON')

function copyJson(value: unknown): JsonValue | typeof unsupported {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : unsupported
  if (Array.isArray(value)) {
    const result: JsonValue[] = []
    for (const item of value) {
      const child = copyJson(item)
      if (child === unsupported) return unsupported
      result.push(child)
    }
    return result
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return unsupported
  const result: Record<string, JsonValue> = {}
  for (const key of Object.keys(value)) {
    if (key === '__proto__') return unsupported
    const child = copyJson((value as Record<string, unknown>)[key])
    if (child === unsupported) return unsupported
    result[key] = child
  }
  return result
}

function validateStoredOperation(op: StoredSyncOperationRow | Record<string, unknown>): SyncOperation {
  const payload = copyJson(op.payload)
  if (payload === unsupported) return syncOperationSchema.parse(op)
  return { ...envelope.parse(op), payload }
}

export function assertOperation(op: SyncOperation): SyncOperation {
  return validateStoredOperation(op)
}
