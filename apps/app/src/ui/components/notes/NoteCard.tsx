import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type Ref } from 'react'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'
import type { MessageKey, Translator } from '@/shared/i18n'
import { useTranslation } from '@/ui/i18n/use-translation'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { StatusGlyph } from '@/ui/icons/status/StatusGlyph'
import {
  getPropertyStatusPresentation,
  propertyMarkerOptions,
} from '@/ui/note-property-presentation'

type NoteCardProps = {
  active?: boolean
  cardRef?: Ref<HTMLButtonElement>
  index?: number
  draggable?: boolean
  note: NoteListItem
  onDelete?: (noteId: NoteId) => void
  onDragStart?: (noteId: NoteId, event: DragEvent<HTMLDivElement>) => void
  onMove?: (noteId: NoteId) => void
  onSelect?: () => void
}

// 'dirty' is intentionally absent: in the local-first flow it only means
// "not replicated to a remote yet" while the note is already persisted on
// disk, so surfacing it as "Unsaved" would misinform the user.
const exceptionalSyncStatusKeys: Record<string, MessageKey> = {
  conflict: 'state.reviewNeeded',
  error: 'state.reviewNeeded',
  saving: 'state.badgeSaving',
  syncing: 'state.badgeSaving',
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/**
 * A card's date reads at the resolution a human would reach for: the exact
 * time while it's still today, "Yesterday" for the day before, a bare day and
 * month within the current year, and only then the full numeric date — never
 * a raw timestamp doing all four jobs at once.
 */
function formatUpdatedAt(
  updatedAt: string,
  formatDateTime: Translator['formatDateTime'],
  t: Translator['t'],
  now = new Date(),
): string {
  const date = new Date(updatedAt)

  if (Number.isNaN(date.getTime())) {
    return '--'
  }

  if (isSameCalendarDay(date, now)) {
    return formatDateTime(updatedAt, { hour: '2-digit', minute: '2-digit', hour12: false })
  }

  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)

  if (isSameCalendarDay(date, yesterday)) {
    return t('note.updatedYesterday')
  }

  if (date.getFullYear() === now.getFullYear()) {
    return formatDateTime(updatedAt, { day: '2-digit', month: 'short' })
  }

  return formatDateTime(updatedAt, { day: '2-digit', month: '2-digit', year: '2-digit' })
}

