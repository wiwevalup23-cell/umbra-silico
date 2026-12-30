import { listChangeKey, type LocalNotesStore } from '@/local-store/contracts'
import { noteIdSchema, type NoteId, type NoteListItem, type NoteListQuery } from '@/shared/contracts'

/** A single changed row can be reinserted without revalidating all its neighbours.
 * Ties belong to the adapter. A filtered-out, deleted or missing row disappears. */
function replaceRow(rows: NoteListItem[], id: NoteId, item?: NoteListItem) {
  const previous = rows.findIndex(row => row.id === id)
  if (!item && previous < 0) return rows
  const next = rows.slice()
  if (previous >= 0) next.splice(previous, 1)
  if (item) {
    let low = 0
    let high = next.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const comparison = item.updatedAt.localeCompare(next[mid].updatedAt)
      if (comparison === 0) return null
      if (comparison > 0) high = mid
      else low = mid + 1
    }
    next.splice(low, 0, item)
  }
  return next
}

export function sameNoteList(previous: NoteListItem[], next: NoteListItem[]) {
  if (previous === next) return true
  return previous.length === next.length && previous.every((row, index) => {
    const other = next[index]
    return row === other || (row.id === other.id && JSON.stringify(row) === JSON.stringify(other))
  })
}

/** Keep the generation with the exact array that was returned, never a mutable
 * "last read" field. A late or discarded read cannot advance the accepted one. */
export function createListReader(
  store: LocalNotesStore,
  query: NoteListQuery,
  hasSessions: () => boolean,
  load: (ids?: NoteId[]) => Promise<NoteListItem[]>,
) {
  const generation = new WeakMap<NoteListItem[], number>()
  return async (previous?: NoteListItem[]) => {
    // Search depends on body matches. Unfiled includes orphan folders. Session
    // plaintext can expire without a database change. Always rebuild these views.
    if (query.search?.trim() || query.folderId === null || hasSessions()) return load()

    // Read the counter BEFORE the rows. If a write races this read, the stamp
    // can lag behind the rows (conservative), but can never get ahead of them.
    const stamp = await store.getSyncState(listChangeKey) ?? '0:'
    const separator = stamp.indexOf(':')
    const version = Number(stamp.slice(0, separator))
    if (separator <= 0 || !Number.isSafeInteger(version) || version < 0) return load()
    let result: NoteListItem[] | null = null
    if (previous && generation.get(previous) === version - 1 && !hasSessions()) {
      const changed = noteIdSchema.safeParse(stamp.slice(separator + 1))
      if (changed.success) {
        const [row] = await load([changed.data])
        if (!hasSessions()) result = replaceRow(previous, changed.data, row)
      }
    }
    const rows = result ?? await load()
    if (!hasSessions()) generation.set(rows, version)
    return rows
  }
}
