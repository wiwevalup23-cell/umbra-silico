import { chatTail, readCompleteNote } from '@/local-store/chat-pages'
import { listChangeKey } from '@/local-store/contracts'
import type {
  BackupBatch,
  FolderDeletion,
  LocalNotesStore,
  NoteAcknowledgement,
  StoredAutomationEventRow,
  StoredCryptoProfileRow,
  StoredFolderRow,
  StoredNoteRow,
  StoredSyncOperationRow,
} from '@/local-store/contracts'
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
  startupHint,
  rowToNote,
  rowToOperation,
  rowMatchesSearch,
  type StoredNoteListRow,
  type StoredNoteSearchRow,
} from '@/local-store/serialization'
import type {
  SqlBindValue,
  SqlDatabase,
  SqlStatement,
} from '@/local-store/sqlite/sqlite-driver'
import { insertRows, moveChildren } from '@/local-store/sqlite/sqlite-batches'
import {
  ChatPageBatch,
  fetchPages,
  hydrateRows,
  installPageTriggers,
  migratePages,
  readPage,
} from '@/local-store/sqlite/sqlite-chat-pages'
import { runSqlStatements, withTransactions } from '@/local-store/sqlite/sqlite-driver'
import { loadTauriSqliteDatabase } from '@/local-store/sqlite/tauri-sqlite-driver'
import sqliteSchema from '@/local-store/sqlite/sqlite-schema.sql?raw'
import { folderIdSchema, noteVersionSchema } from '@/shared/contracts'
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

// Deliberately excludes document/encrypted_payload/encryption: a list query
// must never pay to read note bodies out of SQLite.
const noteListColumns = `
  id,
  title,
  preview,
  is_locked as isLocked,
  properties,
  parent_folder_id as parentFolderId,
  updated_at as updatedAt,
  sync_status as syncStatus
`

const noteSearchColumns = `
  id,
  title,
  case when search_text is null then preview end as preview,
  instr(search_text, $1) as bodyMatch,
  properties,
  deleted_at as deletedAt
`

const noteColumns = `
  id,
  user_id as userId,
  schema_version as schemaVersion,
  title,
  preview,
  is_locked as isLocked,
  document,
  properties,
  encrypted_payload as encryptedPayload,
  encryption,
  created_at as createdAt,
  updated_at as updatedAt,
  deleted_at as deletedAt,
  parent_folder_id as parentFolderId,
  local_revision as localRevision,
  remote_revision as remoteRevision,
  base_remote_revision as baseRemoteRevision,
  sync_status as syncStatus,
  last_op_id as lastOpId,
  device_id as deviceId
`

const folderColumns = `
  id,
  user_id as userId,
  name,
  parent_folder_id as parentFolderId,
  sort_index as sortIndex,
  created_at as createdAt,
  updated_at as updatedAt,
  deleted_at as deletedAt,
  local_revision as localRevision,
  sync_status as syncStatus,
  device_id as deviceId
`

const opColumns = `
  op_id as opId,
  note_id as noteId,
  user_id as userId,
  device_id as deviceId,
  type,
  payload,
  base_remote_revision as baseRemoteRevision,
  created_at as createdAt,
  attempt_count as attemptCount,
  last_error as lastError,
  status
`

const cryptoProfileColumns = `
  user_id as userId,
  version,
  kdf,
  salt,
  wrapped_master_key as wrappedMasterKey,
  wrap_nonce as wrapNonce,
  recovery,
  updated_at as updatedAt
`

const automationEventColumns = `
  id,
  user_id as userId,
  note_id as noteId,
  event_type as eventType,
  payload,
  created_at as createdAt,
  delivered_at as deliveredAt
`

const noteInsert = `insert into notes (
         id, user_id, schema_version, title, preview, is_locked, document,
         encrypted_payload, encryption, created_at, updated_at, deleted_at,
         parent_folder_id, local_revision, remote_revision, base_remote_revision,
         sync_status, last_op_id, device_id, properties, search_text
       )`

const folderInsert = `insert into folders (
         id, user_id, name, parent_folder_id, sort_index, created_at, updated_at,
         deleted_at, local_revision, sync_status, device_id
       )`

