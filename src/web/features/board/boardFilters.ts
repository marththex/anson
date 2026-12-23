import type { BoardItem } from './boardItems.js';

/** Board filters live in the URL query string, so a filtered view can be shared (REQ-ITM-10). */
export interface BoardFilters {
  q: string;
  type: string;
  priority: string;
  /** A user id, `me` or `none`. */
  assignee: string;
  label: string;
  blocked: boolean;
}

export const FILTER_NAMES = ['q', 'type', 'priority', 'assignee', 'label', 'blocked'] as const;

export function readFilters(params: URLSearchParams): BoardFilters {
  return {
    q: params.get('q') ?? '',
    type: params.get('type') ?? '',
    priority: params.get('priority') ?? '',
    assignee: params.get('assignee') ?? '',
    label: params.get('label') ?? '',
    blocked: params.get('blocked') === 'true',
  };
}

/** Writes one filter into a copy of the params; an empty value removes it. */
export function withFilter(
  params: URLSearchParams,
  name: (typeof FILTER_NAMES)[number],
  value: string,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === '' || value === 'false') next.delete(name);
  else next.set(name, value);
  return next;
}

export function hasFilters(filters: BoardFilters): boolean {
  return (
    filters.q !== '' ||
    filters.type !== '' ||
    filters.priority !== '' ||
    filters.assignee !== '' ||
    filters.label !== '' ||
    filters.blocked
  );
}

export function matchesFilters(
  item: BoardItem,
  f: BoardFilters,
  myUserId: string | undefined,
): boolean {
  const q = f.q.trim().toLowerCase();
  if (q !== '' && !item.key.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q)) {
    return false;
  }
  if (f.type !== '' && item.type !== f.type) return false;
  if (f.priority !== '' && item.priority !== f.priority) return false;
  if (f.label !== '' && !item.labels.includes(f.label)) return false;
  if (f.blocked && !item.blocked) return false;
  if (f.assignee === 'none') return item.assignee === null;
  if (f.assignee === 'me') return myUserId !== undefined && item.assignee?.id === myUserId;
  if (f.assignee !== '') return item.assignee?.id === f.assignee;
  return true;
}
