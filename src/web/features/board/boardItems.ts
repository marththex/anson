import type { BoardColumn } from '../../app/boardContext.js';
import type { AnsonMarkView } from '../anson/AnsonMarker.js';
import { queryKeys } from '../live/queryKeys.js';

/** The fields of an item in `GET /api/boards/:key/items` that the board page reads. */
export interface BoardItem {
  id: string;
  key: string;
  type: string;
  title: string;
  points: number | null;
  priority: string;
  labels: string[];
  rank: string;
  columnId: string;
  columnName: string;
  assignee: { id: string; username: string; displayName: string; kind: string } | null;
  blocked: boolean;
  blockedReason: string | null;
  version: number;
  /** The Anson marker's data (the items API sends it; null when Anson never touched the item). */
  ansonMark?: AnsonMarkView | null;
  [field: string]: unknown;
}

export interface ItemList {
  items: BoardItem[];
  nextCursor: string | null;
}

export type MovePosition = { afterItemId: string } | { beforeItemId: string };

/** The sprint cards of one board page. Under `queryKeys.items`, so stream frames refetch it. */
export function boardItemsKey(boardKey: string, sprintId: string): readonly unknown[] {
  return [...queryKeys.items(boardKey), 'board', sprintId];
}

export const ITEMS_LIMIT = 200;

export function boardItemsPath(boardKey: string, sprintId: string): string {
  const params = new URLSearchParams({ sprint: sprintId, limit: String(ITEMS_LIMIT) });
  return `/api/boards/${encodeURIComponent(boardKey)}/items?${params.toString()}`;
}

export interface ColumnInfo {
  id: string;
  name: string;
  statusGroup: string;
  wipLimit: number | null;
}

export function columnInfo(column: BoardColumn): ColumnInfo {
  return {
    id: column.id,
    name: column.name,
    statusGroup: typeof column.statusGroup === 'string' ? column.statusGroup : '',
    wipLimit: typeof column.wipLimit === 'number' ? column.wipLimit : null,
  };
}

/** Soft WIP limit (REQ-BRD-05#6): over when the count is above the limit. */
export function isOverLimit(count: number, limit: number | null): boolean {
  return limit !== null && count > limit;
}

/**
 * The list after moving one item: it takes the target column and, with a position, the place
 * before or after the anchor. Without a position it keeps its place in the list (the server
 * keeps its rank). Returns the same list when the item or anchor is missing.
 */
export function applyMove(
  items: readonly BoardItem[],
  itemId: string,
  column: { id: string; name: string },
  position?: MovePosition,
): BoardItem[] {
  const current = items.find((i) => i.id === itemId);
  if (!current) return [...items];
  const moved: BoardItem = { ...current, columnId: column.id, columnName: column.name };
  if (position === undefined) return items.map((i) => (i.id === itemId ? moved : i));
  const rest = items.filter((i) => i.id !== itemId);
  const anchorId = 'afterItemId' in position ? position.afterItemId : position.beforeItemId;
  const at = rest.findIndex((i) => i.id === anchorId);
  if (at < 0) return items.map((i) => (i.id === itemId ? moved : i));
  rest.splice('afterItemId' in position ? at + 1 : at, 0, moved);
  return rest;
}

/** Where a dragged card lands. `overId` is a card id, or `column:<id>` for the empty area. */
export interface DropTarget {
  columnId: string;
  position?: MovePosition;
}

export const columnDropId = (columnId: string): string => `column:${columnId}`;

export function dropTargetFor(
  items: readonly BoardItem[],
  activeId: string,
  overId: string,
): DropTarget | undefined {
  const active = items.find((i) => i.id === activeId);
  if (!active) return undefined;
  if (overId.startsWith('column:')) {
    const columnId = overId.slice('column:'.length);
    const last = [...items].reverse().find((i) => i.columnId === columnId && i.id !== activeId);
    return last ? { columnId, position: { afterItemId: last.id } } : { columnId };
  }
  const over = items.find((i) => i.id === overId);
  if (!over || over.id === active.id) return undefined;
  if (over.columnId === active.columnId) {
    // Dragging down inside a column lands after the card it is over, dragging up lands before it.
    const column = items.filter((i) => i.columnId === over.columnId);
    const down =
      column.findIndex((i) => i.id === active.id) < column.findIndex((i) => i.id === over.id);
    return {
      columnId: over.columnId,
      position: down ? { afterItemId: over.id } : { beforeItemId: over.id },
    };
  }
  return { columnId: over.columnId, position: { beforeItemId: over.id } };
}
