import type { ChatWindow } from '@/shared/contracts/chat'
import type { LiveQuery } from '@/repository/contracts/live-query'
import type {
  ConflictRecord,
  CreateNoteInput,
  FolderId,
  FolderTreeNode,
  LocalCryptoProfile,
  LocalFolder,
  LockCredentials,
  NoteDetail,
  NoteId,
  NoteListItem,
  NoteListQuery,
  NoteVersion,
  RemoteNoteChange,
  SyncOperation,
  UnlockCredentials,
  UnlockedNoteSession,
  UpdateNotePatch,
} from '@/shared/contracts'

/**
 * `recoveryKey` is non-null only on the lock that created the vault, which is
 * the single moment the key can be shown: it is never stored in clear.
 */
export type LockNoteResult = {
  recoveryKey: string | null
}

/** Raw library contents, for building and restoring a backup bundle. */
export type NoteBackupData = {
  cryptoProfile: LocalCryptoProfile | null
  folders: LocalFolder[]
  notes: NoteDetail[]
}

export type NoteBackupRestoreReport = {
  cryptoProfileRestored: boolean
  foldersAdded: number
  foldersSkipped: number
  notesAdded: number
  notesSkipped: number
}

export type NoteWriteSession = {
  update(patch: UpdateNotePatch): Promise<number>
  close(): void
}

export type WorkspaceNote = NoteDetail & { chatWindow?: ChatWindow }

export interface NoteRepository {
  /** Display-only chat window. Edits, attachments, history and sync use complete documents. */
  liveWorkspaceNote?(noteId: NoteId): LiveQuery<WorkspaceNote | null>
  firstVisibleNoteId?(): Promise<NoteId | null>
  /** Load editor code only. Never open content or infer an unlock session from this hint. */
  firstVisibleNoteHint?(): Promise<{ id: NoteId; preloadEditor: boolean } | null>
  liveNoteList(query?: NoteListQuery): LiveQuery<NoteListItem[]>
  liveTrashList(): LiveQuery<NoteListItem[]>
  liveFolderTree(): LiveQuery<FolderTreeNode[]>
  liveNote(noteId: NoteId): LiveQuery<NoteDetail | null>
  getNote(noteId: NoteId): Promise<NoteDetail | null>

  createNote(input: CreateNoteInput): Promise<NoteId>
  createFolder(input: { name: string; parentFolderId?: FolderId | null }): Promise<FolderId>
  deleteFolder(folderId: FolderId): Promise<void>
  moveFolder(folderId: FolderId, parentFolderId: FolderId | null): Promise<void>
  moveNoteToFolder(noteId: NoteId, folderId: FolderId | null): Promise<void>
  renameFolder(folderId: FolderId, name: string): Promise<void>
  /**
   * Applies the patch and answers with the `localRevision` it produced.
   *
   * A writer that keeps that number can tell its own change coming back
   * through a live query from someone else's. The editor needs exactly that:
   * it holds a draft the store has not seen, so it must refuse an incoming
   * document that is only the echo of its last save, while still accepting one
   * that is genuinely newer — a version restored from history, say. Comparing
   * the documents cannot answer it, because a delivery still in flight and a
   * delivery that is newer both differ from what the editor holds. Only the
   * order of writes can.
   */
  updateNote(noteId: NoteId, patch: UpdateNotePatch): Promise<number>
  /** One per mounted editor. Capture it before scheduling either field's autosave. */
  openWriteSession(noteId: NoteId): NoteWriteSession
  deleteNote(noteId: NoteId): Promise<void>
  purgeNote(noteId: NoteId): Promise<void>
  restoreNote(noteId: NoteId): Promise<void>

  /** A caller that prepared images owns their commit/rollback. Direct calls
   * complete the full transition before returning. */
  lockNote(noteId: NoteId, credentials: LockCredentials, options?: { callerPreparedImages: true }): Promise<LockNoteResult>
  unlockNoteForSession(
    noteId: NoteId,
    credentials: UnlockCredentials,
  ): Promise<UnlockedNoteSession>

  readBackupData(): Promise<NoteBackupData>
  /** Adds what is missing and never overwrites or deletes existing notes. */
  restoreBackupData(data: NoteBackupData): Promise<NoteBackupRestoreReport>

  listNoteVersions(noteId: NoteId): Promise<NoteVersion[]>
  restoreNoteVersion(noteId: NoteId, opId: string): Promise<void>

  countPendingOps(): Promise<number>
  countFailedOps(): Promise<number>
  /** Re-open the retry budget only on explicit user request. */
  retryFailedOps(): Promise<void>
  isOpPending(noteId: NoteId, opId: string): Promise<boolean>
  /** A failed send or unresolved remote lock holds only the affected note. */
  getPendingOps(limit: number): Promise<SyncOperation[]>
  getLastServerRevision(): Promise<number>
  /** Acknowledge only a known local operation. Never replay its snapshot. */
  markOpSynced(opId: string, remoteRevision: number, noteId: NoteId): Promise<boolean>
  markOpFailed(opId: string, error: string): Promise<void>
  setLastServerRevision(remoteRevision: number): Promise<void>

  /** False means the decision raced a local write and needs re-evaluation. */
  applyRemoteChange(change: RemoteNoteChange, expected?: NoteDetail | null): Promise<boolean>
  markConflict(
    noteId: NoteId,
    conflict: ConflictRecord,
    remoteChange?: RemoteNoteChange,
    expected?: NoteDetail,
  ): Promise<boolean>
}
