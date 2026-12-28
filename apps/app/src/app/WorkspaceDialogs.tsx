import { lazy, Suspense, useRef } from 'react'
import type { FolderId, NoteDetail, NoteId, NoteListItem } from '@/shared/contracts'
import { noteTemplates, type NoteTemplateId } from '@/shared/note-templates'
import {
  ConfirmationDialog,
  PromptDialog,
  RetroDialogShell,
} from '@/ui/components/silicon'
import { LockModal } from '@/ui/components/notes/LockModal'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import type { FoldersViewModel } from '@/viewmodel'
import { customBackgroundValue } from '@/shared/backgrounds'
import {
  createStaticLiveQuery,
  useBackupViewModel,
  useLiveQuery,
  useLiveQueryLoading,
  useOwnedLiveQuery,
  useCustomBackground,
  useLockModalViewModel,
  useNoteHistoryViewModel,
  useOverlayActions,
  useWorkspaceOverlay,
} from '@/viewmodel'
import { useSettings } from '@/viewmodel/useSettings'
import {
  useImageRepository,
  useNoteRepository,
} from '@/viewmodel/repository-hooks'
import { useSyncEngine } from '@/viewmodel/sync-engine-hooks'
import { useTranslation } from '@/ui/i18n/use-translation'

const TelegramImportDialog = lazy(async () => ({
  default: (await import('@/ui/components/chat')).TelegramImportDialog,
}))
const MoveToFolderDialog = lazy(async () => ({
  default: (await import('@/ui/components/notes/MoveToFolderDialog')).MoveToFolderDialog,
}))
const NoteHistoryDialog = lazy(async () => ({
  default: (await import('@/ui/components/notes/NoteHistoryDialog')).NoteHistoryDialog,
}))
const QuickSwitcher = lazy(async () => ({
  default: (await import('@/ui/components/notes/QuickSwitcher')).QuickSwitcher,
}))
const TemplatePicker = lazy(async () => ({
  default: (await import('@/ui/components/notes/TemplatePicker')).TemplatePicker,
}))
const SettingsModal = lazy(async () => ({
  default: (await import('@/ui/components/silicon/SettingsModal')).SettingsModal,
}))
const BackupPanel = lazy(async () => ({
  default: (await import('@/ui/components/silicon/BackupPanel')).BackupPanel,
}))

export type UnsavedDraftPrompt = {
  isRetrying: boolean
  onDiscard: () => void
  onRetry: () => void
  onStay: () => void
}

export type WorkspaceDialogsProps = {
  activeNote: NoteDetail | null
  visibleNotes: NoteListItem[]
  isFiltered: boolean
  isListLoading: boolean
  destinationFolderLabel: string
  /**
   * Passed down rather than re-read here: calling useFoldersViewModel again
   * would register a second folder-tree live query, so every folder change
   * would be read from the store twice.
   */
  foldersViewModel: FoldersViewModel
  onCreateNote: (template?: NoteTemplateId) => void
  onOpenLockedNote: (noteId: NoteId) => void
  onOpenNote: (noteId: NoteId) => void
  onMoveNote: (noteId: NoteId, folderId: FolderId | null) => Promise<boolean>
  onOpenTrash: () => void
  onRestoreVersion: (noteId: NoteId, restore: () => Promise<boolean>) => void
  unsavedPrompt?: UnsavedDraftPrompt | null
}

/**
 * Every modal surface, rendered from the overlay store.
 *
 * This is the only component that subscribes to which overlay is open, so
 * opening one re-renders the dialogs rather than the whole workspace behind
 * them. The lock modal is the exception: it follows the note being locked, not
 * a UI intent, so it keeps its own view model.
 */
