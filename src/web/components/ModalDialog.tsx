import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { LiveRegions } from './Announcer.js';

/**
 * A native modal `<dialog>`. Mount it to open it and unmount it to close it. The browser traps
 * focus and makes the rest of the page inert; this component moves focus into the dialog (the
 * element marked `data-autofocus`, else the first control) and gives it back to the opener on
 * close. Escape calls `onClose`.
 */
export function ModalDialog({
  title,
  onClose,
  children,
  describedBy,
  busy = false,
  liveRegions = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  describedBy?: string;
  /** A command is running: Escape does not close the dialog. */
  busy?: boolean;
  /**
   * Keep a copy of the live regions inside: the dialog makes the page (and a drawer under it)
   * inert, and with it their regions. For dialogs that open over a page that announces things.
   */
  liveRegions?: boolean;
}): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    const target =
      dialog.querySelector<HTMLElement>('[data-autofocus]') ??
      dialog.querySelector<HTMLElement>('button, input, select, textarea, a[href]');
    (target ?? dialog).focus();
    return () => {
      if (dialog.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="modal-dialog"
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busyRef.current) closeRef.current();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
      {liveRegions ? <LiveRegions /> : null}
    </dialog>
  );
}

/**
 * Confirmation for a destructive action. The cancel button has the first focus. While `busy` (the
 * action is running) Escape, Cancel and the confirm button do nothing, so a failure is never
 * reported to a dialog nobody can see.
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  /** The action is running: Escape and both buttons are disabled. */
  busy?: boolean;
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