const opInsert = `insert into note_ops (
         op_id, note_id, user_id, device_id, type, payload,
         base_remote_revision, created_at, attempt_count, last_error, status
       )`

const profileInsert = `insert into crypto_profiles (
         user_id, version, kdf, salt, wrapped_master_key, wrap_nonce, updated_at,
         recovery
       )`

function noteBindValues(row: StoredNoteRow): SqlBindValue[] {
  return [
    row.id,
    row.userId,
    row.schemaVersion,
    row.title,
    row.preview,
    row.isLocked,
    row.document,
    row.encryptedPayload,
    row.encryption,
    row.createdAt,
    row.updatedAt,
    row.deletedAt,
    row.parentFolderId,
    row.localRevision,
    row.remoteRevision,
    row.baseRemoteRevision,
    row.syncStatus,
    row.lastOpId,
    row.deviceId,
    row.properties ?? null,
    row.searchText ?? null,
  ]
}

function folderBindValues(folder: LocalFolder): SqlBindValue[] {
  const row = folderToRow(folder)

  return [
    row.id,
    row.userId,
    row.name,
    row.parentFolderId,
    row.sortIndex,
    row.createdAt,
    row.updatedAt,
    row.deletedAt,
    row.localRevision,
    row.syncStatus,
    row.deviceId,
  ]
}

function opBindValues(row: StoredSyncOperationRow): SqlBindValue[] {
  return [
    row.opId,
    row.noteId,
    row.userId,
    row.deviceId,
    row.type,
    row.payload,
    row.baseRemoteRevision,
    row.createdAt,
    row.attemptCount,
    row.lastError,
    row.status,
  ]
}

function cryptoProfileBindValues(profile: LocalCryptoProfile): SqlBindValue[] {
  const row = cryptoProfileToRow(profile)

  return [
    row.userId,
    row.version,
    row.kdf,
    row.salt,
    row.wrappedMasterKey,
    row.wrapNonce,
    row.updatedAt,
    row.recovery ?? null,
  ]
}

function automationEventBindValues(event: AutomationEventRecord): SqlBindValue[] {
  const row = automationEventToRow(event)

  return [
    row.id,
    row.userId,
    row.noteId,
    row.eventType,
    row.payload,
    row.createdAt,
    row.deliveredAt,
  ]
}

// Use the same transaction as the note change. SQLite reads the numeric
// prefix up to ':' when casting the old value to an integer.
function listChange(id = ''): SqlStatement {
  return {
    query: `insert into sync_state (key, value, updated_at) values ($1, '1:' || $2, $3)
            on conflict(key) do update set
              value = (cast(sync_state.value as integer) + 1) || ':' || $2,
              updated_at = excluded.updated_at`,
    bindValues: [listChangeKey, id, new Date().toISOString()],
  }
}

export class SqliteNotesStore implements LocalNotesStore {
  private readonly db: Required<SqlDatabase>

  constructor(db: SqlDatabase) {
    this.db = withTransactions(db)
  }

  readChatPage(id: NoteId, index: number) {
    return readPage(this.db, id, index)
  }

  migrateChatStorage(id: NoteId, mode: 'paged' | 'inline') {
    return migratePages(this.db, id, mode)
  }

  async listLibraryIds() {
    const rows = await this.db.select<{ id: string; kind: string }>(
      "select id, 'note' as kind from notes union all select id, 'folder' as kind from folders",
    )
    const notes: string[] = []
    const folders: string[] = []
    for (const row of rows) (row.kind === 'note' ? notes : folders).push(row.id)
    return { notes, folders }
  }

  async listFolderNoteIds(id: FolderId) {
    const rows = await this.db.select<{ id: NoteId }>(
      'select id from notes where parent_folder_id = $1 and deleted_at is null', [id],
    )
    return rows.map(row => row.id)
  }

  async listFolderNotes(id: FolderId) {
    const rows = await this.db.select<StoredNoteRow>(
      `select ${noteColumns} from notes where parent_folder_id = $1 and deleted_at is null`, [id],
    )
    return (await hydrateRows(this.db, rows)).map(rowToNote)
  }

