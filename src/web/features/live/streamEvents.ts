import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { queryKeys } from './queryKeys.js';

/** The `data` of an `event: board` frame (design 4.5). Ids and enums only, never text. */
export interface BoardFrameData {
  id: number;
  type: string;
  entityType: string;
  entityId: string;
  itemId: string | null;
  entityVersion: number | null;
  actorType: string;
  actorId: string | null;
}

/** What the transport hands to the hook. `resync` and `retro` carry no id the hook must track. */
export type StreamFrame =
  | { kind: 'board'; data: BoardFrameData }
  | { kind: 'resync'; id?: number }
  | { kind: 'retro' }
  | { kind: 'lost' };

export function isBoardFrameData(value: unknown): value is BoardFrameData {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === 'number' && typeof v.type === 'string';
}

/** Item events that change which column a card is in (WIP counts read them). */
const COLUMN_CHANGING_ITEM_EVENTS: ReadonlySet<string> = new Set([
  'item.created',
  'item.moved',
  'item.archived',
  'item.unarchived',
]);

/**
 * Item events that change a sprint's membership, totals or commitment (sprint detail reads):
 * moving into or out of a sprint, a new or archived item, a move (Done changes totals) and an
 * edit (points). Ranks, assignments, links and criteria change none of it.
 */
const SPRINT_CHANGING_ITEM_EVENTS: ReadonlySet<string> = new Set([
  'item.created',
  'item.moved',
  'item.archived',
  'item.unarchived',
  'item.sprintSet',
  'item.updated',
]);

/** Pause, resume, mode and budget changes move the sidebar's Anson status. */
const ANSON_BOARD_EVENT = /^board\.(anson|autonomy|budget)/;

/** Query-key prefixes to invalidate for one event type. Unknown types refresh the whole board. */
export function invalidationsFor(boardKey: string, type: string): QueryKey[] {
  const k = queryKeys;
  const itemReads = [k.items(boardKey), k.itemDetails(boardKey), k.history(boardKey)];
  const prefix = type.split('.')[0];
  switch (prefix) {
    case 'item':
      return [
        ...itemReads,
        k.events(boardKey),
        k.panel(boardKey),
        ...(SPRINT_CHANGING_ITEM_EVENTS.has(type) ? [k.sprints(boardKey)] : []),
        ...(COLUMN_CHANGING_ITEM_EVENTS.has(type) ? [k.wip(boardKey)] : []),
      ];
    case 'comment':
      return [k.itemDetails(boardKey), k.history(boardKey), k.events(boardKey), k.panel(boardKey)];
    case 'sprint':
      return [
        k.sprints(boardKey),
        k.view(boardKey),
        k.members(boardKey),
        ...itemReads,
        k.events(boardKey),
        k.panel(boardKey),
      ];
    case 'board':
      if (type === 'board.ranksRebalanced') return [k.items(boardKey)];
      if (type.startsWith('board.member')) {
        return [k.members(boardKey), k.view(boardKey), k.events(boardKey)];
      }
      if (['board.updated', 'board.archived', 'board.restored'].includes(type)) {
        // The switcher shows the name and archived flag.
        return [k.boardsAll, k.view(boardKey), ...itemReads, k.events(boardKey)];
      }
      // Column changes (created, renamed, reordered, archived, rebalanced) also move WIP counts.
      return [
        k.view(boardKey),
        ...itemReads,
        k.events(boardKey),
        ...(type.startsWith('board.column') ? [k.wip(boardKey)] : []),
        ...(ANSON_BOARD_EVENT.test(type) ? [k.anson(boardKey), k.panel(boardKey)] : []),
      ];
    case 'member':
      return [k.members(boardKey), k.view(boardKey), k.events(boardKey)];
    default:
      // undo.*, anson.* and anything new: refresh the whole board.
      return [k.boardAll(boardKey)];
  }
}

