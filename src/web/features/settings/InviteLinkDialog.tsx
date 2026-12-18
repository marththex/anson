import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useAnnouncer } from '../../components/Announcer.js';
import { ModalDialog } from '../../components/ModalDialog.js';

/**
 * Shows a one-time invite or reset link. The link lives only in the caller's state: it is never
 * written to storage or logged, and it is gone once the dialog closes.
 */
export function InviteLinkDialog({
  title,
  link,
  expiresAt,
  onClose,
  onRevoke,
  error,
}: {
  title: string;
  link: string;
  expiresAt?: string | undefined;
  onClose: () => void;
  /** Present for invites: offers to revoke the invite that was just created. */
  onRevoke?: (() => void) | undefined;
  /** A failure from an action started in this dialog; shown here because the page is inert. */
  error?: string | undefined;
}): ReactNode {
  const { announce } = useAnnouncer();
  const warningId = useId();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [copyProblem, setCopyProblem] = useState<string | undefined>();

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setCopyProblem(undefined);
      announce('Link copied to the clipboard');
    } catch {
      input.current?.select();
      setCopyProblem(
        'Could not copy automatically. The link is selected: press Ctrl+C to copy it.',
      );
    }
  };

  const expiry = expiresAt ? new Date(expiresAt) : undefined;
  return (
    <ModalDialog title={title} onClose={onClose} describedBy={warningId}>
      <p id={warningId} className="warning-text">
        This link is shown once. Copy it now: it cannot be shown again after you close this dialog.
      </p>
      {expiry && !Number.isNaN(expiry.getTime()) ? <p>Expires {expiry.toLocaleString()}.</p> : null}
      {error || copyProblem ? <p role="alert">{error ?? copyProblem}</p> : null}
      <p role="status">{copied ? 'Link copied to the clipboard.' : ''}</p>
      <label htmlFor={inputId}>Link</label>
      <input
        ref={input}
        id={inputId}
        type="text"
        readOnly
        value={link}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="dialog-actions">
        <button type="button" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
        {onRevoke ? (
          <button type="button" onClick={onRevoke}>
            Revoke invite
          </button>
        ) : null}
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </ModalDialog>
  );
}
