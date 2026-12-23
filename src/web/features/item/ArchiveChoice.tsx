import { useId } from 'react';
import type { ReactNode } from 'react';
import { ModalDialog } from '../../components/ModalDialog.js';

/** True for the 409 `item.archive` answers when the item has active children. */
export function isChildrenConflict(error: {
  code: string;
  message: string;
  fields?: { path: string }[] | undefined;
}): boolean {
  return (
    error.code === 'invalid_state' &&
    (error.fields?.some((f) => f.path === 'archiveChildren') === true ||
      /active child/i.test(error.message))
  );
}

/** "ANS-5 has 2 active child items." from the server's message (no field names shown). */
function childSentence(itemKey: string, message: string): string {
  const n = /(\d+) active child/i.exec(message)?.[1];
  return n === undefined
    ? `${itemKey} has active child items.`
    : `${itemKey} has ${n} active child item${n === '1' ? '' : 's'}.`;
}

/**
 * The choice when archiving a parent that has active children (REQ-ITM-08#3): archive the
 * children too, or cancel and keep everything as it is. The server message says how many.
 */
export function ArchiveChildrenDialog({
  itemKey,
  message,
  busy,
  onArchiveAll,
  onCancel,
}: {
  itemKey: string;
  message: string;
  busy: boolean;
  onArchiveAll: () => void;
  onCancel: () => void;
}): ReactNode {
  const text = useId();
  return (
    <ModalDialog
      title={`Archive ${itemKey} with its children?`}
      onClose={onCancel}
      describedBy={text}
      busy={busy}
      liveRegions
    >
      <p id={text}>
        {childSentence(itemKey, message)} Archive them together with {itemKey}, or cancel to keep{' '}
        {itemKey} and its children as they are.
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          data-autofocus
          aria-disabled={busy}
          onClick={() => !busy && onCancel()}
        >
          Cancel
        </button>
        <button type="button" aria-disabled={busy} onClick={() => !busy && onArchiveAll()}>
          Archive {itemKey} and its children
        </button>
      </div>
    </ModalDialog>
  );
}

/** The choice when restoring a parent: its children archived with it can come back too. */
export function RestoreChildrenDialog({
  itemKey,
  busy,
  onRestore,
  onCancel,
}: {
  itemKey: string;
  busy: boolean;
  onRestore: (withChildren: boolean) => void;
  onCancel: () => void;
}): ReactNode {
  const text = useId();
  return (
    <ModalDialog
      title={`Restore ${itemKey}?`}
      onClose={onCancel}
      describedBy={text}
      busy={busy}
      liveRegions
    >
      <p id={text}>
        {itemKey} has child items. Children that were archived together with it can be restored too;
        children archived on their own stay archived.
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          data-autofocus
          aria-disabled={busy}
          onClick={() => !busy && onCancel()}
        >
          Cancel
        </button>
        <button type="button" aria-disabled={busy} onClick={() => !busy && onRestore(false)}>
          Restore {itemKey} only
        </button>
        <button type="button" aria-disabled={busy} onClick={() => !busy && onRestore(true)}>
          Restore {itemKey} and its children
        </button>
      </div>
    </ModalDialog>
  );
}
