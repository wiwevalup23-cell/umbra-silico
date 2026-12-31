import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import brandEmblemUrl from '../../src-tauri/icons/128x128@2x.png'
import { useNoteLocation } from '@/viewmodel/note-location-view-model'
import { AppProviders } from '@/app/providers'
import type { EditorSaveFailure, EditorShellApi, EditorShellProps } from '@/ui/editor'
import { EmptyWorkspaceState } from '@/ui/components/notes/EmptyWorkspaceState'
import { FolderTree } from '@/ui/components/notes/FolderTree'
import { LockedNoteNotice } from '@/ui/components/notes/LockedNoteNotice'
import { noteDragType } from '@/ui/components/notes/note-drag'
import { NoteList } from '@/ui/components/notes/NoteList'
import { TrashView } from '@/ui/components/notes/TrashView'
import { WorkspaceInspector as Inspector } from '@/ui/components/notes/WorkspaceInspector'
import { MobileTabBar } from '@/ui/components/silicon/MobileTabBar'
import { SquircleButton } from '@/ui/components/silicon/SquircleButton'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import type { CreateNoteInput, FolderTreeNode, NoteId } from '@/shared/contracts'
import { createNoteFromTemplate, type NoteTemplateId } from '@/shared/note-templates'
import { WorkspaceDialogs } from '@/app/WorkspaceDialogs'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import { useTranslation } from '@/ui/i18n/use-translation'
import { useSettings } from '@/viewmodel/useSettings'
import {
  useActiveNoteViewModel,
  useChatImageSender,
  useChatViewModel,
  useFoldersViewModel,
  useNoteImagesViewModel,
  useNotesSearchViewModel,
  useOverlayActions,
  useSyncViewModel,
  useTrashViewModel,
  useWorkspaceLayout,
  useWorkspaceStartup,
} from '@/viewmodel'

const WorkspaceInspector = memo(Inspector)
// Load TipTap, ProseMirror and KaTeX only for an editor candidate. A chat
// keeps its own lazy entry, and the hint never supplies document contents.
const loadEditor = () => import('@/ui/editor')
function createEditorLoader() {
  // The bundler caches module bytes. Readiness, pending imports and rejected
  // lazy components belong to this React root only.
  let prepared: Awaited<ReturnType<typeof loadEditor>> | undefined
  let pending: ReturnType<typeof loadEditor> | undefined
  function prepare() {
    return pending ??= loadEditor().catch(error => {
      pending = undefined
      throw error
    })
  }
  const LazyEditor = lazy(async () => ({ default: (await prepare()).EditorShell }))
  return {
    async preload() { prepared = await prepare() },
    surface: () => prepared?.EditorShell ?? LazyEditor,
  }
}

const EditorLoaderContext = createContext<ReturnType<typeof createEditorLoader> | null>(null)
const EditorShell = memo(function EditorShell({
  loader, ...props
}: EditorShellProps & { loader: ReturnType<typeof createEditorLoader> }) {
  // A finished preload can mount synchronously. Keep the chosen component
  // identity for this writer even if an in-flight import resolves later.
  const [Surface] = useState(loader.surface)
  return <Surface {...props} />
})
const ChatShell = lazy(async () => ({
  default: (await import('@/ui/components/chat')).ChatShell,
}))

type LibraryMode = 'notes' | 'trash'

export function App() {
  const [loader] = useState(createEditorLoader)
  return (
    <EditorLoaderContext.Provider value={loader}>
      <AppProviders preloadEditor={loader.preload}>
        <LocalizedWorkspace />
      </AppProviders>
    </EditorLoaderContext.Provider>
  )
}

/**
 * The locale lives in settings, which is view-model state, while the
 * translator has to be reachable from presentational components. This is the
 * one place both are in scope.
 */
function LocalizedWorkspace() {
  const { settings } = useSettings()

  return (
    <TranslationProvider locale={settings.locale}>
      <AppWorkspace />
    </TranslationProvider>
  )
}

type EditorTransition = {
  editor: EditorShellApi
  action: () => void
  running: boolean
}

// An effect inside the boundary runs only after its actual content commits.
// The note model alone can be ready well before the lazy editor is available.
function StartupSurface({ onReady }: { onReady: () => () => void }) {
  useEffect(onReady, [onReady])
  return null
}