  async deleteFolderBatch(batch: FolderDeletion) {
    const pages = new ChatPageBatch()
    const ops = await Promise.all(batch.moves.map(({ op }) =>
      pages.pack(operationToRow(assertOperation(op)))))
    await this.write(pages, [...moveChildren(batch), ...insertRows(opInsert, ops.map(opBindValues))])
  }

  async insertBackupBatch({ cryptoProfile, folders, notes }: BackupBatch) {
    // A duplicate that appeared after listLibraryIds must roll everything
    // back, including the crypto profile. Never upsert existing local rows.
    const pages = new ChatPageBatch()
    const rows = await Promise.all(notes.map((note) => pages.pack(noteToRow(note))))
    const statements = [
      ...insertRows(profileInsert, cryptoProfile ? [cryptoProfileBindValues(cryptoProfile)] : []),
      ...insertRows(folderInsert, folders.map(folderBindValues)),
      ...insertRows(noteInsert, rows.map(noteBindValues)),
    ]
    if (statements.length) await this.db.executeTransaction([
      ...await pages.reserve(this.db), ...statements, ...(notes.length ? [listChange()] : []),
    ])
  }

  async listAllNotes() {
    const rows = await this.db.select<StoredNoteRow>(
      `select ${noteColumns}
       from notes
       order by created_at asc`,
    )

    return (await hydrateRows(this.db, rows)).map(rowToNote)
  }

  async listNotes(ids?: readonly NoteId[]) {
    if (ids?.length === 0) return []
    const rows = await this.db.select<StoredNoteListRow>(
      `select ${noteListColumns}
       from notes
       where deleted_at is null
       ${ids ? 'and id in (select value from json_each($1))' : ''}
       order by updated_at desc`,
      ids ? [JSON.stringify(ids)] : [],
    )

    return rows.map(rowToListItem)
  }

  async firstVisibleNoteId() {
    return (await this.firstVisibleNoteHint())?.id ?? null
  }

  async firstVisibleNoteHint() {
    const [head, next] = await this.db.select<Pick<StoredNoteListRow, 'id' | 'isLocked' | 'properties' | 'updatedAt'>>(
      `select id, updated_at as updatedAt, is_locked as isLocked,
              case when is_locked = 0 then properties end as properties
       from notes where deleted_at is null order by updated_at desc limit 2`,
    )
    return head && head.updatedAt !== next?.updatedAt ? startupHint(head) : null
  }

  async folderNoteCounts() {
    const counts = await this.db.select<{ folder: string; total: number }>(
      `select parent_folder_id as folder, count(*) as total from notes
       where deleted_at is null and parent_folder_id is not null group by parent_folder_id`,
    )
    return new Map(counts.map(row => [folderIdSchema.parse(row.folder), row.total]))
  }

  async listDeletedNotes() {
    const rows = await this.db.select<StoredNoteListRow>(
      `select ${noteListColumns}
       from notes
       where deleted_at is not null
       order by deleted_at desc`,
    )

    return rows.map(rowToListItem)
  }

  async searchNoteIds(term: string) {
    const normalizedTerm = term.trim().toLocaleLowerCase()

    if (!normalizedTerm) {
      return []
    }

    // search_text was already normalized in JS on write. SQLite instr()
    // matches literal substrings (even % and _) without transferring bodies.
    // Keep JS case folding for raw Unicode titles, legacy previews and tags.
    const rows = await this.db.select<StoredNoteSearchRow & { bodyMatch: number | null }>(
      `select ${noteSearchColumns}
       from notes
       where deleted_at is null and is_locked = 0
       order by updated_at desc`,
      [normalizedTerm],
    )

    return rows
      .filter((row) => row.bodyMatch || rowMatchesSearch(row, normalizedTerm))
      .map((row) => row.id as NoteId)
  }

  private async noteRow(id: NoteId) {
    const [row] = await this.db.select<StoredNoteRow>(
      `select ${noteColumns} from notes where id = $1 limit 1`, [id],
    )
    return row
  }

  async getNote(id: NoteId) {
    const row = await this.noteRow(id)
    return row ? readCompleteNote(row, (ids) => fetchPages(this.db, ids)) : null
  }

