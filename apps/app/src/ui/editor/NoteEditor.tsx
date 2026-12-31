import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import type { NoteDocument } from '@/shared/contracts/document'
import type { ImageSourceResolver } from '@/shared/contracts/image'
import type { NoteId, PlaintextLocalNote } from '@/shared/contracts/note'
import { BlockHandle } from './BlockHandle'
import { useReadingPosition } from './use-reading-position'
import { NoteTitleField } from './NoteTitleField'
import { getCurrentTopLevelBlockRange } from './block-actions'
import {
  createDebouncedAutosave,
  flushEditorDrafts,
  type AutosaveStatus,
} from './debounced-autosave'
import { mergeAutosaveStatus } from './autosave-status'
import {
  createDocumentFromEditorDoc,
  isSameContent,
  normalizeEditorContent,
  normalizeTitle,
} from './document-content'
import { exportNoteToPdf } from './export-note-pdf'
import {
  createNoteEditorExtensions,
  defaultPageLayout,
  getPageLayout,
  type MathKind,
} from './extensions'
import { ImageSourceContext } from '@/ui/document'
import { remapMathPosition } from './math/math-position'
import { MathEditorPanel, type MathEditorDraft } from './math/MathEditorPanel'
import { EditorToolbar } from './toolbar/EditorToolbar'
import { SquircleButton } from '@/ui/components/silicon/SquircleButton'
import { LegacyUiIcon } from '@/ui/icons/ui/LegacyUiIcon'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { useTranslation } from '@/ui/i18n/use-translation'
import { getLocalSavePresentation } from '@/ui/note-presentation'

// Structural mirror of the repository's ImportedImage: UI stays decoupled
// from the repository layer.
export type ImportedImageInfo = {
  imageId: string
  width: number
  height: number
}

export type ImportImageHandler = (
  noteId: NoteId,
  file: File,
) => Promise<ImportedImageInfo>

export type EditorSaveFailure = {
  closed: boolean
  field: 'document' | 'title'
  noteId: NoteId
}

export type EditorShellApi = {
  /** Drops pending unsaved changes after the user confirms leaving anyway. */
  discardPendingChanges(): void
  /** Flushes unsaved title/body drafts while open; resolves `false` if saving failed. */
  flushPendingChanges(): Promise<boolean>
  /** True when a draft is queued, saving, or failed to save. */
  hasPendingChanges(): boolean
  revealImage(imageId: string): void
}

type EditorSession = {
  saveDocument(document: NoteDocument): Promise<number>
  saveTitle(title: string): Promise<number>
  close(): void
}

export type NoteEditorProps = {
  openSession?: (noteId: NoteId) => EditorSession
  note: PlaintextLocalNote
  /**
   * Both writes answer with the `localRevision` they produced, which is how
   * the editor tells its own save coming back through the live query from a
   * change made anywhere else.
   */
  onChangeDocument: (noteId: NoteId, document: NoteDocument) => Promise<number>
  onChangeTitle: (noteId: NoteId, title: string) => Promise<number>
  editorApiRef?: { current: EditorShellApi | null }
  imageResolver?: ImageSourceResolver | null
  onImportImage?: ImportImageHandler | null
  onSaveError?: ((failure: EditorSaveFailure) => void) | null
  /** The workspace element that scrolls; see `EditorShellProps`. */
  scrollContainerRef?: RefObject<HTMLElement | null>
  readingPositions?: Map<NoteId, number>
  narrow?: boolean
}

type DocumentAutosavePayload = {
  session?: EditorSession
  doc: ProseMirrorNode
  noteId: NoteId
}

type TitleAutosavePayload = {
  session?: EditorSession
  noteId: NoteId
  title: string
}

const acceptedImageTypes = 'image/jpeg,image/png,image/webp,image/gif,image/avif'

function pickImageFiles(files: FileList | null | undefined): File[] {
  return files ? [...files].filter((file) => file.type.startsWith('image/')) : []
}

/**
 * Manual-save model: the user commits changes with the Save button (or
 * Ctrl/Cmd+S), while a near-real-time background autosave is the actual
 * safety net against losing work to a crash or a closed tab. It can stay this
 * short because a save landing does not disturb the editor: the incoming
 * document is matched against the revision of the last write, so our own echo
 * is recognised rather than applied.
 */
