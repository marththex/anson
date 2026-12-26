import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { BoardItem } from '../board/boardItems.js';
import { AnsonMarker } from '../anson/AnsonMarker.js';
import { useItemLink } from '../item/ItemRoute.js';
import { RankMenu } from './RankMenu.js';
import type { RankAction } from './backlogItems.js';

export interface SprintChoice {
  id: string;
  name: string;
}

export interface BacklogRowProps {
  boardKey: string;
  item: BoardItem;
  /** The sprint of the section the row is in; null in the Backlog section. */
  sprintId: string | null;
  sprints: readonly SprintChoice[];
  canEdit: boolean;
  busy: boolean;
  available: Readonly<Record<RankAction, boolean>>;
  takeFocus: boolean;
  /** The row link takes focus (the Rank button is disabled). */
  takeLinkFocus: boolean;
  onFocused: () => void;
  onRank: (item: BoardItem, action: RankAction) => void;
  onSetSprint: (item: BoardItem, sprintId: string | null) => void;
  onArchive: (item: BoardItem, archived: boolean) => void;
  /** Ranking is off (a key search lists in number order). */
  rankOff: boolean;
}

/**
 * One row of a section's ordered list. The Add to sprint select only picks; the Apply button
 * commits it, because a native select changes on every arrow key in some browsers.
 */
export function BacklogRow({
  boardKey,
  item,
  sprintId,
  sprints,
  canEdit,
  busy,
  available,
  takeFocus,
  takeLinkFocus,
  onFocused,
  onRank,
  onSetSprint,
  onArchive,
  rankOff,
}: BacklogRowProps): ReactNode {
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const current = sprintId ?? '';
  const target = choice ?? current;
  const itemLink = useItemLink(boardKey);
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!takeLinkFocus) return;
    link.current?.focus();
    onFocused();
  }, [takeLinkFocus, onFocused]);
  const archived = item.archived === true;
  const assignee = item.assignee;
  return (
    <li className="backlog-row" aria-busy={busy} data-item-id={item.id}>
      <div className="backlog-main">
        <Link ref={link} {...itemLink(item.key)}>
          <span className="card-key">{item.key}</span> {item.title}
        </Link>
        <p className="card-meta">
          <span>{item.type}</span>
          <span>{item.points === null ? 'No points' : `${item.points} pts`}</span>
          <span>{item.priority}</span>
          <span>{assignee ? assignee.displayName : 'Unassigned'}</span>
          {assignee?.kind === 'anson' ? <span className="anson-assignee">Anson</span> : null}
          <AnsonMarker
            boardKey={boardKey}
            itemKey={item.key}
            mark={item.ansonMark}
            canAct={canEdit}
          />
          {item.labels.slice(0, 2).map((label) => (
            <span key={label} className="card-label">
              {label}
            </span>
          ))}
          {item.blocked ? (
            <span className="badge-blocked">
              Blocked{item.blockedReason ? `: ${item.blockedReason}` : ''}
            </span>
          ) : null}
          {archived ? <strong>Archived</strong> : null}
        </p>
      </div>
      {canEdit ? (
        <div className="backlog-actions">
          {archived ? null : (
            <>
              <RankMenu
                itemKey={item.key}
                itemId={item.id}
                available={available}
                busy={busy}
                off={rankOff}
                takeFocus={takeFocus}
                onFocused={onFocused}
                onRank={(action) => onRank(item, action)}
              />
              <span className="sprint-pick">
                <select
                  aria-label={`Add ${item.key} to sprint`}
                  value={target}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  <option value="">Backlog</option>
                  {sprints.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={`Apply sprint for ${item.key}`}
                  disabled={busy || target === current}
                  onClick={() => {
                    onSetSprint(item, target === '' ? null : target);
                    setChoice(undefined);
                  }}
                >
                  Apply
                </button>
              </span>
            </>
          )}
          <button
            type="button"
            aria-label={`${archived ? 'Restore' : 'Archive'} ${item.key}`}
            disabled={busy}
            onClick={() => onArchive(item, !archived)}
          >
            {archived ? 'Restore' : 'Archive'}
          </button>
        </div>
      ) : null}
    </li>
  );
}
