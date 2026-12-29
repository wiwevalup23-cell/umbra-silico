import { useCallback } from 'react'
import type { NoteWriteSession } from '@/repository/contracts'
import {
  collectImageIdsFromDocument,
  type NoteDetail,
  type NoteDocument,
  type NoteId,
  type NoteProperties,
} from '@/shared/contracts'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import {
  createStaticLiveQuery,
  useLiveQuery,
  useLiveQueryLoading,
  useOwnedLiveQuery,
} from '@/viewmodel/live-query-view-model'
import { useImageRepository, useNoteRepository } from '@/viewmodel/repository-hooks'
import { useSyncEngine } from '@/viewmodel/sync-engine-hooks'

export type ActiveNoteViewModel = {
  activeNoteId: NoteId | null
  isLoading: boolean
  note: NoteDetail | null
  openEditorSession(noteId: NoteId): {
    saveDocument(document: NoteDocument): Promise<number>
    saveTitle(title: string): Promise<number>
    close(): void
  }
  setActiveNote(noteId: NoteId | null): void
  /** Each write answers with the `localRevision` it produced; see `NoteRepository.updateNote`. */
  updateDocument(noteId: NoteId, document: NoteDocument): Promise<number>
  updateProperties(noteId: NoteId, properties: NoteProperties): Promise<number>
  updateTitle(noteId: NoteId, title: string): Promise<number>
}

export function useActiveNoteViewModel(): ActiveNoteViewModel {
  const repository = useNoteRepository()
  const imageRepository = useImageRepository()
  const syncEngine = useSyncEngine()
  const activeNoteId = useAppUiStore((state) => state.activeNoteId)
  const setActiveNote = useAppUiStore((state) => state.setActiveNote)
  const liveQuery = useOwnedLiveQuery(
    () =>
      activeNoteId
        ? repository.liveWorkspaceNote?.(activeNoteId) ?? repository.liveNote(activeNoteId)
        : createStaticLiveQuery<NoteDetail | null>(null),
    [activeNoteId, repository],
    null,
  )
  const note = useLiveQuery(liveQuery)
  const isLoading = useLiveQueryLoading(liveQuery)

  const updateDocument = useCallback(
    async (noteId: NoteId, document: NoteDocument, session?: NoteWriteSession) => {
      const localRevision = await (session
        ? session.update({ document })
        : repository.updateNote(noteId, { document }))

      // Image GC rides the explicit save: unreferenced images get tombstoned,
      // referenced-but-tombstoned ones restored (undo). A GC failure must
      // never fail the save itself.
      if (imageRepository) {
        try {
          await imageRepository.reconcileNoteImages(
            noteId,
            collectImageIdsFromDocument(document),
          )
        } catch {
          // Swallowed on purpose; the next save retries the reconcile.
        }
      }

      syncEngine?.requestSync('outbox-change')

      // The revision of the note write, not of whatever the image reconcile
      // may have touched — it is the note the editor is comparing against.
      return localRevision
    },
    [imageRepository, repository, syncEngine],
  )
  const updateTitle = useCallback(
    async (noteId: NoteId, title: string, session?: NoteWriteSession) => {
      const localRevision = await (session
        ? session.update({ title })
        : repository.updateNote(noteId, { title }))
      syncEngine?.requestSync('outbox-change')
      return localRevision
    },
    [repository, syncEngine],
  )
  const openEditorSession = useCallback((noteId: NoteId) => {
    const session = repository.openWriteSession(noteId)
    return {
      saveDocument: (document: NoteDocument) => updateDocument(noteId, document, session),
      saveTitle: (title: string) => updateTitle(noteId, title, session),
      close: session.close,
    }
  }, [repository, updateDocument, updateTitle])

  const updateProperties = useCallback(async (noteId: NoteId, properties: NoteProperties) => {
    const localRevision = await repository.updateNote(noteId, { properties })
    syncEngine?.requestSync('outbox-change')
    return localRevision
  }, [repository, syncEngine])

  return {
    activeNoteId,
    isLoading,
    note,
    setActiveNote,
    openEditorSession,
    updateDocument,
    updateTitle,
    updateProperties,
  }
}
