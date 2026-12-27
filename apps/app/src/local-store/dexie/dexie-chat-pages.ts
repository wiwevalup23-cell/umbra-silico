import {
  chatPageIds, hydrateChatPage, hydrateChatRow, inlineChatPage,
  packChatRow, type ChatPageRow,
} from '@/local-store/chat-pages'
import type { StoredNoteRow, StoredSyncOperationRow } from '@/local-store/contracts'
import type { SiliconDexieDatabase } from '@/local-store/dexie/dexie-db'

type Row = StoredNoteRow | StoredSyncOperationRow
type Packed = { row: Row; pages: ChatPageRow[] }
export type PageReference = { owner: string; noteId: string; ids: string[] }

export async function fetchPages(db: SiliconDexieDatabase, ids: string[]) {
  const pages = new Map<string, ChatPageRow>()
  for (const page of await db.chatPages.bulkGet([...new Set(ids)])) {
    if (page) pages.set(page.id, page)
  }
  return pages
}

export async function readRows<T extends Row>(db: SiliconDexieDatabase, rows: T[]) {
  const keys = rows.flatMap(chatPageIds)
  if (!keys.length) return rows
  const pages = await fetchPages(db, keys)
  return rows.map((row) => hydrateChatRow(row, pages))
}

export async function readPage(db: SiliconDexieDatabase, id: string, index: number) {
  if (!Number.isInteger(index) || index < 0) return null
  return db.transaction('r', db.notes, db.chatPages, async () => {
    const row = await db.notes.get(id)
    if (!row || row.isLocked) return null
    const keys = chatPageIds(row)
    if (!keys.length) return inlineChatPage(row, index)
    if (index >= keys.length) return null
    const page = await db.chatPages.get(keys[index])
    if (!page) throw new Error('Missing chat page.')
    return hydrateChatPage(row, index, page)
  })
}

function owner(row: Row) {
  return 'opId' in row ? 'op:' + row.opId : 'note:' + row.id
}

// Called inside the caller's IndexedDB write transaction. A page survives while
// either the current document or any retained operation still references it.
export async function updatePages(
  db: SiliconDexieDatabase, writes: Packed[],
  options: { remove?: string[]; insertOnly?: boolean } = {},
) {
  const { chatPages, chatRefs } = db
  const replacing = [...(options.remove ?? [])]
  const added = new Map<string, ChatPageRow>()
  const refs: PageReference[] = []
  for (const { row, pages } of writes) {
    // Operations are append-only. Only the current note can displace an old link.
    if (!options.insertOnly && 'id' in row) replacing.push(owner(row))
    if (!pages.length) continue
    for (const page of pages) added.set(page.id, page)
    // packChatPair supplies the union of pages. Each manifest owns only its own subset.
    const ids = [...new Set(chatPageIds(row))]
    if (ids.length) refs.push({ owner: owner(row), noteId: 'id' in row ? row.id : row.noteId, ids })
  }
  const old = replacing.length
    ? await chatRefs.where(':id').anyOf(replacing).toArray()
    : []
  if (!old.length && !refs.length) return
  if (old.length) await chatRefs.bulkDelete(old.map((ref) => ref.owner))
  if (refs.length) {
    const notes = [...new Set(refs.map((ref) => ref.noteId))]
    const existing = notes.length === 1
      ? chatPages.where('noteId').equals(notes[0])
      : chatPages.where('noteId').anyOf(notes)
    // Reuse immutable pages without cloning their message data into JS again.
    const known = new Set(await existing.primaryKeys())
    await chatPages.bulkAdd([...added.values()].filter((page) => !known.has(page.id)))
    await chatRefs.bulkAdd(refs)
  }
  const removed = [...new Set(old.flatMap((ref) => ref.ids))].filter((id) => !added.has(id))
  if (removed.length) {
    const counts = await Promise.all(removed.map((id) => chatRefs.where('ids').equals(id).count()))
    await chatPages.bulkDelete(removed.filter((_, i) => counts[i] === 0))
  }
}

// Only valid when replacing *all* snapshots, including the current note.
export async function clearPages(db: SiliconDexieDatabase, id: string) {
  await db.chatRefs.where('noteId').equals(id).delete()
  await db.chatPages.where('noteId').equals(id).delete()
}

export async function migratePages(
  db: SiliconDexieDatabase, id: string, mode: 'paged' | 'inline',
) {
  const { notes, noteOps, chatPages, chatRefs } = db
  const tables = [notes, noteOps, chatPages, chatRefs]
  const load = async () => ({
    note: await notes.get(id),
    ops: await noteOps.where('noteId').equals(id).toArray(),
  })
  const snapshot = await db.transaction('r', tables, async () => {
    const raw = await load()
    if (raw.note?.isLocked || (!raw.note && !raw.ops.length)) return null
    if (mode === 'inline') {
      const current = raw.note ? (await readRows(db, [raw.note]))[0] : null
      const retained = await readRows(db, raw.ops)
      return { raw, current, retained }
    }
    // Already-paged snapshots share physical records. Re-expanding the entire
    // history here would undo that memory saving on every migration retry.
    return { raw, current: raw.note, retained: raw.ops }
  })
  if (!snapshot) return

  // Web Crypto cannot be awaited inside a live IndexedDB transaction. Check all
  // source rows again under a write lock, including acknowledgements and pruning.
  async function encode<T extends Row>(row: T) {
    return mode === 'paged' && !chatPageIds(row).length ? packChatRow(row) : { row, pages: [] }
  }
  const changed = snapshot.current ? await encode(snapshot.current) : null
  const current = snapshot.raw.note?.document === changed?.row.document ? null : changed
  const ops = (await Promise.all(snapshot.retained.map(encode)))
    .filter((op, i) => op.row.payload !== snapshot.raw.ops[i].payload)
  if (!current && !ops.length) return
  await db.transaction('rw', tables, async () => {
    if (JSON.stringify(snapshot.raw) !== JSON.stringify(await load())) {
      throw new Error('Chat changed during migration. Please retry.')
    }
    if (mode === 'inline') await clearPages(db, id)
    else await updatePages(db, current ? [current, ...ops] : ops, { insertOnly: true })
    if (current) await notes.put(current.row)
    await noteOps.bulkPut(ops.map((op) => op.row))
  })
}
