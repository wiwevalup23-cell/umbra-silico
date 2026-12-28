import {
  chatPageIds,
  hydrateChatPage,
  hydrateChatRow,
  inlineChatPage,
  packStoredPair,
  packChatRow,
  type ChatPageRow,
} from '@/local-store/chat-pages'
import { insertRows, requireSnapshot } from '@/local-store/sqlite/sqlite-batches'
import type { SqlDatabase, SqlStatement } from '@/local-store/sqlite/sqlite-driver'
import type { LocalNote, NoteId, SyncOperation } from '@/shared/contracts'

type DocumentRow = { id: string; document: string | null; isLocked: number }
type OperationRow = { opId: string; noteId: string; payload: string }
type Source = DocumentRow | OperationRow

/**
 * Count owners, not occurrences: repeated identical chunks in a document
 * share one reference. Reserve new owners before releasing the old ones.
 * SQLite runs these triggers inside the writer's transaction, including on
 * lock, purge, history pruning and rollback to inline storage.
 */
export async function installPageTriggers(db: SqlDatabase) {
  const owners = [
    { table: 'notes', field: 'document', id: 'id', path: '$' },
    { table: 'note_ops', field: 'payload', id: 'note_id', path: '$.note.document' },
  ]
  for (const { table, field, id, path } of owners) {
    for (const event of ['delete', 'update']) {
      const action = event === 'delete' ? 'delete' : `update of ${field}`
      // Send each complete trigger directly. Splitting on semicolons would
      // break the trigger body. Ordinary rows never require JSON decoding.
      await db.execute(`create trigger if not exists release_${table}_pages_${event}
        after ${action} on ${table}
        when instr(old.${field}, '"chatPages":1') > 0
        begin
          update chat_pages set refs = refs - 1
          where note_id = old.${id} and id in (
            select value from json_each(old.${field}, '${path}.ids')
            where json_extract(old.${field}, '${path}.chatPages') = 1
          );
          delete from chat_pages where note_id = old.${id} and refs = 0;
        end`)
    }
  }
}

export class ChatPageBatch {
  private readonly pages = new Map<string, ChatPageRow & { refs: number }>()

  async pack<T extends Source>(source: T): Promise<T> {
    const { row, pages } = await packChatRow(source)
    for (const page of pages) {
      const previous = this.pages.get(page.id)
      if (previous) previous.refs++
      else this.pages.set(page.id, { ...page, refs: 1 })
    }
    return row
  }

  async pair(note: LocalNote, op: SyncOperation) {
    const packed = await packStoredPair(note, op)
    if (packed.pages.length) {
      const live = new Set(chatPageIds(packed.note))
      const history = new Set(chatPageIds(packed.op))
      for (const page of packed.pages) {
        const refs = Number(live.has(page.id)) + Number(history.has(page.id))
        const previous = this.pages.get(page.id)
        if (previous) previous.refs += refs
        else this.pages.set(page.id, { ...page, refs })
      }
    }
    return packed
  }

  async reserve(db: SqlDatabase): Promise<SqlStatement[]> {
    if (!this.pages.size) return []
    // Transfer only new chunks over IPC. Guard the existence of reused pages
    // again inside the transaction in case of concurrent pruning or locking.
    const stored = await db.select<{ id: string }>(
      'select id from chat_pages where id in (select value from json_each($1))',
      [JSON.stringify([...this.pages.keys()])],
    )
    const oldIds = new Set(stored.map(({ id }) => id))
    const reused = []
    const added = []
    for (const { id, noteId, data, refs } of this.pages.values()) {
      if (oldIds.has(id)) reused.push({ id, noteId, refs })
      else added.push([id, noteId, data, refs])
    }
    const statements = insertRows('insert into chat_pages (id, note_id, data, refs)', added)
    if (reused.length) {
      statements.push({
        query: `update chat_pages set refs = refs + json_extract(delta.value, '$.refs')
                from json_each($1) as delta
                where chat_pages.id = json_extract(delta.value, '$.id')
                  and chat_pages.note_id = json_extract(delta.value, '$.noteId')`,
        bindValues: [JSON.stringify(reused)],
      }, requireSnapshot('changes() = $1', [reused.length]))
    }
    return statements
  }
}

