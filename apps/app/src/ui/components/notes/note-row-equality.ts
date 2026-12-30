import type { NoteListItem } from '@/shared/contracts/note'

function sameValues(a?: string[], b?: string[]) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((item, i) => item === b[i])
}

function sameContent(a: NoteListItem, b: NoteListItem) {
  return a.id === b.id && a.title === b.title && a.preview === b.preview &&
    a.updatedAt === b.updatedAt && a.isLocked === b.isLocked && a.kind === b.kind &&
    a.parentFolderId === b.parentFolderId &&
    a.propertyStatus === b.propertyStatus && sameValues(a.propertyMarkers, b.propertyMarkers) &&
    sameValues(a.tags, b.tags)
}

export function sameNoteListItem(a: NoteListItem, b: NoteListItem) {
  return a === b || (a.syncStatus === b.syncStatus && sameContent(a, b))
}

// NoteCard renders no badge or extra line for either local dirty or synced.
// Its data-sync-status attribute still needs the full comparison above.
export function sameHeight(a: NoteListItem, b: NoteListItem) {
  return sameNoteListItem(a, b) || (
    ((a.syncStatus === 'dirty' && b.syncStatus === 'synced') ||
      (a.syncStatus === 'synced' && b.syncStatus === 'dirty')) && sameContent(a, b)
  )
}
