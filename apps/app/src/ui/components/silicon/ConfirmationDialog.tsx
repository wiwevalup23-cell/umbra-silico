import { useRef } from 'react'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { RetroDialogShell } from './RetroDialogShell'
import { useTranslation } from '@/ui/i18n/use-translation'

type ConfirmationDialogProps = {
  confirmLabel: string
  description: string
  error?: string
  isPending?: boolean
  onCancel: () => void
  onConfirm: () => void
  title: string
}

export function ConfirmationDialog({
  confirmLabel,
  description,
  error,
  isPending = false,
  onCancel,
  onConfirm,
  title,
}: ConfirmationDialogProps) {
  const { t } = useTranslation()
  const cancelButtonRef = useRef<HTMLButtonElement>(null)

  return (
    <RetroDialogShell
      className="sn-modal--confirm"
      closeDisabled={isPending}
      describedBy="sn-confirm-dialog-description"
      initialFocusRef={cancelButtonRef}
      labelledBy="sn-confirm-dialog-title"
      onClose={onCancel}
      title={t('dialog.confirmAction')}
    >
      <div className="sn-confirm-dialog">
        <span className="sn-modal-icon sn-modal-icon--danger" aria-hidden="true">
          <UiIcon name="trash" />
        </span>
        <div>
          <h3 id="sn-confirm-dialog-title">{title}</h3>
          <p id="sn-confirm-dialog-description">{description}</p>
          {error ? <p className="sn-property-error" role="alert">{error}</p> : null}
        </div>
      </div>
      <div className="sn-modal-actions sn-confirm-dialog__actions">
        <button
          disabled={isPending}
          onClick={onCancel}
          ref={cancelButtonRef}
          type="button"
        >
          {t('action.cancel')}
        </button>
        <button
          className="sn-danger-button"
          disabled={isPending}
          onClick={onConfirm}
          type="button"
        >
          {isPending ? t('action.deleting') : confirmLabel}
        </button>
      </div>
    </RetroDialogShell>
  )
}
