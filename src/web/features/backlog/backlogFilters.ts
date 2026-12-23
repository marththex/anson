import { ITEM_TYPES, PRIORITIES } from '../../../shared/index.js';
import { queryKeys } from '../live/queryKeys.js';

/**
 * Backlog filters live in the URL query string (REQ-ITM-10). The parameter names are the ones of
 * `GET /api/boards/:key/items`, so a shared URL reads the same on the page and in the API.
 */
export interface BacklogFilters {
  q: string;
  /** A comma list of item types. */
  type: string;
  /** A comma list of priorities. */
  priority: string;
  /** A user id, `me` or `none`. */
  assignee: string;
  /** A comma list; an item must carry all of them. */
  label: string;
  /** `none` (the backlog), `active` or a sprint id. Empty shows every section. */
  sprint: string;
  /** An epic's item key. */
  epic: string;
  blocked: boolean;
  /** Empty hides archived items, `true` shows them with the others, `only` shows just them. */
  archived: '' | 'true' | 'only';
}

export const FILTER_PARAMS = [
  'q',
  'type',
  'priority',
  'assignee',
  'label',
  'sprint',
  'epic',
  'blocked',
  'archived',
] as const;
export type FilterParam = (typeof FILTER_PARAMS)[number];

export function readBacklogFilters(params: URLSearchParams): BacklogFilters {
  const archived = params.get('archived');
  return {
    q: params.get('q') ?? '',
    type: params.get('type') ?? '',
    priority: params.get('priority') ?? '',
    assignee: params.get('assignee') ?? '',
    label: params.get('label') ?? '',
    sprint: params.get('sprint') ?? '',
    epic: params.get('epic') ?? '',
    blocked: params.get('blocked') === 'true',
    archived: archived === 'true' || archived === 'only' ? archived : '',
  };
}

/** Writes one filter into a copy of the params; an empty value removes it. */
export function withBacklogFilter(
  params: URLSearchParams,
  name: FilterParam,
  value: string,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === '' || value === 'false') next.delete(name);
  else next.set(name, value);
  return next;
}

export function hasBacklogFilters(filters: BacklogFilters): boolean {
  return FILTER_PARAMS.some((name) => {
    const value = filters[name];
    return value !== '' && value !== false;
  });
}

export const MAX_QUERY_LENGTH = 200;
const LABEL = /^[A-Za-z0-9_.:-]{1,30}$/;
const EPIC = /^[A-Za-z][A-Za-z0-9]{1,5}-[1-9][0-9]*$/;

/** The comma list the server accepts: trimmed, empty and invalid elements dropped, at most max. */
function cleanList(text: string, accept: (part: string) => boolean, max: number): string {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '' && accept(part))
    .slice(0, max)
    .join(',');
}

/** Whether the epic text is a complete item key (so it can be sent). */
export function isEpicKey(text: string): boolean {
  return EPIC.test(text.trim());
}

/** The server's key search (src/server/domain/search.ts): a key such as ans-1 or bare digits.
 * The list is then in item-number order, not rank order. */
export function isKeySearch(q: string): boolean {
  const text = q.trim();
  return /^[0-9]{1,9}$/.test(text) || /^[A-Za-z][A-Za-z0-9]{0,5}-[0-9]*$/.test(text);
}

/**
 * Only the filter parameters of the page URL, and only values the server accepts: a half-typed
 * epic key or label list is left out until it is valid, so the lists never answer 422.
 */
export function filterParams(filters: BacklogFilters): URLSearchParams {
  const params = new URLSearchParams();
  const set = (name: FilterParam, value: string): void => {
    if (value !== '') params.set(name, value);
  };
  set('q', filters.q.trim().slice(0, MAX_QUERY_LENGTH));
  set(
    'type',
    cleanList(filters.type, (p) => (ITEM_TYPES as readonly string[]).includes(p), 5),
  );
  set(
    'priority',
    cleanList(filters.priority, (p) => (PRIORITIES as readonly string[]).includes(p), 5),
  );
  set('assignee', filters.assignee.trim());
  set(
    'label',
    cleanList(filters.label, (p) => LABEL.test(p), 10),
  );
  set('sprint', filters.sprint.trim());
  set('epic', isEpicKey(filters.epic) ? filters.epic.trim() : '');
  set('blocked', filters.blocked ? 'true' : '');
  set('archived', filters.archived);
  return params;
}

/** The part of a query key that names the filters. A new filter set is a new query, so a cursor
 * from one filter set is never sent with another (P2-15 carry-over). */
export function filterSignature(filters: BacklogFilters): string {
  return filterParams(filters).toString();
}

export const BACKLOG_LIMIT = 200;

/** `sprint` is a sprint id for a sprint section or `none` for the backlog section. */
export function sectionPath(
  boardKey: string,
  filters: BacklogFilters,
  sprint: string,
  cursor?: string,
): string {
  const params = filterParams(filters);
  params.set('sprint', sprint);
  params.set('limit', String(BACKLOG_LIMIT));
  if (cursor !== undefined) params.set('cursor', cursor);
  return `/api/boards/${encodeURIComponent(boardKey)}/items?${params.toString()}`;
}

export function sectionKey(
  boardKey: string,
  filters: BacklogFilters,
  sprint: string,
): readonly unknown[] {
  return [...queryKeys.items(boardKey), 'backlog', sprint, filterSignature(filters)];
}