function PendingSheet({ creating }: { creating: boolean }) {
  const { t } = useTranslation()
  return (
    <div className="sn-editor-shell sn-editor-loading">
      <div className="sn-editor-paper-sheet">
        <div className="sn-pending-heading" aria-hidden="true" />
        <div className="sn-pending-tools" aria-hidden="true" />
        <span className="sn-pending-message" role="status">
          {t(creating ? 'editor.creating' : 'editor.loading')}
        </span>
      </div>
    </div>
  )
}

export function AppWorkspace() {
  const rootLoader = useContext(EditorLoaderContext)
  // Keep the fallback above Suspense even when embedding a workspace directly.
  const [editorLoader] = useState(() => rootLoader ?? createEditorLoader())
  const { t } = useTranslation()
  const [readingPositions] = useState(() => new Map<NoteId, number>())
  const prepareEditor = useCallback(() => {
    // A failed hint can be retried by the actual editor load.
    void editorLoader.preload().catch(() => undefined)
  }, [editorLoader])
  const layout = useWorkspaceLayout()
  const { close: closeOverlay, open: openOverlay, toggle: toggleOverlay } = useOverlayActions()
  const [libraryMode, setLibraryMode] = useState<LibraryMode>('notes')
  const [isHomeView, setIsHomeView] = useState(false)
  const [isCreatingNote, setIsCreatingNote] = useState(false)
  const [pendingCreatedNoteId, setPendingCreatedNoteId] = useState<NoteId | null>(null)
  const [restoringNoteId, setRestoringNoteId] = useState<NoteId | null>(null)
  const [editorGeneration, setEditorGeneration] = useState(0)
  const [pendingTransition, setPendingTransition] = useState<'failed' | 'retrying' | null>(null)
  const [saveFailureNotice, setSaveFailureNotice] = useState<string | null>(null)
  const creatingNoteRef = useRef(false)
  const pendingTransitionRef = useRef<EditorTransition | null>(null)
  const editorApiRef = useRef<EditorShellApi | null>(null)
  // The panel is what actually scrolls, and the editor's block handle has to
  // follow that scroll. Handing it over is the app's job: the editor used to
  // find it with `closest('.sn-editor-panel')`, which made a class name here
  // into a contract nothing checked.
  const editorPanelRef = useRef<HTMLElement>(null)
  const { isNarrow, mobileTab, setMobileTab } = layout

  const activeNoteViewModel = useActiveNoteViewModel()
  const foldersViewModel = useFoldersViewModel()
  const { deferList, opening, onSurfaceReady, cancelHintForSearch } = useWorkspaceStartup(
    activeNoteViewModel,
    foldersViewModel.activeFolderId === undefined && libraryMode === 'notes' && !isHomeView,
  )
  const notesViewModel = useNotesSearchViewModel({
    folderId: libraryMode === 'notes' ? foldersViewModel.activeFolderId : undefined,
  }, deferList && !isNarrow)
  const { searchQuery, setSearchQuery } = notesViewModel
  const changeSearch = useCallback((value: string) => {
    if (value) cancelHintForSearch()
    setSearchQuery(value)
  }, [cancelHintForSearch, setSearchQuery])
  const trashViewModel = useTrashViewModel()
  const noteLocation = useNoteLocation()
  const noteImagesViewModel = useNoteImagesViewModel(
    activeNoteViewModel.note && !activeNoteViewModel.note.isLocked
      ? activeNoteViewModel.note.id
      : null,
  )
  const syncViewModel = useSyncViewModel()

  // In the local-only build the outbox is never drained, so a growing
  // pending-operations count would only mislead; show it when a remote exists.
  const visiblePendingOperations = syncViewModel.hasRemote
    ? syncViewModel.pendingOperations
    : 0

  const selectedNoteId = notesViewModel.activeNoteId
  const firstNoteId = notesViewModel.notes[0]?.id ?? null
  const loadedNote = activeNoteViewModel.note
  const creating = isCreatingNote || (!!pendingCreatedNoteId && isHomeView && pendingCreatedNoteId === selectedNoteId)
  const activeNote = creating || isHomeView || libraryMode === 'trash' || loadedNote?.id !== selectedNoteId ||
    (opening && loadedNote?.deletedAt)
    ? null : loadedNote
  // An unresolved selection is not an empty library. Avoid mounting the
  // decorative player (including its bitmap and SVG) on the way to a note.
  // The library and global create command stay available during the read.
  const awaitingDocument = creating || (!activeNote && !isHomeView && libraryMode === 'notes' && (
    deferList || (selectedNoteId ? activeNoteViewModel.isLoading : notesViewModel.isLoading || !!firstNoteId)
  ))
  const emptyLibrary = !awaitingDocument && !isHomeView && libraryMode === 'notes' &&
    !selectedNoteId && !firstNoteId && foldersViewModel.activeFolderId === undefined &&
    !searchQuery && !notesViewModel.isSearchPending
  useEffect(() => {
    if (!emptyLibrary) return
    // Leave the first paint and immediate interactions free on touch devices.
    let idle: number | undefined
    let timer: number | undefined
    const frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        if (typeof window.requestIdleCallback === 'function') {
          idle = window.requestIdleCallback(prepareEditor, { timeout: 1200 })
        } else {
          prepareEditor()
        }
      }, 600)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      if (idle !== undefined) window.cancelIdleCallback?.(idle)
    }
  }, [emptyLibrary, prepareEditor])

  useLayoutEffect(() => {
    if (loadedNote?.isLocked || loadedNote?.deletedAt) readingPositions.delete(loadedNote.id)
  }, [loadedNote, readingPositions])
  const chatViewModel = useChatViewModel(activeNote, activeNoteViewModel.updateDocument)

  useEffect(() => {
    function handleGlobalKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === 'k') {
        event.preventDefault()
        toggleOverlay({ kind: 'quickSwitcher' })
        return
      }

      if (event.key === 'Escape') {
        closeOverlay()
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => window.removeEventListener('keydown', handleGlobalKeyDown)
  }, [closeOverlay, toggleOverlay])

  useEffect(() => {
    if (!isHomeView && !selectedNoteId && firstNoteId && !notesViewModel.isSearchPending) {
      notesViewModel.selectNote(firstNoteId)
    }
  }, [firstNoteId, isHomeView, notesViewModel, selectedNoteId])

  useEffect(() => {
    if (pendingCreatedNoteId && activeNoteViewModel.note?.id === pendingCreatedNoteId) {
      setIsHomeView(false)
      setPendingCreatedNoteId(null)
    }
  }, [activeNoteViewModel.note?.id, pendingCreatedNoteId])

  const clearTransition = useCallback(() => {
    pendingTransitionRef.current = null
    setPendingTransition(null)
  }, [])

  // A lock or an external selection can replace the editor without waiting
  // for its write. Neither a pending action nor its dialog may follow it.
  useLayoutEffect(() => {
    const transition = pendingTransitionRef.current
    if (transition && transition.editor !== editorApiRef.current) clearTransition()
  }, [activeNote?.id, activeNote?.isLocked, chatViewModel.isChatNote, clearTransition, restoringNoteId])

  const flushTransition = useCallback(async (transition: EditorTransition) => {
    const { editor, action } = transition
    transition.running = true
    do {
      const saved = await editor.flushPendingChanges()
      if (pendingTransitionRef.current !== transition) return
      if (editorApiRef.current !== editor) {
        clearTransition()
        return
      }
      if (!saved) {
        transition.running = false
        setPendingTransition('failed')
        return
      }
      // Recheck after the await, in the same turn as the navigation.
    } while (editor.hasPendingChanges())

    clearTransition()
    setSaveFailureNotice(null)
    action()
  }, [clearTransition])

  const runWithSavedEditor = useCallback((action: () => void) => {
    if (pendingTransitionRef.current) return
    const editor = editorApiRef.current
    if (!editor?.hasPendingChanges()) {
      action()
      return
    }

    const transition = { editor, action, running: true }
    pendingTransitionRef.current = transition
    void flushTransition(transition)
  }, [flushTransition])

  useLayoutEffect(() => {
    function handleUpdate(event: Event) {
      event.preventDefault()
      // An existing transition takes priority. If the user stays here, the
      // activated worker will serve the new version on the next page load.
      if (!restoringNoteId) runWithSavedEditor(() => window.location.reload())
    }

    window.addEventListener('umbra:before-update', handleUpdate)
    return () => window.removeEventListener('umbra:before-update', handleUpdate)
  }, [restoringNoteId, runWithSavedEditor])

  const handleRetryAfterSaveFailure = useCallback(() => {
    const transition = pendingTransitionRef.current
    if (!transition || transition.running) return
    if (transition.editor !== editorApiRef.current) {
      clearTransition()
      return
    }
    setPendingTransition('retrying')
    void flushTransition(transition)
  }, [clearTransition, flushTransition])

  const handleDiscardAfterSaveFailure = useCallback(() => {
    const transition = pendingTransitionRef.current
    if (!transition || transition.running) return
    clearTransition()
    if (transition.editor !== editorApiRef.current) return
    transition.editor.discardPendingChanges()
    setSaveFailureNotice(null)
    transition.action()
  }, [clearTransition])

  const handleEditorSaveError = useCallback(
    (failure: EditorSaveFailure) => {
      if (failure.closed) {
        setSaveFailureNotice(t('editor.unmountSaveFailed'))
      }
    },
    [t],
  )

  const handleCreateNote = useCallback(
    (input: CreateNoteInput = {}) => {
      runWithSavedEditor(() => {
        if (creatingNoteRef.current) return

        creatingNoteRef.current = true
        prepareEditor()
        setIsCreatingNote(true)
        setLibraryMode('notes')
        layout.collapseInspector()
        setMobileTab('editor')
        closeOverlay()

        void notesViewModel
          .createNote({
            ...input,
            parentFolderId: foldersViewModel.activeFolderId ?? null,
          })
          .then((noteId) => {
            setPendingCreatedNoteId(noteId)
          })
          .catch(() => undefined)
          .finally(() => {
            creatingNoteRef.current = false
            setIsCreatingNote(false)
          })
      })
    },
    [closeOverlay, foldersViewModel.activeFolderId, layout, notesViewModel, prepareEditor, runWithSavedEditor, setMobileTab],
  )

  const handleSelectNote = useCallback(
    (noteId: NoteId) => {
      const openTarget = () => {
        if (searchQuery.trim()) readingPositions.delete(noteId)
        setLibraryMode('notes')
        setIsHomeView(false)
        setMobileTab('editor')
        notesViewModel.selectNote(noteId)
      }

      if (noteId === selectedNoteId && !isHomeView && libraryMode === 'notes') {
        openTarget()
        return
      }

      runWithSavedEditor(openTarget)
    },
    [isHomeView, libraryMode, notesViewModel, readingPositions, runWithSavedEditor, searchQuery, selectedNoteId, setMobileTab],
  )

  const handleOpenHome = useCallback(() => {
    runWithSavedEditor(() => {
      setLibraryMode('notes')
      setIsHomeView(true)
      setMobileTab('editor')
      foldersViewModel.selectFolder(undefined)
      notesViewModel.selectNote(null)
    })
  }, [foldersViewModel, notesViewModel, runWithSavedEditor, setMobileTab])

  const handleOpenTrash = useCallback(() => {
    runWithSavedEditor(() => {
      setLibraryMode('trash')
      setIsHomeView(false)
      setMobileTab('notes')
      notesViewModel.selectNote(null)
    })
  }, [notesViewModel, runWithSavedEditor, setMobileTab])

  const handleSelectFolder = useCallback(
    (folderId: typeof foldersViewModel.activeFolderId) => {
      runWithSavedEditor(() => {
        setLibraryMode('notes')
        setIsHomeView(false)
        setMobileTab('notes')
        foldersViewModel.selectFolder(folderId)
        notesViewModel.selectNote(null)
      })
    },
    [foldersViewModel, notesViewModel, runWithSavedEditor, setMobileTab],
  )

  const handleCreateFolder = useCallback(
    (parentFolderId: typeof foldersViewModel.activeFolderId) => {
      openOverlay({ kind: 'createFolder', parentFolderId: parentFolderId ?? null })
    },
    [openOverlay],
  )

  const handleOpenLockedNote = useCallback(
    (noteId: NoteId) => {
      runWithSavedEditor(() => {
        setIsHomeView(false)
        setMobileTab('editor')
        notesViewModel.openLockModal(noteId)
      })
    },
    [notesViewModel, runWithSavedEditor, setMobileTab],
  )

  const handleCreateFromTemplate = useCallback(
    (templateId?: NoteTemplateId) => {
      handleCreateNote(templateId ? createNoteFromTemplate(templateId) : {})
    },
    [handleCreateNote],
  )

  const chatImageSender = useChatImageSender({
    importImage: noteImagesViewModel.importImage,
    noteId: activeNoteViewModel.note?.id ?? null,
    sendImageMessage: chatViewModel.sendImageMessage,
  })

  const openHistory = useCallback(() => {
    runWithSavedEditor(() => openOverlay({ kind: 'history' }))
  }, [openOverlay, runWithSavedEditor])
  const openSettings = useCallback(() => openOverlay({ kind: 'settings' }), [openOverlay])

  const handleRevealImage = useCallback((imageId: string) => {
    // On mobile the gallery lives in the Details tab; jump to the editor
    // first so the scroll target is actually on screen.
    setMobileTab('editor')
    requestAnimationFrame(() => {
      editorApiRef.current?.revealImage(imageId)
    })
  }, [setMobileTab])

  // Returns null when the folder is gone, rather than the label for "no
  // folder": a folder actually named "All notes" used to end the search early.
  function findFolderPath(
    nodes: FolderTreeNode[],
    folderId: string | null,
  ): string[] | null {
    if (!folderId) return null

    for (const node of nodes) {
      if (node.folder.id === folderId) return [node.folder.name]

      const nested = findFolderPath(node.children, folderId)

      if (nested !== null) return [node.folder.name, ...nested]
    }

    return null
  }

  function folderLabel(folderId: string | null): string {
    return findFolderPath(foldersViewModel.folderTree, folderId)?.at(-1) ?? t('library.unfiled')
  }

  const activeFolderName = activeNote ? folderLabel(activeNote.parentFolderId) : t('library.unfiled')
  const selectedFolderName = folderLabel(foldersViewModel.activeFolderId ?? null)
  const selectedFolderPath = findFolderPath(
    foldersViewModel.folderTree, foldersViewModel.activeFolderId ?? null,
  )?.join(' / ')

  const handleRestoreNote = useCallback(
    async (noteId: NoteId) => {
      await trashViewModel.restoreNote(noteId)
      noteLocation.dismissForNote(noteId)
      setLibraryMode('notes')
      setIsHomeView(false)
      notesViewModel.selectNote(noteId)
    },
    [noteLocation, notesViewModel, trashViewModel],
  )

  return (
    <main className="sn-app-shell">
      <div className="sn-app-frame">
        <header className="sn-topbar">
          <button
            aria-label={t('shell.openHome')}
            className="sn-brand"
            data-active={isHomeView}
            onClick={handleOpenHome}
            type="button"
          >
            <span className="sn-brand-emblem" aria-hidden="true">
              <img
                alt=""
                className="sn-brand-emblem__image"
                decoding="sync"
                draggable={false}
                src={brandEmblemUrl}
              />
            </span>
            <span className="sn-brand-copy">
              <span className="sn-brand-wordmark">Umbra Silico</span>
            </span>
          </button>

          <div className="sn-topbar-actions">
            <SquircleButton
              aria-label={t('shell.commandMenu')}
              legacyIcon="search"
              onClick={() => openOverlay({ kind: 'quickSwitcher' })}
              size="large"
              title={t('shell.commandMenuHint')}
            />
            <SquircleButton
              aria-label={t('shell.createNote')}
              disabled={isCreatingNote}
              legacyIcon="plus"
              onFocus={prepareEditor}
              onPointerEnter={prepareEditor}
              onClick={() => handleCreateNote()}
              size="large"
              title={t('shell.createNote')}
              variant="primary"
            />
            <SquircleButton
              aria-label={t('shell.lockSelectedNote')}
              disabled={!notesViewModel.activeNoteId}
              legacyIcon="lock"
              onClick={() => {
                const targetNoteId = notesViewModel.activeNoteId
                if (targetNoteId) {
                  runWithSavedEditor(() => {
                    notesViewModel.openLockModal(targetNoteId)
                  })
                }
              }}
              size="large"
              title={t('shell.lockSelectedNote')}
            />
            {syncViewModel.hasRemote ? (
              <SquircleButton
                aria-label={t('shell.refreshSync')}
                legacyIcon="refresh"
                onClick={() => {
                  void syncViewModel.refreshPendingOperations()
                }}
                size="large"
                title={t('shell.refreshSync')}
              />
            ) : null}
            <SquircleButton
              active={layout.isFocusLayout}
              className="sn-topbar-focus"
              aria-label={t('shell.toggleFocus')}
              legacyIcon="focus"
              onClick={layout.toggleFocus}
              size="large"
              title={t('shell.toggleFocus')}
            />
            <SquircleButton
              aria-label={t('shell.settings')}
              legacyIcon="settings"
              onClick={() => openOverlay({ kind: 'settings' })}
              size="large"
              title={t('shell.settings')}
            />
          </div>
        </header>

        <section
          aria-label={t('shell.workspace')}
          className="sn-workspace"
          data-compact={layout.isCompactDesktop}
          data-focus={layout.isFocusLayout}
          data-left-collapsed={layout.isLibraryCollapsed}
          data-right-collapsed={layout.isInspectorCollapsed}
          data-mobile-tab={isNarrow ? mobileTab : undefined}
        >
          {!isNarrow && layout.isLibraryCollapsed ? (
            <button
              aria-label={t('shell.showLibrary')}
              className="sn-rail sn-rail--library"
              onClick={layout.expandLibrary}
              title={t('shell.showLibrary')}
              type="button"
            >
              <UiIcon name="panelLeft" />
              <span>{libraryMode === 'trash' ? t('trash.title') : notesViewModel.notes.length}</span>
            </button>
          ) : (
            <aside className="sn-library-panel">
              {libraryMode === 'trash' ? (
                <TrashView
                  notes={trashViewModel.trashedNotes}
                  onBack={() => setLibraryMode('notes')}
                  onCollapse={isNarrow ? undefined : layout.collapseLibrary}
                  onPurge={async (noteId) => {
                    await trashViewModel.purgeNote(noteId)
                    noteLocation.dismissForNote(noteId)
                  }}
                  onRestore={(noteId) => {
                    void handleRestoreNote(noteId)
                  }}
                />
              ) : (
                <NoteList
                  folderId={foldersViewModel.activeFolderId}
                  activeNoteId={notesViewModel.activeNoteId}
                  hasRemote={syncViewModel.hasRemote}
                  isUnfiled={foldersViewModel.activeFolderId === null}
                  navigationSlot={
                    <FolderTree
                      activeFolderId={foldersViewModel.activeFolderId}
                      nodes={foldersViewModel.folderTree}
                      onCreateFolder={handleCreateFolder}
                      onDeleteFolder={(folderId) => {
                        openOverlay({
                          kind: 'deleteFolder',
                          folderId,
                          name: folderLabel(folderId),
                        })
                      }}
                      onMoveFolder={(folderId) => openOverlay({ kind: 'moveFolder', folderId })}
                      onMoveNoteToFolder={(noteId, folderId) => {
                        void noteLocation.move(noteId, folderId)
                      }}
                      onRenameFolder={(folderId, currentName) => {
                        openOverlay({ kind: 'renameFolder', folderId, currentName })
                      }}
                      onSelectFolder={handleSelectFolder}
                    />
                  }
                  notes={notesViewModel.notes}
                  onCollapse={isNarrow ? undefined : layout.collapseLibrary}
                  onCreateNote={handleCreateNote}
                  onDeleteNote={(noteId) => {
                    const trashNote = () => {
                      void noteLocation.trash(noteId).then((success) => {
                        if (success) readingPositions.delete(noteId)
                        if (success && notesViewModel.activeNoteId === noteId) {
                          notesViewModel.selectNote(null)
                        }
                      })
                    }

                    if (noteId === selectedNoteId) {
                      runWithSavedEditor(trashNote)
                    } else {
                      trashNote()
                    }
                  }}
                  onDragNoteStart={(noteId, event) => {
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData(noteDragType, noteId)
                    const preview = document.createElement('div')
                    preview.className = 'sn-note-drag-preview'
                    preview.textContent = event.currentTarget.querySelector('strong')?.textContent
                      ?? t('note.untitled')
                    document.body.append(preview)
                    event.dataTransfer.setDragImage(preview, 18, 18)
                    window.setTimeout(() => preview.remove(), 0)
                  }}
                  onOpenLockedNote={handleOpenLockedNote}
                  onOpenTrash={handleOpenTrash}
                  onMoveNote={(noteId) => openOverlay({ kind: 'moveNote', noteId })}
                  onSearchChange={changeSearch}
                  onShowAllNotes={() => foldersViewModel.selectFolder(undefined)}
                  onSelectNote={handleSelectNote}
                  pendingOperations={visiblePendingOperations}
                  searchQuery={searchQuery}
                  isSearchPending={notesViewModel.isSearchPending}
                  activeNoteTitle={activeNote && activeNote.id === selectedNoteId
                    ? activeNote.isLocked ? t('note.locked') : activeNote.title
                    : undefined}
                  scopeLabel={
                    foldersViewModel.activeFolderId !== undefined ? selectedFolderName : null
                  }
                  scopePath={selectedFolderPath}
                  syncStatus={syncViewModel.status}
                  trashCount={trashViewModel.trashedNotes.length}
                />
              )}
            </aside>
          )}

          <section
            aria-label={t('shell.editor')}
            aria-busy={awaitingDocument || restoringNoteId === activeNote?.id}
            inert={restoringNoteId === activeNote?.id}
            className="sn-editor-panel"
            ref={editorPanelRef}
          >
            <Suspense fallback={<PendingSheet creating={creating} />}>
            {awaitingDocument ? (
              <PendingSheet creating={creating} />
            ) : !activeNote ? (
              <EmptyWorkspaceState
                isCreatingNote={isCreatingNote}
                onPrepareEditor={prepareEditor}
                onBrowseTemplates={() => openOverlay({ kind: 'templates' })}
                onCreateNote={handleCreateNote}
                pendingOperations={visiblePendingOperations}
                syncStatus={syncViewModel.status}
              />
            ) : activeNote.isLocked ? (
              <LockedNoteNotice
                hasRemote={syncViewModel.hasRemote}
                pendingOperations={visiblePendingOperations}
                syncStatus={activeNote.syncStatus}
              />
            ) : chatViewModel.isChatNote ? (
              <ChatShell
                hasRemote={syncViewModel.hasRemote}
                imageResolver={noteImagesViewModel.resolver}
                imageSendError={chatImageSender.error}
                isSendingImages={chatImageSender.isSending}
                messages={chatViewModel.feed}
                note={activeNote}
                onChangeTitle={activeNoteViewModel.updateTitle}
                onDeleteMessage={chatViewModel.deleteMessage}
                onEditMessage={chatViewModel.editMessage}
                onDismissImageError={chatImageSender.dismissError}
                onImportTelegram={() => openOverlay({ kind: 'telegramImport' })}
                onRequestLock={notesViewModel.openLockModal}
                onSendImages={chatImageSender.send}
                onSendMessage={(content, author) => {
                  void chatViewModel.sendMessage(content, author)
                }}
                onSetMessagePinned={chatViewModel.setMessagePinned}
              />
            ) : (
              <EditorShell
                loader={editorLoader}
                key={editorGeneration}
                editorApiRef={editorApiRef}
                imageResolver={noteImagesViewModel.resolver}
                scrollContainerRef={editorPanelRef}
                readingPositions={readingPositions}
                narrow={isNarrow}
                note={activeNote}
                openSession={activeNoteViewModel.openEditorSession}
                onChangeDocument={activeNoteViewModel.updateDocument}
                onChangeTitle={activeNoteViewModel.updateTitle}
                onImportImage={noteImagesViewModel.importImage}
                onSaveError={handleEditorSaveError}
              />
            )}
            {opening && activeNote && <StartupSurface onReady={onSurfaceReady} />}
            </Suspense>
          </section>

          {!isNarrow && layout.isInspectorCollapsed ? (
            <button
              aria-label={t('shell.showDetails')}
              className="sn-rail sn-rail--inspector"
              onClick={layout.expandInspector}
              title={t('shell.showDetails')}
              type="button"
            >
              <UiIcon name="panelRight" />
              <span>{t(activeNote || (awaitingDocument && selectedNoteId) ? 'shell.info' : 'shell.details')}</span>
            </button>
          ) : (
            <aside className="sn-inspector-panel">
              <WorkspaceInspector
                activeNote={activeNote}
                folderName={activeFolderName}
                imageResolver={noteImagesViewModel.resolver}
                noteCount={notesViewModel.notes.length}
                noteImages={noteImagesViewModel.images}
                onChangeProperties={activeNoteViewModel.updateProperties}
                onRevealImage={handleRevealImage}
                onCollapse={isNarrow ? undefined : layout.collapseInspector}
                onOpenHistory={activeNote ? openHistory : undefined}
                onOpenSettings={isNarrow ? openSettings : undefined}
              />
            </aside>
          )}
        </section>
        {isNarrow ? (
          <MobileTabBar
            activeTab={mobileTab}
            hasRemote={syncViewModel.hasRemote}
            onTabChange={setMobileTab}
            pendingOperations={visiblePendingOperations}
            syncStatus={syncViewModel.status}
          />
        ) : null}
      </div>

      <div className="sn-operation-stack">
        {noteLocation.receipt || noteLocation.error ? (
          <div className="sn-operation-receipt">
            <span role={noteLocation.error ? 'alert' : 'status'}>
              {noteLocation.error ? t('move.failed') : noteLocation.receipt?.kind === 'trash'
                ? t('move.trashed')
                : t('move.completed', { folder: findFolderPath(foldersViewModel.folderTree, noteLocation.receipt?.destination ?? null)?.join(' / ') ?? t('library.unfiled') })}
            </span>
            {noteLocation.receipt ? <>
              <button className="sn-tool" type="button" disabled={noteLocation.busy} onClick={() => {
                const receipt = noteLocation.receipt
                void noteLocation.undo().then((success) => {
                  if (success && receipt?.kind === 'trash') handleSelectNote(receipt.noteId)
                })
              }}>{t('editor.undo')}</button>
              <button className="sn-tool" type="button" disabled={noteLocation.busy} onClick={() => {
                layout.expandLibrary()
                setSearchQuery('')
                if (noteLocation.receipt?.kind === 'trash') handleOpenTrash()
                else handleSelectFolder(noteLocation.receipt?.destination ?? null)
              }}>{t(noteLocation.receipt.kind === 'trash' ? 'switcher.openTrash' : 'move.openFolder')}</button>
            </> : null}
            <button
              aria-label={t('action.close')}
              className="sn-tool sn-operation-receipt__close"
              disabled={noteLocation.busy}
              onClick={noteLocation.dismiss}
              type="button"
            >
              <UiIcon className="sn-icon sn-icon--16" name="close" />
            </button>
          </div>
        ) : null}

        {saveFailureNotice ? (
          <div className="sn-operation-receipt">
            <span role="alert">{saveFailureNotice}</span>
            <button
              aria-label={t('action.close')}
              className="sn-tool sn-operation-receipt__close"
              onClick={() => setSaveFailureNotice(null)}
              type="button"
            >
              <UiIcon className="sn-icon sn-icon--16" name="close" />
            </button>
          </div>
        ) : null}
      </div>

      <WorkspaceDialogs
        activeNote={activeNote}
        visibleNotes={notesViewModel.notes}
        isListLoading={notesViewModel.isLoading}
        isFiltered={notesViewModel.isFiltered}
        destinationFolderLabel={selectedFolderName}
        foldersViewModel={foldersViewModel}
        onCreateNote={handleCreateFromTemplate}
        onOpenLockedNote={handleOpenLockedNote}
        onOpenNote={handleSelectNote}
        onOpenTrash={handleOpenTrash}
        onRestoreVersion={(noteId, restore) => {
          if (restoringNoteId) return
          runWithSavedEditor(() => {
            // Keep the editor mounted but inert during the write. Only a
            // committed restore revokes its session. A replacement editor may
            // already own a different draft by the time this promise settles.
            const writer = editorApiRef.current
            setRestoringNoteId(noteId)
            void restore().then((restored) => {
              if (restored && writer && editorApiRef.current === writer) {
                setEditorGeneration((value) => value + 1)
              }
              setRestoringNoteId((current) => current === noteId ? null : current)
            })
          })
        }}
        onMoveNote={noteLocation.move}
        unsavedPrompt={
          pendingTransition
            ? {
                isRetrying: pendingTransition === 'retrying',
                onDiscard: handleDiscardAfterSaveFailure,
                onRetry: handleRetryAfterSaveFailure,
                onStay: clearTransition,
              }
            : null
        }
      />
    </main>
  )
}
