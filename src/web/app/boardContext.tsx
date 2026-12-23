import { createContext, useContext, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getJson, isNotFound } from '../api/query.js';
import { queryKeys } from '../features/live/queryKeys.js';
import { useBoardStream } from '../features/live/useBoardStream.js';
import { NotFound } from '../pages/NotFound.js';
import { writeLastBoard } from './boards.js';
import { useAuth } from './auth.js';

export interface BoardColumn {
  id: string;
  name: string;
  version: number;
  [field: string]: unknown;
}

/** `GET /api/boards/:key` (web-api notes). Columns carry the version that `column.*` commands need. */
export interface BoardView {
  board: { id: string; key: string; name: string; version: number; [field: string]: unknown };
  columns: BoardColumn[];
  role: string;
  membershipRole: string | null;
  sprint: Record<string, unknown> | null;
  anson: { userId: string; paused: boolean } | null;
}

const BoardContext = createContext<BoardView | undefined>(undefined);

/** The loaded board for pages under `/b/:key`. */
export function useBoard(): BoardView {
  const value = useContext(BoardContext);
  if (!value) throw new Error('useBoard must be used inside BoardProvider');
  return value;
}

/** Opens the stream for a loaded board and shows Not found when access is lost. */
function BoardLive({ children }: { children: ReactNode }): ReactNode {
  const view = useBoard();
  const { refresh } = useAuth();
  const { accessLost } = useBoardStream(view.board.key);

  useEffect(() => {
    writeLastBoard(view.board.key);
  }, [view.board.key]);

  useEffect(() => {
    // A 401 on reconnect usually means the session ended: re-read it so signed-out shows login.
    if (accessLost) void refresh();
  }, [accessLost, refresh]);

  return accessLost ? <NotFound /> : children;
}

/**
 * Loads a board for `/b/:key`. Unknown and non-member boards give the same 404, so both render
 * the same Not found page. Loading and error states have a retry (REQ-UI-10).
 */
export function BoardProvider({
  boardKey,
  children,
}: {
  boardKey: string;
  children: ReactNode;
}): ReactNode {
  const query = useQuery({
    queryKey: queryKeys.view(boardKey),
    queryFn: getJson<BoardView>(`/api/boards/${encodeURIComponent(boardKey)}`),
  });

  // A 404 (also on a refresh) means no access. Any other failed refresh keeps the board on
  // screen and the stream open; only a board that never loaded shows the error page.
  if (query.isError && isNotFound(query.error)) return <NotFound />;
  const data = query.data;
  if (data === undefined) {
    if (!query.isError) return <p role="status">Loading board</p>;
    return (
      <section>
        <h1>Cannot load this board</h1>
        <p role="alert">The board could not be loaded. Try again.</p>
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </section>
    );
  }
  return (
    <BoardContext.Provider value={data}>
      <BoardLive>{children}</BoardLive>
    </BoardContext.Provider>
  );
}
