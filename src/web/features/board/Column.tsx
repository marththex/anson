import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Card } from './Card.js';
import { columnDropId, isOverLimit } from './boardItems.js';
import type { BoardItem, ColumnInfo } from './boardItems.js';

export interface ColumnProps {
  boardKey: string;
  column: ColumnInfo;
  columns: readonly ColumnInfo[];
  /** Cards shown (after filters). */
  items: readonly BoardItem[];
  /** All cards of the sprint in this column, for the count and the WIP limit. */
  total: number;
  /** Every unarchived card of the board in this column (the server's WIP rule); undefined while loading. */
  wipCount: number | undefined;
  /** The count is a lower bound: more cards exist than were read. */
  wipMore?: boolean;
  /** The count could not be read. */
  wipUnreadable?: boolean;
  /** A refresh of the count failed; the count shown may be old. */
  wipStale?: boolean;
  filtered: boolean;
  canMove: boolean;
  pending: ReadonlyMap<string, unknown>;
  onMove: (item: BoardItem, columnId: string) => void;
}

/** One column: name, count and WIP in the heading area, cards in a list (design 16.5). */
export function Column({
  boardKey,
  column,
  columns,
  items,
  total,
  wipCount,
  wipMore = false,
  wipUnreadable = false,
  wipStale = false,
  filtered,
  canMove,
  pending,
  onMove,
}: ColumnProps): ReactNode {
  const headingId = useId();
  const { setNodeRef } = useDroppable({ id: columnDropId(column.id), disabled: !canMove });
  const over = wipCount !== undefined && isOverLimit(wipCount, column.wipLimit);
  const countText = filtered ? `${items.length} of ${total} cards` : `${total} cards`;
  return (
    <section
      aria-labelledby={headingId}
      className={over ? 'board-column over-limit' : 'board-column'}
    >
      <h2 id={headingId}>{column.name}</h2>
      <p className="column-stats">
        <span>{countText}</span>
        {column.wipLimit === null ? null : (
          <span>
            {' '}
            {wipCount === undefined
              ? wipUnreadable
                ? `WIP limit ${column.wipLimit}. The WIP count could not be read.`
                : `WIP limit ${column.wipLimit}`
              : `WIP ${wipCount}${wipMore ? ' or more' : ''} of ${column.wipLimit}`}
          </span>
        )}
        {wipStale ? <span> WIP count may be out of date.</span> : null}
        {over ? <strong className="warning-text"> over limit</strong> : null}
      </p>
      <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
        <ul ref={setNodeRef} className="card-list" aria-label={`${column.name} cards`}>
          {items.map((item) => (
            <Card
              key={item.id}
              boardKey={boardKey}
              item={item}
              columns={columns}
              canMove={canMove}
              busy={pending.has(item.id)}
              onMove={onMove}
            />
          ))}
        </ul>
      </SortableContext>
      {items.length === 0 ? (
        <p className="column-empty">{filtered && total > 0 ? 'No cards match.' : 'No cards.'}</p>
      ) : null}
    </section>
  );
}