  async getWorkspaceNote(id: NoteId, limit: number) {
    const row = await this.noteRow(id)
    if (!row) return null
    const tail = await chatTail(row, limit, (ids) => fetchPages(this.db, ids))
    if (tail) {
      return { note: rowToNote(tail.row), total: tail.total, otherParticipant: tail.otherParticipant }
    }
    const note = await readCompleteNote(row, (ids) => fetchPages(this.db, ids))
    return { note, total: 0, otherParticipant: null }
  }

  async putNote(note: LocalNote) {
    const pages = new ChatPageBatch()
    await this.write(pages, [this.noteUpsertStatement(await pages.pack(noteToRow(note)))], note.id)
  }

  async putConflict(note: LocalNote, copy: LocalNote) {
    const pages = new ChatPageBatch()
    await this.write(pages, [
      this.noteUpsertStatement(await pages.pack(noteToRow(note))),
      this.noteInsertStatement(await pages.pack(noteToRow(copy))),
      ...(!note.isLocked && copy.isLocked ? [{
        query: 'insert or replace into sync_state (key, value, updated_at) values ($1, $2, $3)',
        bindValues: [`notes:hold:${note.id}`, '1', new Date().toISOString()],
      }] : []),
    ])
  }

  async putNoteWithOp(note: LocalNote, op: SyncOperation) {
    const pages = new ChatPageBatch()
    const pair = await pages.pair(note, op)
    await this.write(pages, [this.noteUpsertStatement(pair.note), this.operationInsertStatement(pair.op)], note.id)
  }

  async putNoteWithOpReplacingNoteOps(note: LocalNote, op?: SyncOperation, copy?: LocalNote) {
    const pages = new ChatPageBatch()
    await this.write(pages, [
      this.noteUpsertStatement(await pages.pack(noteToRow(note))),
      { query: 'delete from note_ops where note_id = $1', bindValues: [note.id] },
      { query: 'delete from sync_state where key = $1', bindValues: [`notes:hold:${note.id}`] },
      ...(op ? [this.operationInsertStatement(await pages.pack(operationToRow(assertOperation(op))))] : []),
      ...(copy ? [this.noteInsertStatement(await pages.pack(noteToRow(copy)))] : []),
    ])
  }

  async hardDeleteNote(id: NoteId) {
    await this.db.executeTransaction([{ query: 'delete from notes where id = $1', bindValues: [id] }, listChange()])
  }

  async softDeleteNote(id: NoteId) {
    await this.db.executeTransaction([{
      query: 'update notes set deleted_at = $1, sync_status = $2 where id = $3',
      bindValues: [new Date().toISOString(), 'dirty', id],
    }, listChange(id)])
  }

  async softDeleteNoteWithOp(id: NoteId, deletedAt: string, op: SyncOperation) {
    const pages = new ChatPageBatch()
    await this.write(pages, [
      {
        query: `update notes
         set deleted_at = $1, sync_status = $2
         where id = $3`,
        bindValues: [deletedAt, 'dirty', id],
      },
      this.operationInsertStatement(await pages.pack(operationToRow(assertOperation(op)))),
    ])
  }

  async listFolders() {
    const rows = await this.db.select<StoredFolderRow>(
      `select ${folderColumns}
       from folders
       where deleted_at is null
       order by sort_index asc, name asc`,
    )

    return rows.map(rowToFolder)
  }

  async putFolder(folder: LocalFolder) {
    await this.db.execute(
      `${folderInsert}
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict(id) do update set
         user_id = excluded.user_id,
         name = excluded.name,
         parent_folder_id = excluded.parent_folder_id,
         sort_index = excluded.sort_index,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at,
         local_revision = excluded.local_revision,
         sync_status = excluded.sync_status,
         device_id = excluded.device_id`,
      folderBindValues(folder),
    )
  }

  async softDeleteFolder(id: FolderId, deletedAt: string) {
    await this.db.execute(
      `update folders
       set deleted_at = $1,
           updated_at = $1,
           sync_status = $2
       where id = $3`,
      [deletedAt, 'dirty', id],
    )
  }

