import { useCallback, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useBoard } from '../../app/boardContext.js';
import { BacklogPage } from '../../pages/BacklogPage.js';
import { BoardPage } from '../../pages/BoardPage.js';
import { ItemDrawer } from './ItemDrawer.js';

/** The list page behind the drawer, kept in the location state of the item link. */
export interface ItemBackground {
  page: 'board' | 'backlog';
  pathname: string;
  search: string;
}

export interface ItemLinkState {
  background?: ItemBackground;
}

export function readBackground(state: unknown): ItemBackground | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const b = (state as { background?: unknown }).background;
  if (typeof b !== 'object' || b === null) return undefined;
  const v = b as Record<string, unknown>;
  if (
    (v.page === 'board' || v.page === 'backlog') &&
    typeof v.pathname === 'string' &&
    typeof v.search === 'string'
  ) {
    return { page: v.page, pathname: v.pathname, search: v.search };
  }
  return undefined;
}

/**
 * Link props for an item (Board card, Backlog row, drawer link). The URL keeps the list's query
 * string, so its filters stay under the drawer, and the state remembers the page behind it.
 */
export function useItemLink(boardKey: string): (itemKey: string) => {
  to: string;
  state: ItemLinkState;
} {
  const location = useLocation();
  return useCallback(
    (itemKey: string) => {
      const background: ItemBackground = readBackground(location.state) ?? {
        page: location.pathname.endsWith('/backlog') ? 'backlog' : 'board',
        pathname: location.pathname,
        search: location.search,
      };
      return {
        to: `/b/${encodeURIComponent(boardKey)}/items/${encodeURIComponent(itemKey)}${location.search}`,
        state: { background },
      };
    },
    [boardKey, location.pathname, location.search, location.state],
  );
}

/**
 * True when the browser history has an entry before this one: React Router keeps the position in
 * `history.state.idx`. A step back from the first entry would change nothing (and leave Close
 * shut), so that case, or an unknown position, takes the Board fallback up front.
 */
function hasEarlierEntry(): boolean {
  const state: unknown = window.history.state;
  const idx =
    typeof state === 'object' && state !== null ? (state as { idx?: unknown }).idx : undefined;
  return typeof idx === 'number' && idx > 0;
}

/**
 * Closes the drawer: back to the page it was opened over (one step back in history), or to the
 * Board when the item was opened by its URL.
 */
export function useCloseItem(boardKey: string): () => void {
  const navigate = useNavigate();
  const location = useLocation();
  // A second call (double click, repeated Escape) before the route changes must not go back twice.
  const closing = useRef(false);
  useEffect(() => {
    closing.current = false;
  }, [location.key]);
  return useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    if (readBackground(location.state) && location.key !== 'default' && hasEarlierEntry()) {
      void navigate(-1);
    } else {
      void navigate(`/b/${encodeURIComponent(boardKey)}/board`, { replace: true });
    }
  }, [boardKey, location.key, location.state, navigate]);
}

/**
 * The element of `/b/:key/board`, `/b/:key/backlog` and `/b/:key/items/:itemKey`. All three
 * render the same component, so opening the drawer keeps the page behind it mounted (scroll,
 * drafts, filters); the item route shows the page named in the location state (the Board when
 * there is none) with the drawer on top.
 */
export function ListPage({ page }: { page?: 'board' | 'backlog' }): ReactNode {
  const { itemKey } = useParams();
  const location = useLocation();
  const { board } = useBoard();
  const close = useCloseItem(board.key);
  const behind = page ?? readBackground(location.state)?.page ?? 'board';
  return (
    <>
      {behind === 'backlog' ? <BacklogPage /> : <BoardPage />}
      {itemKey ? <ItemDrawer boardKey={board.key} itemKey={itemKey} onClose={close} /> : null}
    </>
  );
}