export function WorkspaceDialogs({
  activeNote,
  visibleNotes,
  isFiltered,
  isListLoading,
  destinationFolderLabel,
  foldersViewModel,
  onCreateNote,
  onOpenLockedNote,
  onOpenNote,
  onOpenTrash,
  onRestoreVersion,
  onMoveNote,
  unsavedPrompt = null,
}: WorkspaceDialogsProps) {
  const { t } = useTranslation()
  const retrySaveButtonRef = useRef<HTMLButtonElement>(null)
  const overlay = useWorkspaceOverlay()
  const { close, open } = useOverlayActions()
  const lockModalViewModel = useLockModalViewModel()
  const backupViewModel = useBackupViewModel()
  const customBackground = useCustomBackground()
  const { settings, updateSetting } = useSettings()
  const noteRepository = useNoteRepository()
  // Only the switcher can browse outside the current filter. A move can
  // also target the open editor while it is hidden by the filter.
  const needsLibrary = isFiltered && (overlay.kind === 'quickSwitcher' ||
    (overlay.kind === 'moveNote' && !visibleNotes.some((note) => note.id === overlay.noteId)))
  const libraryQuery = useOwnedLiveQuery(
    () => needsLibrary ? noteRepository.liveNoteList() : createStaticLiveQuery<NoteListItem[]>([]),
    [needsLibrary, noteRepository],
  )
  const library = useLiveQuery(libraryQuery)
  const libraryLoading = useLiveQueryLoading(libraryQuery)
  // Until the first result, Enter would otherwise trigger "New note".
  const switcherReady = !(needsLibrary ? libraryLoading : isListLoading)
  const allNotes = needsLibrary ? library : visibleNotes
  const imageRepository = useImageRepository()
  const syncEngine = useSyncEngine()
  // History is read only while its dialog is open; passing null keeps the op
  // log out of the hot path the rest of the time.
  const noteHistoryViewModel = useNoteHistoryViewModel(
    overlay.kind === 'history' ? activeNote?.id ?? null : null,
  )

  return (
    <Suspense fallback={null}>
      {overlay.kind === 'quickSwitcher' && switcherReady ? (
        <QuickSwitcher
          notes={allNotes}
          onClose={close}
          onCreateBlank={() => onCreateNote()}
          onOpenSettings={() => open({ kind: 'settings' })}
          onOpenTemplates={() => open({ kind: 'templates' })}
          onOpenTrash={() => {
            close()
            onOpenTrash()
          }}
          onSelectNote={(noteId) => {
            close()
            const note = allNotes.find((candidate) => candidate.id === noteId)

            if (note?.isLocked) {
              onOpenLockedNote(noteId)
            } else {
              onOpenNote(noteId)
            }
          }}
        />
      ) : null}

      {overlay.kind === 'templates' ? (
        <TemplatePicker
          onClose={close}
          onImportTelegram={() => open({ kind: 'telegramImport' })}
          onSelect={(templateId) => onCreateNote(templateId)}
          templates={noteTemplates}
        />
      ) : null}

      {overlay.kind === 'telegramImport' ? (
        <TelegramImportDialog
          destinationLabel={destinationFolderLabel}
          onClose={close}
          onImport={async (exportFolder, selfParticipant, onProgress) => {
            const { importTelegramChat } = await import('@/chat-import')

            return importTelegramChat(
              {
                imageRepository,
                noteRepository,
                onProgress,
                requestSync: () => syncEngine?.requestSync('outbox-change'),
              },
              {
                exportFolder,
                parentFolderId: foldersViewModel.activeFolderId ?? null,
                selfParticipant,
              },
            )
          }}
          onOpenNote={(noteId) => {
            close()
            onOpenNote(noteId)
          }}
          onReadFolder={async (...args) =>
            (await import('@/chat-import')).readTelegramExportFolder(...args)
          }
        />
      ) : null}

      {overlay.kind === 'createFolder' || overlay.kind === 'renameFolder' ? (
        <PromptDialog
          description={
            overlay.kind === 'createFolder'
              ? t('folder.createHint')
              : t('folder.renameHint')
          }
          initialValue={
            overlay.kind === 'createFolder'
              ? t('folder.newFolderName')
              : overlay.currentName
          }
          key={
            overlay.kind === 'createFolder'
              ? `create-${overlay.parentFolderId ?? 'root'}`
              : `rename-${overlay.folderId}`
          }
          label={t('folder.nameLabel')}
          onCancel={close}
          onSubmit={(name) => {
            if (overlay.kind === 'createFolder') {
              void foldersViewModel.createFolder({
                name,
                parentFolderId: overlay.parentFolderId,
              })
            } else {
              void foldersViewModel.renameFolder(overlay.folderId, name)
            }

            close()
          }}
          submitLabel={t(
            overlay.kind === 'createFolder' ? 'folder.createSubmit' : 'folder.renameSubmit',
          )}
          title={t(
            overlay.kind === 'createFolder' ? 'folder.createTitle' : 'folder.renameTitle',
          )}
        />
      ) : null}

      {overlay.kind === 'deleteFolder' ? (
        <ConfirmationDialog
          confirmLabel={t('folder.deleteConfirm')}
          description={t('folder.deleteDescription', { name: overlay.name })}
          onCancel={close}
          onConfirm={() => {
            void foldersViewModel.deleteFolder(overlay.folderId)
            close()
          }}
          title={t('folder.deleteTitle')}
        />
      ) : null}

      {overlay.kind === 'moveFolder' ? (() => {
        function findFolder(nodes: FoldersViewModel['folderTree']): FoldersViewModel['folderTree'][number]['folder'] | undefined {
          for (const node of nodes) {
            if (node.folder.id === (overlay.kind === 'moveFolder' ? overlay.folderId : null)) return node.folder
            const nested = findFolder(node.children)
            if (nested) return nested
          }
        }
        const folder = findFolder(foldersViewModel.folderTree)
        return folder ? <MoveToFolderDialog
          currentFolderId={folder.parentFolderId}
          folders={foldersViewModel.folderTree}
          movingFolderId={folder.id}
          noteTitle={folder.name}
          onCancel={close}
          onMove={async (parentId) => {
            await foldersViewModel.moveFolder(folder.id, parentId)
            foldersViewModel.selectFolder(folder.id)
            close()
          }}
        /> : null
      })() : null}

      {overlay.kind === 'moveNote'
        ? (() => {
            const noteToMove = allNotes.find((note) => note.id === overlay.noteId)

            return noteToMove ? (
              <MoveToFolderDialog
                currentFolderId={noteToMove.parentFolderId}
                folders={foldersViewModel.folderTree}
                noteTitle={noteToMove.title}
                onCancel={close}
                onMove={async (folderId) => {
                  if (!await onMoveNote(noteToMove.id, folderId)) throw new Error('Move failed')
                  close()
                }}
              />
            ) : null
          })()
        : null}

      {lockModalViewModel.isOpen && lockModalViewModel.noteId ? (
        <LockModal
          error={lockModalViewModel.error}
          isPending={lockModalViewModel.isPending}
          mode={lockModalViewModel.mode}
          noteId={lockModalViewModel.noteId}
          onAcknowledgeRecoveryKey={lockModalViewModel.acknowledgeRecoveryKey}
          onClose={lockModalViewModel.close}
          onSubmit={(credentials) => {
            void lockModalViewModel.submit(credentials)
          }}
          recoveryKey={lockModalViewModel.recoveryKey}
        />
      ) : null}

      {overlay.kind === 'history' && activeNote ? (
        <NoteHistoryDialog
          error={noteHistoryViewModel.error}
          isLoading={noteHistoryViewModel.isLoading}
          isRestoring={noteHistoryViewModel.isRestoring}
          noteTitle={activeNote.isLocked ? t('note.locked') : activeNote.title}
          onClose={close}
          onRestore={(opId) => {
            onRestoreVersion(activeNote.id, () => noteHistoryViewModel.restore(opId))
          }}
          versions={noteHistoryViewModel.versions}
        />
      ) : null}

      {overlay.kind === 'settings' ? (
        <SettingsModal
          customBackground={{
            error: customBackground.error,
            isBusy: customBackground.isBusy,
            // Selecting the uploaded image is the point of uploading it, so
            // a successful upload applies it and removing it falls back to
            // the plain grid.
            onDismissError: customBackground.dismissError,
            onRemove: () => {
              void customBackground.remove().then(() => {
                if (settings.backgroundImage === customBackgroundValue) {
                  updateSetting('backgroundImage', null)
                }
              })
            },
            onUpload: (file) => {
              void customBackground.upload(file).then((stored) => {
                if (stored) {
                  updateSetting('backgroundImage', customBackgroundValue)
                }
              })
            },
            url: customBackground.url,
          }}
          dataSlot={
            <BackupPanel
              busyTask={backupViewModel.busyTask}
              error={backupViewModel.error}
              onExportBackup={(options) => {
                void backupViewModel.exportBackup(options)
              }}
              onExportMarkdown={() => {
                void backupViewModel.exportMarkdown()
              }}
              onRestoreFile={(file) => {
                void backupViewModel.restoreFromFile(file)
              }}
              status={backupViewModel.status}
            />
          }
          onClose={close}
          settings={settings}
          updateSetting={updateSetting}
        />
      ) : null}
      {unsavedPrompt ? (
        <RetroDialogShell
          className="sn-modal--confirm"
          closeDisabled={unsavedPrompt.isRetrying}
          describedBy="sn-unsaved-dialog-description"
          initialFocusRef={retrySaveButtonRef}
          labelledBy="sn-unsaved-dialog-title"
          onClose={unsavedPrompt.onStay}
          title={t('editor.unsavedDialogTitle')}
        >
          <div className="sn-confirm-dialog" role="alert">
            <span className="sn-modal-icon sn-modal-icon--danger" aria-hidden="true">
              <UiIcon name="save" />
            </span>
            <div>
              <h3 id="sn-unsaved-dialog-heading">{t('editor.unsavedDialogHeading')}</h3>
              <p id="sn-unsaved-dialog-description">{t('editor.unsavedDialogDescription')}</p>
            </div>
          </div>
          <div className="sn-modal-actions sn-confirm-dialog__actions">
            <button
              disabled={unsavedPrompt.isRetrying}
              onClick={unsavedPrompt.onStay}
              type="button"
            >
              {t('editor.stayOnNote')}
            </button>
            <button
              disabled={unsavedPrompt.isRetrying}
              onClick={unsavedPrompt.onRetry}
              ref={retrySaveButtonRef}
              type="button"
            >
              {unsavedPrompt.isRetrying ? t('state.badgeSaving') : t('editor.retrySave')}
            </button>
            <button
              className="sn-danger-button"
              disabled={unsavedPrompt.isRetrying}
              onClick={unsavedPrompt.onDiscard}
              type="button"
            >
              {t('editor.leaveWithoutSaving')}
            </button>
          </div>
        </RetroDialogShell>
      ) : null}
    </Suspense>
  )
}
