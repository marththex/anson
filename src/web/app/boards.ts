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

export function readLastBoard(): string | undefined {
  try {
    return window.localStorage.getItem(LAST_BOARD) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeLastBoard(key: string): void {
  try {
    window.localStorage.setItem(LAST_BOARD, key);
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
