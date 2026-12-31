import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode,
} from 'react'
import type { FolderId } from '@/shared/contracts/folder'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'
import { VirtualNoteRows } from './VirtualNoteRows'
import { sameNoteListItem } from './note-row-equality'
import { NoteCard } from '@/ui/components/notes/NoteCard'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { SquircleButton } from '@/ui/components/silicon/SquircleButton'
import { useTranslation } from '@/ui/i18n/use-translation'
import { getPersistencePresentation } from '@/ui/note-presentation'

const NoteRows = memo(VirtualNoteRows)

type NoteListProps = {
  activeNoteId: NoteId | null
  activeNoteTitle?: string
  /** Undefined selects all notes, null selects notes outside folders. */
  folderId?: FolderId | null
  isSearchPending?: boolean
  hasRemote?: boolean
  isUnfiled?: boolean
  navigationSlot?: ReactNode
  notes: NoteListItem[]
  onCollapse?: () => void
  onCreateNote: () => void
  onDeleteNote?: (noteId: NoteId) => void
  onDragNoteStart?: (noteId: NoteId, event: DragEvent<HTMLDivElement>) => void
  onOpenLockedNote: (noteId: NoteId) => void
  onOpenTrash?: () => void
  onShowAllNotes?: () => void
  onMoveNote?: (noteId: NoteId) => void
  onSearchChange?: (value: string) => void
  onSelectNote: (noteId: NoteId) => void
  pendingOperations?: number
  searchQuery?: string
  /** Folder name, or null for the whole library. */
  scopeLabel?: string | null
  scopePath?: string
  syncStatus?: string
  trashCount?: number
}

type CardHandlers = Pick<NoteListProps,
  'onSelectNote' | 'onOpenLockedNote' | 'onDeleteNote' | 'onDragNoteStart' | 'onMoveNote'
>

// New workspace callbacks must take effect even when every row is unchanged.
// Update the target at commit time so an abandoned render cannot handle clicks.
function useCardActions(handlers: CardHandlers) {
  const latest = useRef(handlers)
  useLayoutEffect(() => { latest.current = handlers })
  const canDelete = Boolean(handlers.onDeleteNote)
  const canDrag = Boolean(handlers.onDragNoteStart)
  const canMove = Boolean(handlers.onMoveNote)

  return useMemo(() => ({
    select(note: NoteListItem) {
      if (note.isLocked) latest.current.onOpenLockedNote(note.id)
      else latest.current.onSelectNote(note.id)
    },
    remove: canDelete ? (id: NoteId) => latest.current.onDeleteNote?.(id) : undefined,
    move: canMove ? (id: NoteId) => latest.current.onMoveNote?.(id) : undefined,
    drag: canDrag ? (id: NoteId, event: DragEvent<HTMLDivElement>) =>
      latest.current.onDragNoteStart?.(id, event) : undefined,
  }), [canDelete, canDrag, canMove])
}

type RowProps = {
  actions: ReturnType<typeof useCardActions>
  active: boolean
  cardRef?: (node: HTMLButtonElement | null) => void
  day: string
  note: NoteListItem
}

const CardRow = memo(function CardRow({ actions, active, cardRef, note }: RowProps) {
  return (
    <NoteCard
      active={active}
      cardRef={cardRef}
      draggable={Boolean(actions.drag)}
      note={note}
      onDelete={actions.remove}
      onDragStart={actions.drag}
      onMove={actions.move}
      onSelect={() => actions.select(note)}
    />
  )
}, (a, b) => a.active === b.active && a.cardRef === b.cardRef && a.day === b.day && a.actions === b.actions &&
  sameNoteListItem(a.note, b.note))