  async enqueueOp(op: SyncOperation) {
    const pages = new ChatPageBatch()
    const row = await pages.pack(operationToRow(assertOperation(op)))
    await this.write(pages, [this.operationInsertStatement(row)], false)
  }

  async countPendingOps() {
    const [row] = await this.db.select<{ total: number }>(
      'select count(*) as total from note_ops where status = $1',
      ['pending'],
    )
    return row.total
  }

  async countFailedOps() {
    const [row] = await this.db.select<{ total: number }>(
      'select count(*) as total from note_ops where status = $1', ['failed'],
    )
    return row.total
  }

  async retryFailedOps() {
    await this.db.executeTransaction([
      {
        query: `delete from note_ops where status = 'failed'
                and exists (select 1 from notes where id = note_ops.note_id and is_locked = 1)
                and json_extract(payload, '$.note.isLocked') is not 1`,
        bindValues: [],
      },
      {
        query: `update note_ops set status = 'pending', attempt_count = 0, last_error = null
                where status = 'failed'`,
        bindValues: [],
      },
    ])
  }

  async isOpPending(opId: string) {
    const rows = await this.db.select<{ pending: number }>(
      `select 1 as pending from note_ops where op_id = $1 and status = 'pending'
       and not exists (select 1 from sync_state where key = 'notes:hold:' || note_ops.note_id)`,
      [opId],
    )
    return rows.length > 0
  }

  async listPendingOps(limit: number) {
    if (limit <= 0) return []
    // Filter before the cutoff so one held note cannot fill a whole batch
    // and a newer edit cannot overtake an earlier failed revision.
    const sendable = `status = $1
      and note_id not in (select note_id from note_ops where status = 'failed')
      and not exists (select 1 from sync_state where key = 'notes:hold:' || note_ops.note_id)`
    // Include the cutoff timestamp in full. Both probes use the existing
    // (status, created_at) index and never sort or parse JSON in SQLite.
    const rows = await this.db.select<StoredSyncOperationRow>(
      `select ${opColumns}
       from note_ops
       where ${sendable}
         and created_at <= coalesce(
           (select created_at from note_ops where ${sendable}
            order by created_at asc limit 1 offset ($2 - 1)),
           (select max(created_at) from note_ops where ${sendable})
         )
       order by created_at asc`,
      ['pending', limit],
    )

    return orderedOperations(await hydrateRows(this.db, rows), 'oldest', limit)
  }

  async listNoteOps(noteId: NoteId) {
    const rows = await this.db.select<StoredSyncOperationRow>(
      `select ${opColumns}
       from note_ops
       where note_id = $1
       order by created_at desc`,
      [noteId],
    )

    return orderedOperations(await hydrateRows(this.db, rows), 'newest')
  }

  async getNoteOp(id: NoteId, opId: string) {
    const [row] = await this.db.select<StoredSyncOperationRow>(
      `select ${opColumns} from note_ops where note_id = $1 and op_id = $2`, [id, opId],
    )
    return row ? rowToOperation((await hydrateRows(this.db, [row]))[0]) : null
  }

  async listVersions(id: NoteId) {
    // Do not materialize document or ciphertext in the WebView. The join
    // observes lock state and the active operation in the same read snapshot.
    const rows = await this.db.select<{
      opId: string; createdAt: string; changeType: string; isCurrent: number
      isLocked: number; title: string | null; preview: string | null
    }>(
      `select o.op_id as opId, o.created_at as createdAt, o.type as changeType,
              o.op_id is n.last_op_id as isCurrent,
              json_type(o.payload, '$.note.isLocked') is 'true' as isLocked,
              case when json_type(o.payload, '$.note.isLocked') = 'false'
                   then json_extract(o.payload, '$.note.title') end as title,
              case when json_type(o.payload, '$.note.isLocked') = 'false'
                   then json_extract(o.payload, '$.note.preview') end as preview
       from note_ops o join notes n on n.id = o.note_id
       where o.note_id = $1
         and (n.is_locked = 0 or json_type(o.payload, '$.note.isLocked') = 'true')
       order by o.created_at desc,
                case when json_type(o.payload, '$.note.localRevision') in ('integer', 'real')
                     then json_extract(o.payload, '$.note.localRevision') else -1 end desc,
                o.op_id collate binary asc`, [id],
    )
    return rows.map((row) => noteVersionSchema.parse({
      ...row, noteId: id, isCurrent: Boolean(row.isCurrent), isLocked: Boolean(row.isLocked),
    }))
  }

