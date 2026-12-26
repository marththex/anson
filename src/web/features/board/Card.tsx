import { useSortable } from '@dnd-kit/sortable';
import { Link } from 'react-router';
import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { AnsonMarker } from '../anson/AnsonMarker.js';
import { useItemLink } from '../item/ItemRoute.js';
import type { BoardItem, ColumnInfo } from './boardItems.js';

export interface CardProps {
  boardKey: string;
  item: BoardItem;
  columns: readonly ColumnInfo[];
  /** False for a viewer: the card is shown without the Move to menu or the drag handle. */
  canMove: boolean;
  busy: boolean;
  onMove: (item: BoardItem, columnId: string) => void;
}

/** The meta line: type, points, assignee, first two labels, blocked badge, Anson marker. */
function Meta({
  boardKey,
  item,
  canAct,
}: {
  boardKey: string;
  item: BoardItem;
  canAct: boolean;
}): ReactNode {
  const assignee = item.assignee;
  return (
    <p className="card-meta">
      <span>{item.type}</span>
      <span>{item.points === null ? 'No points' : `${item.points} pts`}</span>
      <span>{assignee ? assignee.displayName : 'Unassigned'}</span>
      {assignee?.kind === 'anson' ? <span className="anson-assignee">Anson</span> : null}
      <AnsonMarker boardKey={boardKey} itemKey={item.key} mark={item.ansonMark} canAct={canAct} />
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
    </p>
  );
}

/**
 * One card (design 16.5). The Move to menu is the main way to move it; the drag handle is an
 * extra for pointer and keyboard users (dnd-kit sortable).
 */
export function Card({ boardKey, item, columns, canMove, busy, onMove }: CardProps): ReactNode {
  const itemLink = useItemLink(boardKey);
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({
    id: item.id,
    disabled: !canMove,
  });
  // The menu only picks; the Move button commits. A native select changes on every arrow key in
  // some browsers, so committing on change would move the card on each press.
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const target = choice ?? item.columnId;
  const style: CSSProperties = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : '',
  };
  return (
    <li
      ref={setNodeRef}
      style={style}
      className={isDragging ? 'card card-dragging' : 'card'}
      aria-busy={busy}
    >
      <div className="card-head">
        <Link {...itemLink(item.key)}>
          <span className="card-key">{item.key}</span> {item.title}
        </Link>
        {canMove ? (
          <button
            type="button"
            className="drag-handle"
            aria-label={`Drag ${item.key}`}
            {...attributes}
            {...listeners}
          >
            <span aria-hidden="true">⠿</span>
          </button>
        ) : null}
      </div>
      <Meta boardKey={boardKey} item={item} canAct={canMove} />
      {canMove ? (
        <div className="card-move">
          <select
            aria-label={`Move ${item.key} to`}
            data-item-id={item.id}
            value={target}
            onChange={(event) => setChoice(event.target.value)}
          >
            {columns.map((column) => (
              <option key={column.id} value={column.id}>
                {column.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy || target === item.columnId}
            aria-label={`Move ${item.key}`}
            onClick={() => onMove(item, target)}
          >
            Move
          </button>
        </div>
      ) : null}
    </li>
  );
}