export function NoteCard({
  active = false,
  cardRef,
  draggable = false,
  index,
  note,
  onDelete,
  onDragStart,
  onMove,
  onSelect,
}: NoteCardProps) {
  const { formatDateTime, t } = useTranslation()
  const actionsRef = useRef<HTMLDivElement>(null)
  const [isActionsOpen, setActionsOpen] = useState(false)
  const [isDragging, setDragging] = useState(false)
  const title = note.title.trim()
  // No longer has to guess whether the stored string *is* the placeholder: an
  // untitled note is stored untitled, so an empty title is the whole test.
  const isUntitled = title.length === 0
  const displayTitle = isUntitled ? t('note.untitled') : title
  const actionLabel = t(note.isLocked ? 'note.unlock' : 'note.open', { title: displayTitle })
  const syncStatusKey = exceptionalSyncStatusKeys[note.syncStatus]
  const syncStatus = syncStatusKey ? t(syncStatusKey) : ''
  const shouldShowSyncStatus = syncStatus.length > 0
  const preview = note.isLocked ? t('note.encryptedPreview') : note.preview.trim()
  const shouldShowPreview = preview.length > 0
  const pageStatus = !note.isLocked && note.propertyStatus && note.propertyStatus !== 'none'
    ? getPropertyStatusPresentation(note.propertyStatus)
    : null
  // A user-created status keeps the wording they typed.
  const pageStatusLabel = pageStatus?.labelKey
    ? t(pageStatus.labelKey)
    : pageStatus?.label ?? ''
  const shouldShowPageStatus = pageStatus && pageStatus.value !== 'none'
  const visibleTags = note.isLocked ? [] : note.tags?.slice(0, 2) ?? []
  const visibleMarkers = note.isLocked ? [] : note.propertyMarkers?.slice(0, 4) ?? []
  const hiddenMarkerCount = Math.max(0, (note.propertyMarkers?.length ?? 0) - visibleMarkers.length)
  const hiddenTagCount = Math.max(0, (note.tags?.length ?? 0) - visibleTags.length)

  useEffect(() => {
    if (!isActionsOpen) {
      return
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!actionsRef.current?.contains(event.target as Node)) {
        setActionsOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActionsOpen(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isActionsOpen])

  return (
    <div
      className="sn-note-card-wrap"
      data-dragging={isDragging}
      data-menu-open={isActionsOpen || undefined}
      draggable={draggable}
      onDragEnd={() => setDragging(false)}
      onDragStart={(event) => {
        setDragging(true)
        onDragStart?.(note.id, event)
      }}
      style={index === undefined ? undefined : { '--sn-note-index': index } as CSSProperties}
    >
      <button
        ref={cardRef}
        aria-label={actionLabel}
        aria-pressed={active}
        className="sn-note-card"
        data-active={active}
        data-locked={note.isLocked}
        data-sync-status={note.syncStatus}
        onClick={onSelect}
        title={actionLabel}
        type="button"
      >
        <span className="sn-note-card__topline">
          {note.kind === 'chat' ? (
            <span aria-label={t('note.chatNote')} className="sn-note-card__kind" title={t('note.chat')}>
              <UiIcon className="sn-icon sn-icon--16" name="chat" />
            </span>
          ) : null}
          <strong data-empty-title={isUntitled}>{displayTitle}</strong>
          <time className="sn-note-card__date" dateTime={note.updatedAt}>
            {formatUpdatedAt(note.updatedAt, formatDateTime, t)}
          </time>
          <span className="sn-note-card__signals" aria-label={shouldShowSyncStatus || note.isLocked ? t('note.state') : undefined}>
            {shouldShowSyncStatus ? (
              <span
                className="sn-status-dot"
                data-tone={note.syncStatus}
                title={syncStatus}
              />
            ) : null}
            {note.isLocked ? (
              <UiIcon className="sn-icon sn-icon--16" name="lock" />
            ) : null}
          </span>
        </span>
        {shouldShowPreview ? (
          <span className="sn-note-card__preview">{preview}</span>
        ) : null}
        {shouldShowPageStatus || visibleMarkers.length > 0 || visibleTags.length > 0 ? (
          <span className="sn-note-card__properties">
            {shouldShowPageStatus ? (
              <span
                className="sn-note-card__page-status sn-chip sn-chip--status"
                data-tone={pageStatus.value}
                title={t('note.statusTitle', { status: pageStatusLabel })}
              >
                <span aria-hidden="true" className="sn-property-status-icon" data-tone={pageStatus.value}>
                  <StatusGlyph symbol={pageStatus.icon} />
                </span>
                {pageStatusLabel}
              </span>
            ) : null}
            {visibleMarkers.length > 0 ? (
              <span className="sn-note-card__markers" aria-label={t('marker.section')}>
                {visibleMarkers.map((marker) => {
                  const option = propertyMarkerOptions.find((candidate) => candidate.value === marker)
                  if (!option) return null
                  const label = t(option.labelKey)
                  return (
                    <span data-tone={`marker.${marker}`} key={marker} title={label}>
                      <StatusGlyph symbol={option.icon} />
                    </span>
                  )
                })}
                {hiddenMarkerCount > 0 ? <small>+{hiddenMarkerCount}</small> : null}
              </span>
            ) : null}
            {visibleTags.length > 0 ? (
              <span className="sn-note-card__tags" aria-label={t('note.tags')}>
                {visibleTags.map((tag) => <span className="sn-chip sn-chip--tag" key={tag}>{tag}</span>)}
                {hiddenTagCount > 0 ? (
                  <span className="sn-chip sn-chip--tag sn-note-card__tag-overflow">+{hiddenTagCount}</span>
                ) : null}
              </span>
            ) : null}
          </span>
        ) : null}
        {shouldShowSyncStatus ? (
          <span className="sn-note-card__meta">{syncStatus}</span>
        ) : null}
      </button>
      {onDelete ? (
        <div className="sn-note-card__actions" ref={actionsRef}>
          <button
            aria-expanded={isActionsOpen}
            aria-haspopup="menu"
            aria-label={t('note.actionsFor', { title: displayTitle })}
            className="sn-note-card__actions-trigger sn-tool"
            onClick={() => setActionsOpen((open) => !open)}
            title={t('note.actions')}
            type="button"
          >
            <UiIcon className="sn-icon sn-icon--16" name="moreHorizontal" />
          </button>
          {isActionsOpen ? (
            <div className="sn-note-card__menu sn-menu" role="menu">
              {onMove ? (
                <button
                  className="sn-menu-item"
                  onClick={() => {
                    setActionsOpen(false)
                    onMove(note.id)
                  }}
                  role="menuitem"
                  type="button"
                >
                  <UiIcon className="sn-icon sn-icon--16" name="folder" />
                  <span className="sn-menu-item__label">{t('note.moveToFolder')}</span>
                </button>
              ) : null}
              <button
                className="sn-menu-item sn-menu-item--danger sn-note-card__menu-danger"
                onClick={() => {
                  setActionsOpen(false)
                  onDelete(note.id)
                }}
                role="menuitem"
                type="button"
              >
                <UiIcon className="sn-icon sn-icon--16" name="trash" />
                <span className="sn-menu-item__label">{t('note.moveToTrash')}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