  async listNoteOpSummaries(noteId: NoteId) {
    return this.db.select<{ opId: string; createdAt: string }>(
      `select op_id as opId, created_at as createdAt
       from note_ops
       where note_id = $1
       order by created_at desc`,
      [noteId],
    )
  }

  async deleteOps(opIds: readonly string[]) {
    if (opIds.length === 0) {
      return
    }

    const placeholders = opIds.map((_, index) => `$${index + 1}`).join(', ')
    await this.db.execute(
      `delete from note_ops where op_id in (${placeholders})`,
      [...opIds],
    )
  }

  async markOpSynced(opId: string, ack?: NoteAcknowledgement) {
    const mark = {
      query: `update note_ops
              set status = $1, last_error = null
              where op_id = $2`,
      bindValues: ['synced', opId],
    }
    if (!ack) return (await this.db.execute(mark.query, mark.bindValues)).rowsAffected > 0

    const [known] = await this.db.select<{ noteId: string }>(
      'select note_id as noteId from note_ops where op_id = $1', [opId],
    )
    if (known?.noteId !== ack.noteId) return false
    await this.db.executeTransaction([
      mark,
      {
        query: `update notes
                set sync_status = 'synced', remote_revision = $1, base_remote_revision = $1
                where id = $2 and last_op_id = $3 and sync_status <> 'conflict'
                  and coalesce(remote_revision, 0) < $1 and coalesce(base_remote_revision, 0) < $1`,
        bindValues: [ack.remoteRevision, ack.noteId, opId],
      },
      listChange(ack.noteId),
    ])
    return true
  }

  async markOpFailed(opId: string, error: string) {
    await this.db.execute(
      `update note_ops
       set status = $1,
           last_error = $2,
           attempt_count = attempt_count + 1
       where op_id = $3 and status = 'pending'`,
      ['failed', error, opId],
    )
  }

  async appendAutomationEvent(event: AutomationEventRecord) {
    await this.db.execute(
      `insert into automation_events (
         id, user_id, note_id, event_type, payload, created_at, delivered_at
       )
       values ($1, $2, $3, $4, $5, $6, $7)`,
      automationEventBindValues(event),
    )
  }

  async listAutomationEvents(limit: number) {
    const rows = await this.db.select<StoredAutomationEventRow>(
      `select ${automationEventColumns}
       from automation_events
       order by created_at asc
       limit $1`,
      [limit],
    )

    return rows.map(rowToAutomationEvent)
  }

  async markAutomationEventDelivered(
    eventId: AutomationEventId,
    deliveredAt: string,
  ) {
    await this.db.execute(
      `update automation_events
       set delivered_at = $1
       where id = $2`,
      [deliveredAt, eventId],
    )
  }

  async getCryptoProfile(userId: string) {
    const rows = await this.db.select<StoredCryptoProfileRow>(
      `select ${cryptoProfileColumns}
       from crypto_profiles
       where user_id = $1
       limit 1`,
      [userId],
    )
    return rows[0] ? rowToCryptoProfile(rows[0]) : null
  }

  async setCryptoProfile(profile: LocalCryptoProfile) {
    await this.db.execute(
      `${profileInsert}
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict(user_id) do update set
         version = excluded.version,
         kdf = excluded.kdf,
         salt = excluded.salt,
         wrapped_master_key = excluded.wrapped_master_key,
         wrap_nonce = excluded.wrap_nonce,
         recovery = excluded.recovery,
         updated_at = excluded.updated_at`,
      cryptoProfileBindValues(profile),
    )
  }

  async getSyncState(key: string) {
    const rows = await this.db.select<{ value: string }>(
      'select value from sync_state where key = $1 limit 1',
      [key],
    )
    return rows[0]?.value ?? null
  }

