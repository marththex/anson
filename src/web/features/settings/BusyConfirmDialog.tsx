import { useId } from 'react';
import type { ReactNode } from 'react';
import { ModalDialog } from '../../components/ModalDialog.js';

/**
 * A confirmation like `ConfirmDialog`, but while the action runs Escape and Cancel do nothing, so
 * a failure is never reported to a dialog nobody can see. Cancel has the first focus.
 */
export function BusyConfirmDialog({
  title,
  message,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  const messageId = useId();
  return (
    <ModalDialog title={title} onClose={onCancel} describedBy={messageId} busy={busy}>
      <p id={messageId}>{message}</p>
      <div className="dialog-actions">
        <button type="button" data-autofocus disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}
