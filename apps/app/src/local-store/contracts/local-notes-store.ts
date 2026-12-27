import type {
  AutomationEventStore,
  LocalCryptoProfile,
  LocalFolder,
  LocalNote,
  NoteId,
  NoteListItem,
  SyncOperation,
  FolderId,
} from '@/shared/contracts'

export type NoteOpSummary = {
  opId: string
  createdAt: string
}

export type NoteAcknowledgement = { noteId: NoteId; remoteRevision: number }

/**
 * Extending the automation port rather than restating its three methods keeps
 * the two from drifting: the event bus is typed against `AutomationEventStore`
 * and never learns that a local store exists.
 */
export interface LocalNotesStore extends AutomationEventStore {
  /** Whole notes including deleted ones; used for backups, not for lists. */
  listAllNotes(): Promise<LocalNote[]>
  listNotes(): Promise<NoteListItem[]>
  listDeletedNotes(): Promise<NoteListItem[]>
  /**
   * Ids of live notes whose title, body or tags contain `term`. Searching in
   * the store keeps note bodies out of the list path: only this call reads
   * them, and only while the user is actually searching.
   */
  searchNoteIds(term: string): Promise<NoteId[]>
  getNote(id: NoteId): Promise<LocalNote | null>
  putNote(note: LocalNote): Promise<void>
  /** Commit the conflict marker and a new, non-overwriting peer copy together. */
  putConflict(note: LocalNote, copy: LocalNote): Promise<void>
  putNoteWithOp(note: LocalNote, op: SyncOperation): Promise<void>
  /** A remote lock does not produce an outgoing operation. */
  putNoteWithOpReplacingNoteOps(note: LocalNote, op?: SyncOperation, copy?: LocalNote): Promise<void>
  hardDeleteNote(id: NoteId): Promise<void>
  softDeleteNote(id: NoteId): Promise<void>
  softDeleteNoteWithOp(id: NoteId, deletedAt: string, op: SyncOperation): Promise<void>
  listFolders(): Promise<LocalFolder[]>
  putFolder(folder: LocalFolder): Promise<void>
  softDeleteFolder(id: FolderId, deletedAt: string): Promise<void>
  enqueueOp(op: SyncOperation): Promise<void>
  /** Count the full pending outbox without materializing note snapshots. */
  countPendingOps(): Promise<number>
  countFailedOps(): Promise<number>
  /** Re-open the retry budget only on explicit user request. */
  retryFailedOps(): Promise<void>
  isOpPending(opId: string): Promise<boolean>
  /** Sendable rows only. Exclude held notes and edits behind a failed send before limiting. */
  listPendingOps(limit: number): Promise<SyncOperation[]>
  /** Every retained operation for a note, newest first. */
  listNoteOps(noteId: NoteId): Promise<SyncOperation[]>
  /**
   * Just the identity and age of a note's operations, newest first. Retention
   * only needs those two fields, and deserializing every full snapshot to get
   * them costs hundreds of milliseconds on a large chat.
   */
  listNoteOpSummaries(noteId: NoteId): Promise<NoteOpSummary[]>
  deleteOps(opIds: readonly string[]): Promise<void>
  /** True only for a known local operation. Update matching note metadata atomically. */
  markOpSynced(opId: string, ack?: NoteAcknowledgement): Promise<boolean>
  markOpFailed(opId: string, error: string): Promise<void>
  getCryptoProfile(userId: string): Promise<LocalCryptoProfile | null>
  setCryptoProfile(profile: LocalCryptoProfile): Promise<void>
  getSyncState(key: string): Promise<string | null>
  setSyncState(key: string, value: string): Promise<void>
}