  async setSyncState(key: string, value: string) {
    await this.db.execute(
      `insert into sync_state (key, value, updated_at)
       values ($1, $2, $3)
       on conflict(key) do update set
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [key, value, new Date().toISOString()],
    )
  }

  private async write(pages: ChatPageBatch, statements: SqlStatement[], changedId: string | false = '') {
    const reservations = await pages.reserve(this.db)
    if (changedId !== false) statements.push(listChange(changedId))
    if (!reservations.length && statements.length === 1) {
      await this.db.execute(statements[0].query, statements[0].bindValues)
      return
    }
    await this.db.executeTransaction([...reservations, ...statements])
  }

  private noteInsertStatement(note: StoredNoteRow): SqlStatement {
    return {
      query: `${noteInsert}
       values (
         $1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21
       )`,
      bindValues: noteBindValues(note),
    }
  }

  private noteUpsertStatement(note: StoredNoteRow): SqlStatement {
    const insert = this.noteInsertStatement(note)
    return {
      ...insert,
      query: `${insert.query}
       on conflict(id) do update set
         user_id = excluded.user_id,
         schema_version = excluded.schema_version,
         title = excluded.title,
         preview = excluded.preview,
         is_locked = excluded.is_locked,
         document = excluded.document,
         properties = excluded.properties,
         search_text = excluded.search_text,
         encrypted_payload = excluded.encrypted_payload,
         encryption = excluded.encryption,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at,
         parent_folder_id = excluded.parent_folder_id,
         local_revision = excluded.local_revision,
         remote_revision = excluded.remote_revision,
         base_remote_revision = excluded.base_remote_revision,
         sync_status = excluded.sync_status,
         last_op_id = excluded.last_op_id,
         device_id = excluded.device_id`,
    }
  }

  private operationInsertStatement(op: StoredSyncOperationRow): SqlStatement {
    return {
      query: `${opInsert}
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      bindValues: opBindValues(op),
    }
  }
}

export function createSqliteNotesStore(db: SqlDatabase): SqliteNotesStore {
  return new SqliteNotesStore(db)
}

export async function initializeSqliteNotesStore(db: SqlDatabase): Promise<void> {
  const schemaStatements = sqliteSchema
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)
  const tableStatements = schemaStatements.filter(
    (statement) => !/^create\s+(?:unique\s+)?index\b/i.test(statement),
  )
  const indexStatements = schemaStatements.filter((statement) =>
    /^create\s+(?:unique\s+)?index\b/i.test(statement),
  )

  // Existing databases can predate columns used by newer indexes. Create the
  // tables first, migrate their columns, and only then create dependent
  // indexes; otherwise SQLite aborts startup before migrations can run.
  await runSqlStatements(db, tableStatements.join(';'))
  await ensureSqliteNotesMigrations(db)
  await runSqlStatements(db, indexStatements.join(';'))
  await installPageTriggers(db)
}

async function ensureSqliteNotesMigrations(db: SqlDatabase): Promise<void> {
  const columns = await db.select<{ name: string }>('pragma table_info(notes)')
  const hasParentFolderId = columns.some((column) => column.name === 'parent_folder_id')
  const hasProperties = columns.some((column) => column.name === 'properties')
  const hasSearchText = columns.some((column) => column.name === 'search_text')

  if (!hasParentFolderId) {
    await db.execute('alter table notes add column parent_folder_id text')
  }

  if (!hasProperties) {
    await db.execute('alter table notes add column properties text')
  }

  const cryptoColumns = await db.select<{ name: string }>(
    'pragma table_info(crypto_profiles)',
  )

  if (!cryptoColumns.some((column) => column.name === 'recovery')) {
    // Profiles created before recovery keys keep a null recovery wrap and can
    // only be unlocked with their master password.
    await db.execute('alter table crypto_profiles add column recovery text')
  }

  if (!hasSearchText) {
    // Existing rows keep a null search_text and fall back to preview matching
    // until their next save rewrites the row with the full body.
    await db.execute('alter table notes add column search_text text')
  }
}

export async function createTauriSqliteNotesStore(
  connectionString?: string,
): Promise<SqliteNotesStore> {
  const db = await loadTauriSqliteDatabase(connectionString)
  await initializeSqliteNotesStore(db)
  return new SqliteNotesStore(db)
}
