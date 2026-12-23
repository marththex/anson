import { useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { getJson } from '../api/query.js';
import { queryKeys } from '../features/live/queryKeys.js';
import { useAuth } from './auth.js';

export interface BoardSummary {
  id: string;
  key: string;
  name: string;
  archived: boolean;
  role: string;
  membershipRole: string | null;
}

interface BoardList {
  items: BoardSummary[];
}

const LAST_BOARD = 'anson.lastBoard';

interface StoredBoard {
  userId: string;
  key: string;
}

function readStored(): StoredBoard | undefined {
  try {
    const raw = window.localStorage.getItem(LAST_BOARD);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as Partial<StoredBoard> | null;
    return typeof value?.userId === 'string' && typeof value.key === 'string'
      ? { userId: value.userId, key: value.key }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The last board of this user. An entry stored for another user (or none) reads as nothing. */
export function readLastBoard(userId: string | undefined): string | undefined {
  const stored = readStored();
  return stored !== undefined && stored.userId === userId ? stored.key : undefined;
}

/** True when an entry exists that belongs to someone else. */
export function hasOtherUsersBoard(userId: string): boolean {
  const stored = readStored();
  return stored !== undefined && stored.userId !== userId;
}

export function writeLastBoard(userId: string, key: string): void {
  try {
    window.localStorage.setItem(LAST_BOARD, JSON.stringify({ userId, key }));
  } catch {
    // Storage can be blocked; the last board is only a convenience.
  }
}

export function clearLastBoard(): void {
  try {
    window.localStorage.removeItem(LAST_BOARD);
  } catch {
    // Storage can be blocked.
  }
}

/** Boards for the switcher and `/`: mine, or all for an Admin (`?all=1`). */
export function useBoards(): UseQueryResult<BoardList> {
  const { state } = useAuth();
  const signedIn = state.status === 'signed-in';
  const all = signedIn && state.user.role === 'admin';
  const userId = signedIn ? state.user.id : '';
  return useQuery({
    queryKey: queryKeys.boards(userId, all),
    queryFn: getJson<BoardList>(all ? '/api/boards?all=1' : '/api/boards'),
    enabled: signedIn,
  });
}
