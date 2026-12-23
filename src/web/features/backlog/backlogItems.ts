import type { InfiniteData } from '@tanstack/react-query';
import type { BoardItem, ItemList, MovePosition } from '../board/boardItems.js';

export type RankAction = 'up' | 'down' | 'top' | 'bottom';

export const RANK_ACTIONS: readonly { action: RankAction; label: string }[] = [
  { action: 'up', label: 'Move up' },
  { action: 'down', label: 'Move down' },
  { action: 'top', label: 'To top' },
  { action: 'bottom', label: 'To bottom' },
];

/**
 * The `item.rank` position for a rank action on the item at `index` of the list shown, or
 * undefined when it cannot go there (already first or last). Neighbours are the rows shown, so
 * with a filter on, "Move up" goes above the previous visible row. While more pages exist the last
 * loaded row is not the last row, so "To bottom" and the last row's "Move down" are unavailable.
 */
export function rankPosition(
  items: readonly BoardItem[],
  index: number,
  action: RankAction,
  more = false,
): MovePosition | undefined {
  const first = items[0];
  const last = items[items.length - 1];
  switch (action) {
    case 'up': {
      const before = items[index - 1];
      return before ? { beforeItemId: before.id } : undefined;
    }
    case 'down': {
      const after = items[index + 1];
      return after ? { afterItemId: after.id } : undefined;
    }
    case 'top':
      return index > 0 && first ? { beforeItemId: first.id } : undefined;
    case 'bottom':
      return !more && index < items.length - 1 && last ? { afterItemId: last.id } : undefined;
  }
}

export type ItemPages = InfiniteData<ItemList, string | null>;

export function flatItems(data: ItemPages | undefined): BoardItem[] {
  return data ? data.pages.flatMap((page) => page.items) : [];
}

/** Applies `fn` to the flat list and cuts it into the same page sizes again. */
function mapFlat(data: ItemPages, fn: (items: BoardItem[]) => BoardItem[]): ItemPages {
  const next = fn(flatItems(data));
  let at = 0;
  const pages = data.pages.map((page, i) => {
    const size = i === data.pages.length - 1 ? next.length - at : page.items.length;
    const items = next.slice(at, at + size);
    at += size;
    return { ...page, items };
  });
  return { ...data, pages };
}

/** The pages after moving one item to a place before or after another (same as the server's rank). */
export function applyRank(data: ItemPages, itemId: string, position: MovePosition): ItemPages {
  return mapFlat(data, (items) => {
    const current = items.find((i) => i.id === itemId);
    if (!current) return items;
    const rest = items.filter((i) => i.id !== itemId);
    const anchorId = 'afterItemId' in position ? position.afterItemId : position.beforeItemId;
    const at = rest.findIndex((i) => i.id === anchorId);
    if (at < 0) return items;
    rest.splice('afterItemId' in position ? at + 1 : at, 0, current);
    return rest;
  });
}

/** The pages with one item's version and rank replaced. */
export function patchItem(
  data: ItemPages,
  itemId: string,
  fields: Partial<Pick<BoardItem, 'version' | 'rank'>>,
): ItemPages {
  return mapFlat(data, (items) => items.map((i) => (i.id === itemId ? { ...i, ...fields } : i)));
}

export interface Totals {
  count: number;
  points: number;
  unestimated: number;
}

export function totalsOf(items: readonly BoardItem[]): Totals {
  let points = 0;
  let unestimated = 0;
  for (const item of items) {
    if (item.points === null) unestimated += 1;
    else points += item.points;
  }
  return { count: items.length, points, unestimated };
}