/** Query-key prefixes a frame maps to. `resync` covers the whole board, `retro` the open retro. */
export function keysForFrame(boardKey: string, frame: StreamFrame): QueryKey[] {
  if (frame.kind === 'resync') return [queryKeys.boardAll(boardKey)];
  if (frame.kind === 'retro') return [queryKeys.retro(boardKey)];
  if (frame.kind === 'board') return invalidationsFor(boardKey, frame.data.type);
  return [];
}

function isPrefix(shorter: QueryKey, longer: QueryKey): boolean {
  return shorter.length <= longer.length && shorter.every((part, i) => part === longer[i]);
}

/** De-duplicates key prefixes and drops those covered by a broader one. */
export function minimalKeys(keys: QueryKey[]): QueryKey[] {
  const unique = keys.filter(
    (key, i) => keys.findIndex((other) => isPrefix(other, key) && isPrefix(key, other)) === i,
  );
  return unique.filter((key) => !unique.some((other) => other !== key && isPrefix(other, key)));
}

interface CachedItem {
  id?: unknown;
  key?: unknown;
  columnName?: unknown;
}

/**
 * The cached item with this id from the newest data that is not invalidated. Inactive lists that
 * were only marked invalid (not refetched) hold old column names, so they are skipped.
 */
function findItem(client: QueryClient, boardKey: string, itemId: string): CachedItem | undefined {
  const cache = client.getQueryCache();
  const queries = [
    ...cache.findAll({ queryKey: queryKeys.items(boardKey) }),
    ...cache.findAll({ queryKey: queryKeys.itemDetails(boardKey) }),
  ]
    .filter((query) => !query.state.isInvalidated && query.state.data !== undefined)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  for (const query of queries) {
    const data = query.state.data;
    if (typeof data !== 'object' || data === null) continue;
    const record = data as { items?: unknown; item?: unknown; pages?: unknown };
    // A list (`items`), a detail (`item`) or an infinite list (`pages[].items`, the Backlog).
    const pageItems = Array.isArray(record.pages)
      ? (record.pages as { items?: unknown }[]).flatMap((page) =>
          page && Array.isArray(page.items) ? (page.items as unknown[]) : [],
        )
      : [];
    const list = Array.isArray(record.items)
      ? record.items
      : record.item
        ? [record.item]
        : pageItems;
    for (const candidate of list as CachedItem[]) {
      if (candidate && candidate.id === itemId) return candidate;
    }
  }
  return undefined;
}

/**
 * A short human-readable line for a frame, or null when nothing should be said. Item keys and
 * column names come from queries already in the cache; without them the wording is generic.
 * Frames carry no text and retro frames are never announced.
 */
export function announcementFor(
  client: QueryClient,
  boardKey: string,
  frame: StreamFrame,
  myUserId: string | undefined,
): string | null {
  if (frame.kind !== 'board') return null;
  const { data } = frame;
  if (myUserId !== undefined && data.actorType === 'user' && data.actorId === myUserId) {
    return null;
  }
  const item = data.itemId ? findItem(client, boardKey, data.itemId) : undefined;
  const ref = typeof item?.key === 'string' ? item.key : 'An item';
  const column = typeof item?.columnName === 'string' ? item.columnName : undefined;
  switch (data.type) {
    case 'item.created':
      return `${ref} was created`;
    case 'item.moved':
      return column ? `${ref} moved to ${column}` : `${ref} was moved`;
    case 'item.archived':
      return `${ref} was archived`;
    case 'item.unarchived':
      return `${ref} was restored`;
    case 'item.assigned':
      return `${ref} was assigned`;
    case 'item.ranked':
    case 'board.ranksRebalanced':
    case 'board.columnsRebalanced':
      return null;
    case 'comment.added':
      return `A comment was added to ${ref === 'An item' ? 'an item' : ref}`;
    case 'sprint.started':
      return 'The sprint was started';
    case 'sprint.completed':
      return 'The sprint was completed';
    case 'board.memberAdded':
    case 'board.memberRemoved':
    case 'board.memberRoleSet':
      return 'Board members changed';
    default:
      if (data.type.startsWith('item.')) return `${ref} was updated`;
      if (data.type.startsWith('undo.')) return 'A change was undone';
      return 'The board was updated';
  }
}
