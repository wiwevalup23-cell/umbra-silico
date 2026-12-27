import {
  localNoteSchema,
  type ConflictRecord,
  type LocalNote,
  type RemoteNoteChange,
} from '@/shared/contracts'

export type ConflictClock = () => string

export type RemoteChangeDecision =
  | { action: 'apply' }
  | { action: 'conflict'; conflict: ConflictRecord }
  | { action: 'skip' }

export function extractRemoteNote(change: RemoteNoteChange): LocalNote | null {
  if (
    !change.payload ||
    typeof change.payload !== 'object' ||
    Array.isArray(change.payload) ||
    change.payload.kind !== 'note.snapshot'
  ) {
    return null
  }

  const notePayload = change.payload.note

  if (!notePayload || typeof notePayload !== 'object' || Array.isArray(notePayload)) {
    return null
  }

  const note = localNoteSchema.parse(notePayload)
  if (note.id !== change.noteId) throw new Error('Remote note ID does not match the snapshot.')
  return note
}

function isLocalDirty(note: LocalNote): boolean {
  return (
    note.syncStatus === 'dirty' ||
    note.syncStatus === 'syncing' ||
    note.syncStatus === 'error'
  )
}

export function decideRemoteChange(
  localNote: LocalNote | null,
  change: RemoteNoteChange,
  clock: ConflictClock,
  remoteNote = extractRemoteNote(change),
): RemoteChangeDecision {
  if (!localNote) {
    return { action: 'apply' }
  }

  const knownRevision = localNote.remoteRevision ?? localNote.baseRemoteRevision ?? 0

  if (change.serverRevision <= knownRevision) {
    return { action: 'skip' }
  }

  // Locking erases earlier plaintext operations. A late echo can no longer
  // be recognised by op ID, and must never recreate a plaintext copy.
  if ((localNote.syncStatus === 'conflict' || localNote.isLocked) && !remoteNote?.isLocked) {
    return { action: 'skip' }
  }

  if (localNote.syncStatus !== 'conflict' && !isLocalDirty(localNote)) {
    return { action: 'apply' }
  }

  return {
    action: 'conflict',
    conflict: {
      detectedAt: clock(),
      localRevision: localNote.localRevision,
      noteId: localNote.id,
      remoteRevision: change.serverRevision,
    },
  }
}