export function NoteList({
  activeNoteId,
  activeNoteTitle,
  isSearchPending = false,
  hasRemote = false,
  isUnfiled = false,
  folderId = isUnfiled ? null : undefined,
  navigationSlot,
  notes,
  onCollapse,
  onCreateNote,
  onDeleteNote,
  onDragNoteStart,
  onOpenLockedNote,
  onOpenTrash,
  onShowAllNotes,
  onMoveNote,
  onSearchChange,
  onSelectNote,
  pendingOperations = 0,
  searchQuery = '',
  scopeLabel = null,
  scopePath,
  syncStatus = 'synced',
  trashCount = 0,
}: NoteListProps) {
  const { locale, plural, t } = useTranslation()
  const searchInputRef = useRef<HTMLInputElement>(null)
  const actions = useCardActions({
    onSelectNote, onOpenLockedNote, onDeleteNote, onMoveNote, onDragNoteStart,
  })
  const day = new Date().toDateString()
  const listRef = useRef<HTMLUListElement>(null)
  // VirtualNoteRows pins the selected row, even outside the visible window.
  // A ref follows remounts and filtering without rescanning the list on save.
  const [activeCard, setActiveCard] = useState<HTMLButtonElement | null>(null)
  const revealAfterFilter = useRef<NoteId | null>(null)
  const renderRow = useCallback((note: NoteListItem, _index: number, active: boolean) => (
    <CardRow actions={actions} active={active} cardRef={active ? setActiveCard : undefined}
      day={day} note={note} />
  ), [actions, day])
  const hasSearch = Boolean(searchQuery.trim())
  const hasFolder = folderId !== undefined && !!onShowAllNotes
  const activeNoteHidden = (hasSearch || hasFolder) && !isSearchPending && activeNoteId !== null
    && activeNoteTitle !== undefined && !activeCard

  const [outside, setOutside] = useState<HTMLButtonElement | null>(null)
  useEffect(() => {
    const list = listRef.current
    if (!list || !activeCard || typeof IntersectionObserver === 'undefined') {
      setOutside(null)
      return
    }
    let live = true
    const observer = new IntersectionObserver(entries => {
      if (live) setOutside(entries.at(-1)?.isIntersecting ? null : activeCard)
    }, { root: list })
    observer.observe(activeCard)
    return () => {
      live = false
      observer.disconnect()
    }
  }, [activeCard])

  const showCurrent = useCallback(() => {
    activeCard?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
    activeCard?.focus({ preventScroll: true })
  }, [activeCard])

  useEffect(() => {
    if (revealAfterFilter.current !== activeNoteId) revealAfterFilter.current = null
    if (!revealAfterFilter.current || hasFolder || hasSearch || isSearchPending || !activeCard) return
    revealAfterFilter.current = null
    showCurrent()
  }, [activeCard, activeNoteId, hasFolder, hasSearch, isSearchPending, showCurrent])

  function revealHidden() {
    if (hasFolder) {
      revealAfterFilter.current = activeNoteId
      onShowAllNotes?.()
    }
    clearSearch()
  }

  function clearSearch() {
    onSearchChange?.('')
    searchInputRef.current?.focus()
  }
  const noteCountLabel = plural('library.noteCount', notes.length)
  const searchLabel = scopeLabel
    ? t('library.searchScope', { name: scopeLabel })
    : t('library.searchAll')
  const emptyTitle = isUnfiled ? 'library.emptyUnfiledTitle'
    : scopeLabel ? 'library.emptyFolderTitle' : 'library.emptyTitle'
  const emptyBody = isUnfiled ? 'library.emptyUnfiledBody'
    : scopeLabel ? 'library.emptyFolderBody' : 'library.emptyBody'
  const libraryStatus = getPersistencePresentation({
    hasRemote,
    pendingOperations,
    status: syncStatus,
  })

  return (
    <section className="sn-note-list-shell" aria-label={t('library.notes')}>
      {/* The panel heading is a small window titlebar: the scope's name and an
          engraved ridge. How many notes, and whether they are saved, live in
          the status bar at the foot of the panel. */}
      <header className="sn-panel-heading sn-panel-heading--titlebar">
        <div>
          <div className="sn-panel-heading__title-row">
            {scopePath ? (
              <details className="sn-library-location" key={scopePath}>
                <summary aria-label={`${scopeLabel}. ${t('library.location')}`}>
                  <h2 title={scopePath}>{scopeLabel}</h2>
                  <UiIcon className="sn-icon sn-icon--16" name="chevronDown" />
                </summary>
                <p>{scopePath}</p>
              </details>
            ) : <h2>{scopeLabel ?? t('library.allNotes')}</h2>}
            <span aria-hidden="true" className="sn-panel-heading__ridge" />
          </div>
        </div>
        {onCollapse ? (
          <div className="sn-panel-heading__actions">
            <SquircleButton
              aria-label={t('library.collapse')}
              tooltip={t('library.collapse')}
              className="sn-panel-collapse-button"
              legacyIcon="chevronLeft"
              onClick={onCollapse}
            />
          </div>
        ) : null}
      </header>

      <div className="sn-search-field sn-search">
        <UiIcon className="sn-icon sn-icon--16" name="search" />
        <span className="sr-only">{searchLabel}</span>
        <input
          aria-label={searchLabel}
          ref={searchInputRef}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && searchQuery) {
              event.preventDefault()
              clearSearch()
            }
          }}
          onChange={(event) => onSearchChange?.(event.target.value)}
          placeholder={searchLabel}
          type="search"
          value={searchQuery}
        />
        {searchQuery && onSearchChange ? (
          <button
            aria-label={t('library.clearSearch')}
            className="sn-search-clear"
            onClick={clearSearch}
            title={t('library.clearSearch')}
            type="button"
          >
            <UiIcon className="sn-icon sn-icon--16" name="close" />
          </button>
        ) : null}
      </div>

      {(hasSearch || isSearchPending) ? (
        <p className="sn-search-status" role="status">
          {isSearchPending ? t('library.searching') : t('library.searchResults', { count: notes.length })}
        </p>
      ) : null}
      {activeNoteHidden ? (
        <div className="sn-search-context" role="status">
          <p>{t(hasFolder ? 'library.outsideFolder' : 'library.openNoteHidden',
            { title: activeNoteTitle || t('note.untitled') })}</p>
          <button className="sn-empty-list__action" onClick={revealHidden} type="button">
            {t(hasFolder ? 'library.showCurrent' : 'library.clearSearch')}
          </button>
        </div>
      ) : null}

      {navigationSlot}

      {notes.length === 0 && !isSearchPending ? (
        <div className="sn-empty-list">
          <UiIcon className="sn-icon" name="document" />
          <strong>{t(hasSearch ? 'library.noMatches' : emptyTitle)}</strong>
          <p>{t(hasSearch ? 'library.noMatchesHint' : emptyBody)}</p>
          {!hasSearch ? (
            <button className="sn-empty-list__action" onClick={onCreateNote} type="button">
              {t('switcher.newBlank')}
            </button>
          ) : null}
        </div>
      ) : null}

      <ul ref={listRef} aria-busy={isSearchPending} className="sn-note-list">
        <NoteRows
          listRef={listRef}
          notes={notes}
          activeNoteId={activeNoteId}
          viewKey={JSON.stringify({ folderId, query: searchQuery.trim() })}
          presentationKey={locale + day}
          isSearchPending={isSearchPending}
          renderRow={renderRow}
        />
      </ul>

      <footer className="sn-library-footer">
        {onOpenTrash ? (
          <button
            className="sn-library-footer__button"
            onClick={onOpenTrash}
            title={t('trash.title')}
            type="button"
          >
            <span>
              <UiIcon className="sn-icon sn-icon--16" name="trash" />
              <span className="sn-library-footer__label">{t('trash.title')}</span>
            </span>
            {trashCount > 0 ? <span className="sn-library-footer__count">{trashCount}</span> : null}
          </button>
        ) : null}
        {outside && outside === activeCard && !activeNoteHidden && !isSearchPending ? (
          <button type="button" className="sn-tool sn-show-current" onClick={showCurrent}>
            {t('library.showCurrent')}
          </button>
        ) : <p
          className="sn-panel-status sn-library-footer__status"
          aria-live="polite"
          title={`${noteCountLabel} · ${t(libraryStatus.labelKey)}`}
        >
          <span className="sn-status-dot" data-tone={libraryStatus.tone} />
          <span>{noteCountLabel} · {t(libraryStatus.labelKey)}</span>
        </p>}
      </footer>
    </section>
  )
}
