import { useState } from 'react'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'
import { ConfirmationDialog } from '@/ui/components/silicon'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { SquircleButton } from '@/ui/components/silicon/SquircleButton'
import { useTranslation } from '@/ui/i18n/use-translation'

type TrashViewProps = {
  notes: NoteListItem[]
  onBack: () => void
  onCollapse?: () => void
  onPurge: (noteId: NoteId) => Promise<void> | void
  onRestore: (noteId: NoteId) => void
}

const deletedDateOptions: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
}

export function TrashView({
  notes,
  onBack,
  onCollapse,
  onPurge,
  onRestore,
}: TrashViewProps) {
  const { formatDateTime, plural, t } = useTranslation()
  const [notePendingPurge, setNotePendingPurge] = useState<NoteListItem | null>(null)
  const [purgeState, setPurgeState] = useState<'ready' | 'pending' | 'failed'>('ready')

  async function confirmPurge() {
    if (!notePendingPurge || purgeState === 'pending') return
    setPurgeState('pending')
    try {
      await onPurge(notePendingPurge.id)
      setNotePendingPurge(null)
      setPurgeState('ready')
    } catch {
      setPurgeState('failed')
    }
  }

  const noteCountLabel = plural('library.noteCount', notes.length)

  function formatTrashDate(updatedAt: string): string {
    return Number.isNaN(Date.parse(updatedAt)) ? '--' : formatDateTime(updatedAt, deletedDateOptions)
  }

  return (
    <>
      <section className="sn-note-list-shell" aria-label={t('trash.title')}>
      <header className="sn-panel-heading">
        <div>
          <div className="sn-panel-heading__title-row">
            <h2>{t('trash.title')}</h2>
            <span className="sn-panel-heading__right">{noteCountLabel}</span>
          </div>
          <p className="sn-panel-status">
            <span className="sn-status-dot" data-tone="dirty" />
            <span>{t('trash.heading')}</span>
          </p>
        </div>
        <div className="sn-panel-heading__actions">
          <SquircleButton
            aria-label={t('trash.backToLibrary')}
            icon="chevronLeft"
            onClick={onBack}
            title={t('trash.backToLibrary')}
          />
          {onCollapse ? (
            <SquircleButton
              aria-label={t('library.collapse')}
              tooltip={t('library.collapse')}
              className="sn-panel-collapse-button"
              icon="panelLeft"
              onClick={onCollapse}
            />
          ) : null}
        </div>
      </header>

      {notes.length === 0 ? (
        <div className="sn-empty-list">
          <UiIcon className="sn-icon" name="trash" />
          <strong>{t('trash.empty')}</strong>
          <p>{t('trash.hint')}</p>
        </div>
      ) : null}

      <ul className="sn-trash-list">
        {notes.map((note) => (
          <li className="sn-trash-row" key={note.id}>
            <div className="sn-trash-row__content">
              <strong>{note.title.trim() || t('note.untitled')}</strong>
              <p>{note.isLocked ? t('note.encryptedPreview') : note.preview || t('trash.noPreview')}</p>
              <time dateTime={note.updatedAt}>
                {t('trash.deletedAt', { date: formatTrashDate(note.updatedAt) })}
              </time>
            </div>
            <div className="sn-trash-row__actions">
              <button
                className="sn-mini-button"
                onClick={() => onRestore(note.id)}
                type="button"
              >
                {t('trash.restore')}
              </button>
              <button
                className="sn-mini-button sn-mini-button--danger"
                onClick={() => setNotePendingPurge(note)}
                type="button"
              >
                {t('trash.deleteForever')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      </section>
      {notePendingPurge ? (
        <ConfirmationDialog
          confirmLabel={t('trash.deleteForever')}
          description={t('trash.purgeDescription', {
            title: notePendingPurge.title.trim() || t('note.untitled'),
          })}
          isPending={purgeState === 'pending'}
          error={purgeState === 'failed' ? t('trash.purgeFailed') : undefined}
          onCancel={() => {
            if (purgeState === 'pending') return
            setNotePendingPurge(null)
            setPurgeState('ready')
          }}
          onConfirm={() => { void confirmPurge() }}
          title={t('trash.purgeConfirm')}
        />
      ) : null}
    </>
  )
}
