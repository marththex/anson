import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useMounted } from '../backlog/useMounted.js';
import { formatWhen } from '../item/itemApi.js';
import { refreshAfterChange } from '../panel/NeedsYou.js';
import { problemText, undoEvent } from '../panel/panelApi.js';

/** What an item read carries for the marker (`AnsonMark` in `server/domain/queries.ts`). */
export interface AnsonMarkView {
  eventId: number;
  kind: 'created' | 'changed';
  reason: string | null;
  trigger: { type: string; ref: string | null } | null;
  occurredAt: string;
  /** The change was undone: the item no longer shows Anson's state. */
  undone: boolean;
  /** The item's state changed after Anson's change. */
  superseded: boolean;
  /** At least one of those later changes was a person's (else the system's). */
  supersededByPerson?: boolean;
  /** The server says the event may be undone now (not undone, not superseded, undoable). */
  undoable: boolean;
}

export interface AnsonMarkerProps {
  boardKey: string;
  itemKey: string;
  mark: AnsonMarkView | null | undefined;
  /** False for a Viewer: no Undo (the server refuses it too). */
  canAct: boolean;
}

const triggerWords: Readonly<Record<string, string>> = {
  request: 'a request in the chat',
  schedule: 'a schedule',
  event: 'a board event',
  manual: 'a person',
};

/** The accessible name: "Created by Anson", "Changed by Anson" or, once undone, the plain fact. */
export function markerLabel(mark: AnsonMarkView): string {
  if (mark.undone) return "Anson's change was undone";
  return mark.kind === 'created' ? 'Created by Anson' : 'Changed by Anson';
}

/**
 * An item that was undone from a popover may remount (the card moved to another column when its
 * move was undone). The marker of that item takes focus when it mounts next.
 */
let pendingFocus: { itemKey: string; until: number } | undefined;

const isPending = (itemKey: string): boolean =>
  pendingFocus !== undefined && pendingFocus.itemKey === itemKey && Date.now() < pendingFocus.until;

function TriggerLine({
  boardKey,
  trigger,
}: {
  boardKey: string;
  trigger: AnsonMarkView['trigger'];
}): ReactNode {
  if (trigger === null) return null;
  const what = triggerWords[trigger.type] ?? 'Anson';
  const base = `/b/${encodeURIComponent(boardKey)}`;
  // A request names a chat message; a schedule or event has no page of its own, so its run is in
  // "What Anson did" on Home (design 16.3).
  const link =
    trigger.type === 'request' && trigger.ref !== null ? (
      <Link to={{ pathname: base, hash: `#message-${trigger.ref}` }}>Open the message</Link>
    ) : (
      <Link to={base}>See what Anson did</Link>
    );
  return (
    <p>
      Started by {what}. {link}
    </p>
  );
}

/**
 * The Anson marker (REQ-CHAT-08, design 16.6): a small button on an item Anson created or last
 * changed. It opens a popover with Anson's reason, what started it, when, and Undo while the
 * server says the change can still be undone. Escape closes it and returns focus to the button.
 * The popover is a native `popover="manual"` element (top layer, so a card or row never clips it);
 * this component owns open, close and focus.
 */
export function AnsonMarker({ boardKey, itemKey, mark, canAct }: AnsonMarkerProps): ReactNode {
  const id = useId();
  const client = useQueryClient();
  const mounted = useMounted();
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [done, setDone] = useState(false);
  const present = mark !== null && mark !== undefined;

  useEffect(() => {
    if (!isPending(itemKey)) return;
    pendingFocus = undefined;
    button.current?.focus();
  }, [itemKey]);

  useEffect(() => {
    if (!open) return undefined;
    const element = panel.current;
    try {
      element?.showPopover();
    } catch {
      // Without the Popover API the element is simply a positioned block.
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      setOpen(false);
    };
    // The popover is placed once, from the marker's position: when the page moves under it, close it.
    const onMove = (event: Event): void => {
      if (event.target instanceof Node && element?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      try {
        element?.hidePopover();
      } catch {
        // Already hidden.
      }
    };
  }, [open]);

  if (!present) return null;

  const close = (): void => {
    setOpen(false);
    button.current?.focus();
  };

  const toggle = (): void => {
    if (open) {
      close();
      return;
    }
    const rect = button.current?.getBoundingClientRect();
    if (rect !== undefined) {
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 328));
      setPlace({ top: rect.bottom + 4, left });
    }
    setProblem(undefined);
    setDone(false);
    setOpen(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || !open) return;
    // The drawer is a modal dialog that closes on Escape: this Escape is only for the popover.
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  const undo = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    const result = await undoEvent(boardKey, mark.eventId);
    if (!mounted.current) return;
    setBusy(false);
    if (result.ok) {
      setDone(true);
      pendingFocus = { itemKey, until: Date.now() + 5000 };
      // The Undo button goes away with its result: keep focus inside the popover.
      panel.current?.focus();
      refreshAfterChange(client, boardKey);
      return;
    }
    setProblem(problemText(result.error));
    // A refusal such as "already undone" means the read is stale: read it again.
    refreshAfterChange(client, boardKey);
  };

  const label = markerLabel(mark);
  const showUndo = canAct && mark.undoable && !done;
  const reasonText =
    mark.reason !== null && mark.reason !== '' ? mark.reason : 'Anson gave no reason.';
  return (
    // The wrapper only keeps events from reaching a card or dialog around it; the button is the control.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <span
      ref={root}
      className="anson-marker-wrap"
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        // The marker and its popover are one unit: focus moving anywhere outside it (Tab or
        // Shift+Tab) closes it.
        const next = event.relatedTarget;
        if (open && next instanceof Node && !root.current?.contains(next)) setOpen(false);
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        ref={button}
        type="button"
        className={mark.undone ? 'anson-marker anson-marker-undone' : 'anson-marker'}
        aria-label={label}
        aria-expanded={open}
        aria-controls={`${id}-pop`}
        aria-describedby={open ? `${id}-pop` : undefined}
        onClick={toggle}
      >
        <span aria-hidden="true">✦ Anson</span>
      </button>
      {open ? (
        <div
          ref={panel}
          id={`${id}-pop`}
          role="dialog"
          aria-label={label}
          // A non-modal popover: no focus trap, Tab moves on and the popover closes on blur.
          tabIndex={-1}
          popover="manual"
          className="anson-popover"
          style={place}
        >
          <p>
            <strong>{label}</strong>
          </p>
          {mark.undone ? (
            <p>This item is back to how it was before Anson's change.</p>
          ) : mark.superseded ? (
            <>
              <p>
                {mark.supersededByPerson === true
                  ? 'A person changed this item after Anson did.'
                  : 'This item changed after Anson’s change.'}
              </p>
              <p>
                Undo is not offered here.{' '}
                <Link to={`/b/${encodeURIComponent(boardKey)}`}>What Anson did</Link> lists what can
                still be undone.
              </p>
            </>
          ) : null}
          <p>
            {mark.undone ? 'Anson’s reason was' : 'Why'}: {reasonText}
          </p>
          <TriggerLine boardKey={boardKey} trigger={mark.trigger} />
          <p>
            <time dateTime={mark.occurredAt}>{formatWhen(mark.occurredAt)}</time>
          </p>
          {showUndo ? (
            <button type="button" disabled={busy} onClick={() => void undo()}>
              Undo
            </button>
          ) : null}
          {done ? <p role="status">Undone.</p> : null}
          {problem !== undefined ? (
            <p className="form-error" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}