const backgroundAutosaveIntervalMs = 800

export function NoteEditor({
  note,
  onChangeDocument,
  openSession,
  onChangeTitle,
  editorApiRef,
  imageResolver = null,
  onImportImage = null,
  onSaveError = null,
  scrollContainerRef,
  readingPositions,
  narrow = false,
}: NoteEditorProps) {
  const { t } = useTranslation()
  const [titleDraft, setTitleDraft] = useState(note.title)
  const [documentStatus, setDocumentStatus] = useState<AutosaveStatus>('idle')
  const [titleStatus, setTitleStatus] = useState<AutosaveStatus>('idle')
  const [importNotice, setImportNotice] = useState<string | null>(null)
  const [importingCount, setImportingCount] = useState(0)
  const [mathDraft, setMathDraft] = useState<MathEditorDraft | null>(null)
  const didFocusEmptyNoteRef = useRef(false)
  const mountedRef = useRef(true)
  // Capture ownership at input time. A delayed flush must never borrow a
  // replacement editor's permission to write, even for the same note ID.
  const sessionRef = useRef<EditorSession | undefined>(undefined)
  const noteIdRef = useRef(note.id)
  noteIdRef.current = note.id
  const previousNoteIdRef = useRef(note.id)
  // Mounting adopts the note as delivered, so the editor starts out standing
  // for exactly the stored revision.
  const lastWrittenRevisionRef = useRef(note.localRevision)
  const onChangeDocumentRef = useRef(onChangeDocument)
  const onChangeTitleRef = useRef(onChangeTitle)
  const onSaveErrorRef = useRef(onSaveError)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // The page frame is the block handle's origin for positioning and the target
  // for block drops. Handing over the element beats having the handle look for
  // it by the class name this component happens to render.
  const paperRef = useRef<HTMLDivElement>(null)
  const pageFrameRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const insertImageFilesRef = useRef<
    ((files: File[], dropPos: number | null) => Promise<void>) | null
  >(null)
  const documentAutosave = useMemo(() => {
    const ownedNoteId = note.id
    return createDebouncedAutosave<DocumentAutosavePayload>({
      delayMs: backgroundAutosaveIntervalMs,
      onError(_error, { closed, value }) {
        onSaveErrorRef.current?.({
          closed,
          field: 'document',
          noteId: value.noteId,
        })
      },
      onStatusChange(nextStatus) {
        if (mountedRef.current && noteIdRef.current === ownedNoteId) {
          setDocumentStatus(nextStatus)
        }
      },
      async save(payload) {
        const document = createDocumentFromEditorDoc(payload.doc)
        const revision = await (payload.session
          ? payload.session.saveDocument(document)
          : onChangeDocumentRef.current(payload.noteId, document))
        // Image reconciliation may finish after a later title write, and a
        // previous note's final flush must never move the next note's cursor.
        if (noteIdRef.current === payload.noteId) {
          lastWrittenRevisionRef.current = Math.max(
            lastWrittenRevisionRef.current,
            revision,
          )
        }
      },
    })
  }, [note.id])
  const titleAutosave = useMemo(() => {
    const ownedNoteId = note.id
    return createDebouncedAutosave<TitleAutosavePayload>({
      delayMs: backgroundAutosaveIntervalMs,
      onError(_error, { closed, value }) {
        onSaveErrorRef.current?.({
          closed,
          field: 'title',
          noteId: value.noteId,
        })
      },
      onStatusChange(nextStatus) {
        if (mountedRef.current && noteIdRef.current === ownedNoteId) {
          setTitleStatus(nextStatus)
        }
      },
      async save(payload) {
        // The title shares the note's revision counter with the document, so
        // its writes have to be recorded here too or the next document
        // delivery would look like somebody else's.
        const title = normalizeTitle(payload.title)
        const revision = await (payload.session
          ? payload.session.saveTitle(title)
          : onChangeTitleRef.current(payload.noteId, title))
        if (noteIdRef.current === payload.noteId) {
          lastWrittenRevisionRef.current = Math.max(
            lastWrittenRevisionRef.current,
            revision,
          )
        }
      },
    })
  }, [note.id])
  const documentAutosaveRef = useRef(documentAutosave)
  documentAutosaveRef.current = documentAutosave
  const titleAutosaveRef = useRef(titleAutosave)
  titleAutosaveRef.current = titleAutosave
  const initialContent = useMemo(
    () => normalizeEditorContent(note.document),
    [note.document],
  )
  const extensions = useMemo(() => createNoteEditorExtensions({
    onEditMath(kind, latex, pos) {
      setMathDraft({ kind, latex, mode: 'edit', pos })
    },
  }), [])
  const editor = useEditor({
    autofocus: false,
    content: initialContent,
    editorProps: {
      attributes: {
        'aria-label': t('editor.noteBody'),
        'aria-multiline': 'true',
        class: 'sn-tiptap-prosemirror',
        'data-placeholder': t('editor.placeholder'),
        role: 'textbox',
        spellcheck: 'true',
      },
      handleKeyDown(_view, event) {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          void flushEditorDrafts(titleAutosaveRef.current, documentAutosaveRef.current)
          return true
        }

        return false
      },
      handlePaste(_view, event) {
        const images = pickImageFiles(event.clipboardData?.files)

        if (images.length === 0) {
          return false
        }

        event.preventDefault()
        void insertImageFilesRef.current?.(images, null)
        return true
      },
      handleDrop(view, event, _slice, moved) {
        // `moved` covers blocks dragged within the editor; only external
        // file drops become image imports.
        const images = moved ? [] : pickImageFiles(event.dataTransfer?.files)

        if (images.length === 0) {
          return false
        }

        event.preventDefault()
        const dropPosition = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        })
        void insertImageFilesRef.current?.(images, dropPosition?.pos ?? null)
        return true
      },
    },
    extensions,
    // This is a client-only surface. Mount the body with its title and toolbar
    // in one commit. Only the committed layout effect below acquires a writer.
    immediatelyRender: true,
    onBlur() {
      void documentAutosaveRef.current.flush()
    },
    onUpdate({ editor }) {
      documentAutosaveRef.current.schedule({
        doc: editor.state.doc,
        session: sessionRef.current,
        noteId: noteIdRef.current,
      })
    },
  })
  useReadingPosition(note.id, readingPositions, scrollContainerRef, paperRef, narrow,
    !!editor && !editor.isDestroyed, pageFrameRef)
  const isEditorFocused = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => currentEditor?.isFocused ?? false,
  }) ?? false
  const pageLayout = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) =>
      currentEditor ? getPageLayout(currentEditor.state) : defaultPageLayout,
  }) ?? defaultPageLayout
  const autosaveState = mergeAutosaveStatus(documentStatus, titleStatus)
  const savePresentation = getLocalSavePresentation(autosaveState)
  const statusBadges = [
    {
      icon: savePresentation.icon,
      label: t(savePresentation.badgeKey),
      title: t('editor.saveTitle', { state: t(savePresentation.labelKey) }),
    },
    {
      icon: 'shield' as const,
      label: t('editor.localOnly'),
      title: t('editor.privacyLocal'),
    },
  ]

  const canInsertImages = Boolean(onImportImage)

  async function insertImageFiles(files: File[], dropPos: number | null) {
    if (!editor || !onImportImage) {
      return
    }

    const targetNoteId = noteIdRef.current
    let insertAt = dropPos

    for (const file of files) {
      if (!mountedRef.current || noteIdRef.current !== targetNoteId || editor.isDestroyed) {
        return
      }

      setImportingCount((count) => count + 1)

      try {
        // The blob is fully persisted before the node lands in the document,
        // so the document only ever references stored images.
        const imported = await onImportImage(targetNoteId, file)

        if (!mountedRef.current || noteIdRef.current !== targetNoteId || editor.isDestroyed) {
          return
        }

        const attrs = {
          imageId: imported.imageId,
          naturalWidth: imported.width,
          naturalHeight: imported.height,
        }

        if (insertAt !== null) {
          editor.chain().focus().insertImageBlockAt(insertAt, attrs).run()
          insertAt = null
        } else {
          const range = getCurrentTopLevelBlockRange(editor)
          const position = range ? range.to : editor.state.doc.content.size
          editor.chain().focus().insertImageBlockAt(position, attrs).run()
        }
      } catch (error) {
        if (mountedRef.current && noteIdRef.current === targetNoteId) {
          setImportNotice(
            error instanceof Error ? error.message : t('editor.imageImportFailed'),
          )
        }
      } finally {
        if (mountedRef.current) {
          setImportingCount((count) => Math.max(0, count - 1))
        }
      }
    }
  }

  insertImageFilesRef.current = canInsertImages ? insertImageFiles : null

  function openImagePicker() {
    fileInputRef.current?.click()
  }

  function openMathEditor(kind: MathKind) {
    setMathDraft({ kind, latex: '', mode: 'insert', pos: null })
  }

  function saveMathDraft() {
    if (!editor || !mathDraft?.latex.trim()) {
      return
    }

    const latex = mathDraft.latex.trim()
    const chain = editor.chain().focus()

    if (mathDraft.mode === 'insert') {
      if (mathDraft.kind === 'block') {
        chain.insertBlockMath({ latex }).run()
      } else {
        chain.insertInlineMath({ latex }).run()
      }
    } else if (mathDraft.kind === 'block' && mathDraft.pos !== null) {
      chain.updateBlockMath({ latex, pos: mathDraft.pos }).run()
    } else if (mathDraft.kind === 'inline' && mathDraft.pos !== null) {
      chain.updateInlineMath({ latex, pos: mathDraft.pos }).run()
    }

    setMathDraft(null)
  }

  function deleteMathDraft() {
    if (!editor || mathDraft?.mode !== 'edit' || mathDraft.pos === null) {
      return
    }

    const chain = editor.chain().focus()

    if (mathDraft.kind === 'block') {
      chain.deleteBlockMath({ pos: mathDraft.pos }).run()
    } else {
      chain.deleteInlineMath({ pos: mathDraft.pos }).run()
    }

    setMathDraft(null)
  }

  useLayoutEffect(() => {
    if (!editorApiRef) {
      return
    }

    editorApiRef.current = {
      discardPendingChanges() {
        titleAutosave.cancel()
        documentAutosave.cancel()
      },
      flushPendingChanges() {
        return flushEditorDrafts(titleAutosave, documentAutosave)
      },
      hasPendingChanges() {
        return titleAutosave.hasPending() || documentAutosave.hasPending()
      },
      revealImage(imageId) {
        if (!editor) {
          return
        }

        let foundPosition: number | null = null

        editor.state.doc.descendants((node, position) => {
          if (foundPosition !== null) {
            return false
          }

          if (node.type.name === 'imageBlock' && node.attrs.imageId === imageId) {
            foundPosition = position
            return false
          }

          return true
        })

        if (foundPosition === null) {
          return
        }

        editor.commands.setNodeSelection(foundPosition)
        const dom = editor.view.nodeDOM(foundPosition)

        if (dom instanceof HTMLElement) {
          dom.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }

        // The node view listens for this and drives the highlight from
        // React state, so its own re-renders can't wipe the class.
        document.dispatchEvent(
          new CustomEvent('sn-image-flash', { detail: { imageId } }),
        )
      },
    }

    return () => {
      editorApiRef.current = null
    }
  }, [documentAutosave, editor, editorApiRef, titleAutosave])

  useEffect(() => {
    onChangeDocumentRef.current = onChangeDocument
  }, [onChangeDocument])

  // The editor is built once, so its accessible name and placeholder would
  // otherwise keep the locale that happened to be active at mount.
  useEffect(() => {
    // Suspense can delay a commit beyond Tiptap's disposal timer. Its hook
    // publishes the replacement on the next render. Never read the old view.
    if (!editor || editor.isDestroyed) return

    editor.setOptions({
      editorProps: {
        ...editor.options.editorProps,
        attributes: {
          ...(editor.options.editorProps.attributes as Record<string, string>),
          'aria-label': t('editor.noteBody'),
          'data-placeholder': t('editor.placeholder'),
        },
      },
    })
    // The empty-note placeholder is drawn by CSS on the first paragraph, which
    // cannot read an attribute set on the editor root — so the copy travels
    // down as a custom property instead of being frozen into the stylesheet.
    editor.view.dom.style.setProperty(
      '--sn-editor-placeholder',
      JSON.stringify(t('editor.placeholder')),
    )
    editor.view.dispatch(editor.state.tr)
  }, [editor, t])

  useEffect(() => {
    if (!editor || editor.isDestroyed || didFocusEmptyNoteRef.current || !editor.isEmpty) {
      return
    }

    // The ref is set once the rAF actually fires, not when it's scheduled:
    // StrictMode's mount→cleanup→mount cancels the first rAF, and marking the
    // ref up front would make the second (real) pass see it as already done.
    const before = document.activeElement
    const focusFrame = window.requestAnimationFrame(() => {
      if (editor.isDestroyed) return
      didFocusEmptyNoteRef.current = true
      // Do not steal a title selection or a new search while a lazy editor
      // mounts. ProseMirror starts an empty document at the first position.
      const current = document.activeElement
      if (!editor.isEmpty || current?.matches('input, textarea') ||
          (current !== before && current !== document.body)) return
      editor.view.focus()
    })

    return () => window.cancelAnimationFrame(focusFrame)
  }, [editor])

  // The browser and ProseMirror both scroll on keyboard navigation, but
  // neither accounts for the sticky tools covering the top of the desk.
  useEffect(() => {
    const desk = scrollContainerRef?.current
    const frame = pageFrameRef.current
    if (!desk || !frame || !editor || editor.isDestroyed) return
    const toolbar = toolbarRef.current
    if (!toolbar) return
    let pending = 0
    const reveal = () => {
      pending = 0
      if (editor.isDestroyed || !editor.isFocused || !desk.clientHeight) return
      const selection = window.getSelection()
      if (!selection?.rangeCount || !selection.isCollapsed || !frame.contains(selection.anchorNode)) return
      if (desk.scrollTop <= 0) return
      const range = selection.getRangeAt(0)
      const box = range.getBoundingClientRect()
      // In <p><br></p> the DOM range can have no box. The browser may
      // already have moved while ProseMirror still awaits selectionchange.
      if (!box.height && !editor.view.dom.contains(range.startContainer)) return
      const caret = box.height ? box : editor.view.coordsAtPos(
        editor.view.posAtDOM(range.startContainer, range.startOffset),
      )
      const hidden = toolbar.getBoundingClientRect().bottom + 4 - caret.top
      if (caret.bottom > caret.top && hidden > 0) desk.scrollTop -= hidden
    }
    const schedule = () => {
      if (!pending) pending = window.requestAnimationFrame(reveal)
    }
    const navigate = (event: KeyboardEvent) => {
      if (/^(Home|End|ArrowUp|ArrowDown|PageUp|PageDown)$/.test(event.key)) schedule()
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resize?.observe(toolbar)
    frame.addEventListener('keydown', navigate)
    return () => {
      frame.removeEventListener('keydown', navigate)
      resize?.disconnect()
      window.cancelAnimationFrame(pending)
    }
  }, [editor, scrollContainerRef])

  useEffect(() => {
    onChangeTitleRef.current = onChangeTitle
  }, [onChangeTitle])

  useEffect(() => {
    onSaveErrorRef.current = onSaveError
  }, [onSaveError])

  useEffect(() => {
    setMathDraft(null)

    // Normally EditorShell remounts NoteEditor via `key={note.id}`. If NoteEditor
    // is ever mounted directly and its `note.id` prop changes in place, reset
    // revision tracking and content so the next note adopts cleanly.
    if (previousNoteIdRef.current !== note.id) {
      previousNoteIdRef.current = note.id
      lastWrittenRevisionRef.current = note.localRevision
      setTitleDraft(note.title)
      setDocumentStatus('idle')
      setTitleStatus('idle')
      setImportNotice(null)

      if (editor && !editor.isDestroyed) {
        const nextContent = normalizeEditorContent(note.document)
        if (!isSameContent(editor.getJSON(), nextContent)) {
          editor.commands.setContent(nextContent, { emitUpdate: false })
        }
      }
    }
  }, [editor, note.document, note.id, note.localRevision, note.title])

  useEffect(() => {
    if (!editor) {
      return
    }

    // The panel opens on a click and leaves the document editable, so the
    // position it was opened with stops pointing at the formula as soon as
    // anything above it changes length. Following each change keeps the panel
    // aimed at the formula it belongs to; losing it means the confirmed edit
    // silently does nothing, because the update command checks what it finds
    // and declines.
    function followDocumentChanges({ transaction }: { transaction: Transaction }) {
      if (!transaction.docChanged) {
        return
      }

      setMathDraft((draft) => {
        if (!draft || draft.pos === null) {
          return draft
        }

        const position = remapMathPosition(draft.pos, transaction)

        // Deleted out from under the panel: there is nothing left to edit.
        return position === null ? null : { ...draft, pos: position }
      })
    }

    editor.on('transaction', followDocumentChanges)

    return () => {
      editor.off('transaction', followDocumentChanges)
    }
  }, [editor])

  useEffect(() => {
    // Equal revisions can carry a title derived from our own document write.
    if (titleAutosave.hasPending() || note.localRevision < lastWrittenRevisionRef.current) {
      return
    }

    setTitleDraft(note.title)
  }, [note.localRevision, note.title, titleAutosave])

  useEffect(() => {
    if (!editor) {
      return
    }

    // A draft the store has not seen is newer than anything it can deliver.
    if (documentAutosave.hasPending()) {
      return
    }

    // A late echo must never lower the revision used to reject older snapshots.
    if (note.localRevision <= lastWrittenRevisionRef.current) {
      return
    }

    // Genuinely somebody else's write: another window, a sync, or a version
    // restored from history. Deferred while the caret is in the document,
    // because replacing it would drop the selection mid-sentence — the effect
    // runs again on blur, so nothing is lost by waiting.
    if (isEditorFocused) {
      return
    }

    const nextContent = normalizeEditorContent(note.document)

    if (!isSameContent(editor.getJSON(), nextContent)) {
      editor.commands.setContent(nextContent, { emitUpdate: false })
    }

    lastWrittenRevisionRef.current = note.localRevision
  }, [documentAutosave, editor, isEditorFocused, note.document, note.localRevision])

  useLayoutEffect(() => {
    const session = openSession?.(note.id)
    sessionRef.current = session
    mountedRef.current = true
    titleAutosave.activate()
    documentAutosave.activate()

    return () => {
      mountedRef.current = false
      // An ordinary unmount still owes the final draft. Locking or opening
      // another editor revokes this writer independently of that final save.
      void Promise.all([titleAutosave.close(), documentAutosave.close()]).finally(() => {
        session?.close()
      })
    }
  }, [documentAutosave, note.id, openSession, titleAutosave])

  useEffect(() => {
    function flushPendingChanges() {
      void flushEditorDrafts(titleAutosave, documentAutosave)
    }

    function flushWhenHidden() {
      if (document.visibilityState === 'hidden') {
        flushPendingChanges()
      }
    }

    function handleBeforeUnload(event: BeforeUnloadEvent) {
      const hasUnsaved =
        titleAutosave.hasPending() ||
        documentAutosave.hasPending() ||
        titleAutosave.getStatus() === 'error' ||
        documentAutosave.getStatus() === 'error'

      flushPendingChanges()

      if (hasUnsaved) {
        event.preventDefault()
        event.returnValue = ''
      }
    }

    document.addEventListener('visibilitychange', flushWhenHidden)
    window.addEventListener('beforeunload', handleBeforeUnload)
    window.addEventListener('pagehide', flushPendingChanges)

    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden)
      window.removeEventListener('beforeunload', handleBeforeUnload)
      window.removeEventListener('pagehide', flushPendingChanges)
    }
  }, [documentAutosave, titleAutosave])

  return (
    <div
      className="sn-editor-paper-sheet"
      style={
        {
          '--sn-page-footer-offset': `${pageLayout.pageFooterOffset}px`,
          '--sn-page-header-offset': `${pageLayout.pageHeaderOffset}px`,
          '--sn-page-side-margin': `${pageLayout.pageSideMargin}px`,
        } as CSSProperties
      }
    >
      <header className="sn-editor-topbar">
        <div className="sn-editor-title-row">
          <div className="sn-editor-title-group">
            <span className="sn-editor-icon">
              <LegacyUiIcon name="document" />
            </span>
            <label className="sn-editor-title-label" htmlFor="sn-editor-title">
              <span className="sn-sr-only">{t('editor.noteTitle')}</span>
              <NoteTitleField
                aria-label={t('editor.noteTitle')}
                className="sn-editor-document-title sn-editor-title-input"
                id="sn-editor-title"
                placeholder={t('editor.noteTitle')}
                title={titleDraft || t('editor.noteTitle')}
                onBlur={() => {
                  void titleAutosave.flush()
                }}
                onChange={(event) => {
                  const title = event.target.value.replace(/[\r\n]+/g, ' ')
                  setTitleDraft(title)
                  titleAutosave.schedule({
                    session: sessionRef.current,
                    noteId: note.id,
                    title,
                  })
                }}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault()
                    void flushEditorDrafts(titleAutosave, documentAutosave)
                    return
                  }

                  if (event.key === 'Enter') {
                    event.preventDefault()
                    editor?.chain().focus().run()
                  }
                }}
                value={titleDraft}
              />
            </label>
          </div>
          <div className="sn-editor-status-badges" aria-label={t('editor.noteStatus')} aria-live="polite" aria-atomic="true">
            {statusBadges.map((badge) => (
              <span className="sn-editor-status-badge" key={badge.title} title={badge.title}>
                <UiIcon className="sn-icon sn-icon--16" name={badge.icon} />
                {badge.label}
              </span>
            ))}
          </div>
          <div className="sn-editor-actions">
            <SquircleButton
              aria-label={t('editor.exportPdf')}
              className="sn-pdf-export-button"
              icon="download"
              onClick={() => exportNoteToPdf(titleDraft, t('note.untitled'))}
              size="small"
              title={t('editor.exportPdfHint')}
            />
            <SquircleButton
              aria-label={t('editor.saveNote')}
              aria-busy={autosaveState === 'saving'}
              icon="save"
              onClick={() => {
                void flushEditorDrafts(titleAutosave, documentAutosave)
              }}
              size="small"
              title={t('editor.saveNoteHint')}
            />
          </div>
        </div>
      </header>

      <EditorToolbar
        editor={editor}
        toolbarRef={toolbarRef}
        mobileViewportRef={narrow ? scrollContainerRef : undefined}
        onInsertImage={canInsertImages ? openImagePicker : null}
        onOpenMath={openMathEditor}
      />
      <p className="sn-editor-toolbar-hint">{t('editor.toolbarHint', {
        insert: t('editor.insertPanel'), blocks: t('editor.blocksPanel'),
      })}</p>

      {mathDraft ? (
        <MathEditorPanel
          draft={mathDraft}
          onCancel={() => setMathDraft(null)}
          onChange={(latex) => setMathDraft((draft) => (draft ? { ...draft, latex } : draft))}
          onDelete={mathDraft.mode === 'edit' ? deleteMathDraft : null}
          onSave={saveMathDraft}
        />
      ) : null}

      {canInsertImages ? (
        <input
          accept={acceptedImageTypes}
          aria-label={t('editor.addImages')}
          hidden
          multiple
          onChange={(event) => {
            const files = pickImageFiles(event.target.files)
            event.target.value = ''

            if (files.length > 0) {
              void insertImageFiles(files, null)
            }
          }}
          ref={fileInputRef}
          type="file"
        />
      ) : null}

      {autosaveState === 'error' ? (
        <div aria-live="assertive" className="sn-editor-notice" role="alert">
          <span>{t('editor.saveFailedNotice')}</span>
          <button
            className="sn-tool"
            onClick={() => {
              void flushEditorDrafts(titleAutosave, documentAutosave)
            }}
            type="button"
          >
            {t('editor.retrySave')}
          </button>
        </div>
      ) : null}

      {importingCount > 0 || importNotice ? (
        <div aria-live="polite" className="sn-editor-notice" role="status">
          {importingCount > 0 ? (
            <span className="sn-editor-notice__busy">{t('editor.importingImage')}</span>
          ) : null}
          {importNotice ? (
            <>
              <span>{importNotice}</span>
              <button
                aria-label={t('editor.dismissMessage')}
                onClick={() => setImportNotice(null)}
                type="button"
              >
                <UiIcon name="close" />
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      <ImageSourceContext.Provider value={imageResolver}>
        <div className="sn-editor-paper sn-editor-paper--editable" ref={paperRef}>
          <h1 className="sn-print-note-title">
            {normalizeTitle(titleDraft) || t('note.untitled')}
          </h1>
          <div className="sn-page-layout-frame" ref={pageFrameRef}>
            <div className="sn-editor-reading-column">
              <BlockHandle
                editor={editor}
                frameRef={pageFrameRef}
                onInsertImage={canInsertImages ? openImagePicker : null}
                scrollContainerRef={scrollContainerRef}
              />
              <EditorContent className="sn-editor-content" editor={editor} />
            </div>
          </div>
        </div>
      </ImageSourceContext.Provider>
    </div>
  )
}
