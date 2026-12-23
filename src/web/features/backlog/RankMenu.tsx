import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { RANK_ACTIONS } from './backlogItems.js';
import type { RankAction } from './backlogItems.js';

export interface RankMenuProps {
  itemKey: string;
  itemId: string;
  /** Which actions have somewhere to go (the first row cannot go up). */
  available: Readonly<Record<RankAction, boolean>>;
  /** A command for this item is running: its actions are off until it ends. */
  busy: boolean;
  /** Ranking is off (a key search lists in number order). */
  off: boolean;
  /** True when the row should take focus on its Rank button (after a rank change). */
  takeFocus: boolean;
  onFocused: () => void;
  onRank: (action: RankAction) => void;
}

/**
 * The Rank menu of one row: a disclosure button that shows four action buttons. Nothing happens
 * until a button is pressed (Enter or Space), so arrow keys only move between buttons. After an
 * action the menu closes and focus stays on the row's Rank button. Escape closes it too.
 */
export function RankMenu({
  itemKey,
  itemId,
  available,
  busy,
  off,
  takeFocus,
  onFocused,
  onRank,
}: RankMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);

  useEffect(() => {
    if (!takeFocus) return;
    trigger.current?.focus();
    onFocused();
  }, [takeFocus, onFocused]);

  useEffect(() => {
    if (!open || !focusFirst.current) return;
    focusFirst.current = false;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [open]);

  const close = (): void => {
    setOpen(false);
    trigger.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(
      menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = at;
    if (event.key === 'ArrowDown') next = (at + 1) % buttons.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else next = buttons.length - 1;
    buttons[next]?.focus();
  };

  return (
    <div
      className="rank-menu"
      onBlur={(event) => {
        // Focus moved to something outside the menu: close it. A null target (a click on a
        // button in Safari) is not a move out, so the click can still land.
        const next = event.relatedTarget;
        if (open && next !== null && !event.currentTarget.contains(next)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        data-rank-trigger={itemId}
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`Rank ${itemKey}`}
        disabled={off}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            setOpen(false);
          }
        }}
        onClick={() => {
          focusFirst.current = !open;
          setOpen(!open);
        }}
      >
        Rank
      </button>
      <div
        id={menuId}
        ref={menu}
        role="group"
        aria-label={`Rank actions for ${itemKey}`}
        hidden={!open}
        className="rank-actions"
      >
        {RANK_ACTIONS.map(({ action, label }) => (
          <button
            key={action}
            type="button"
            aria-label={`${label} ${itemKey}`}
            disabled={!available[action] || busy}
            onKeyDown={onKeyDown}
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              onRank(action);
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