export async function fetchPages(db: SqlDatabase, ids: string[]) {
  const rows = await db.select<ChatPageRow>(
    `select id, note_id as noteId, data from chat_pages
     where id in (select value from json_each($1))`,
    [JSON.stringify(ids)],
  )
  return new Map(rows.map((page) => [page.id, page]))
}

export async function hydrateRows<T extends Source>(db: SqlDatabase, rows: T[]): Promise<T[]> {
  const ids = new Set(rows.flatMap(chatPageIds))
  if (!ids.size) return rows
  const pages = await fetchPages(db, [...ids])
  return rows.map((row) => hydrateChatRow(row, pages))
}

async function documentRow(db: SqlDatabase, id: NoteId) {
  const [row] = await db.select<DocumentRow>(
    'select id, document, is_locked as isLocked from notes where id = $1', [id],
  )
  return row
}

export async function readPage(db: SqlDatabase, id: NoteId, index: number) {
  if (!Number.isSafeInteger(index) || index < 0) return null
  // Resolve the manifest and the requested immutable page in one read
  // snapshot. A simultaneous edit or lock cannot tear the pair apart.
  const [row] = await db.select<DocumentRow & { pageId: string | null; data: string | null }>(
    `select n.id, n.document, n.is_locked as isLocked, p.id as pageId, p.data
     from notes n left join chat_pages p
       on p.id = json_extract(n.document, '$.ids[' || cast($1 as integer) || ']')
      and p.note_id = n.id
     where n.id = $2 and n.is_locked = 0`,
    [index, id],
  )
  if (!row) return null
  const ids = chatPageIds(row)
  if (!ids.length) return inlineChatPage(row, index)
  if (index >= ids.length) return null
  if (!row.pageId || !row.data) throw new Error('Missing chat page.')
  return hydrateChatPage(row, index, { id: row.pageId, noteId: id, data: row.data })
}

/**
 * Convert the current row and retained operations together without touching
 * revision, sync or search fields. Verify the original bytes in the same
 * native transaction, since a lock or prune may race the off-DB conversion.
 */
export async function migratePages(db: Required<SqlDatabase>, id: NoteId, mode: 'inline' | 'paged') {
  const current = await documentRow(db, id)
  if (current?.isLocked) return
  const history = await db.select<OperationRow>(
    'select op_id as opId, note_id as noteId, payload from note_ops where note_id = $1', [id],
  )
  const sources: Source[] = current ? [current, ...history] : history
  const batch = new ChatPageBatch()
  const updated = mode === 'inline'
    ? await hydrateRows(db, sources)
    : await Promise.all(sources.map((row) => batch.pack(row)))
  const writes: SqlStatement[] = []
  for (const [i, row] of updated.entries()) {
    const old = sources[i]
    if (old === row) continue
    if ('payload' in row && 'payload' in old) {
      writes.push({
        query: 'update note_ops set payload = $1 where op_id = $2 and note_id = $3 and payload = $4',
        bindValues: [row.payload, row.opId, id, old.payload],
      })
    } else if ('document' in row && 'document' in old) {
      writes.push({
        query: 'update notes set document = $1 where id = $2 and document is $3 and is_locked = 0',
        bindValues: [row.document, id, old.document],
      })
    } else {
      throw new Error('Mismatched chat owner.')
    }
    writes.push(requireSnapshot('changes() = 1', []))
  }
  if (!writes.length) return
  await db.executeTransaction([
    requireSnapshot(`(select count(*) from note_ops where note_id = $1) = $2
      and (select document from notes where id = $1) is $3`,
    [id, history.length, current?.document ?? null]),
    ...await batch.reserve(db),
    ...writes,
  ])
}
