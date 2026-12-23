import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { NavLink, useMatch } from 'react-router';
import type { ReactNode } from 'react';
import { useAuth } from './auth.js';
import { BoardSwitcher } from './BoardSwitcher.js';
import { clearLastBoard, readLastBoard } from './boards.js';
import { SignOut } from './SignOut.js';
import { AppRoutes } from './router.js';

function MainNav(): ReactNode {
  const match = useMatch('/b/:key/*');
  // Off a board (settings, start page) the links use the last board when one is known.
  const key = match?.params.key ?? readLastBoard();
  const base = key ? `/b/${encodeURIComponent(key)}` : undefined;
  return (
    <nav aria-label="Main">
      <ul className="main-nav">
        <li>
          <NavLink to={match && base ? base : '/'} end>
            Home
          </NavLink>
        </li>
        {base ? (
          <>
            <li>
              <NavLink to={`${base}/board`}>Board</NavLink>
            </li>
            <li>
              <NavLink to={`${base}/backlog`}>Backlog</NavLink>
            </li>
            <li>
              <NavLink to={`${base}/retro`}>Retro</NavLink>
            </li>
          </>
        ) : null}
        <li>
          <NavLink to={match && base ? `${base}/settings` : '/settings/account'}>Settings</NavLink>
        </li>
      </ul>
    </nav>
  );
}

/**
 * Empties the query cache and the remembered board when the session ends or another user signs
 * in, so one person never sees the previous person's boards (the cache outlives sign-out).
 */
function useClearCacheOnUserChange(): void {
  const queryClient = useQueryClient();
  const { state } = useAuth();
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const status = state.status;
  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      status === 'signed-out' ||
      (userId !== undefined && previous.current !== undefined && previous.current !== userId)
    ) {
      queryClient.clear();
      clearLastBoard();
    }
    if (status === 'signed-out') previous.current = undefined;
    else if (userId !== undefined) previous.current = userId;
  }, [status, userId, queryClient]);
}

/** Page frame: header, a sidebar (`aside`) with the board switcher and main nav for signed-in users, and `main`. */
export function Shell(): ReactNode {
  const { state } = useAuth();
  const signedIn = state.status === 'signed-in';
  useClearCacheOnUserChange();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="app-header">
        <strong>Anson</strong>
        <SignOut />
      </header>
      <div className="app-body">
        {signedIn ? (
          <aside className="app-sidebar" aria-label="Boards and pages">
            <BoardSwitcher />
            <MainNav />
          </aside>
        ) : null}
        <main id="main" tabIndex={-1}>
          <AppRoutes />
        </main>
      </div>
    </>
  );
}
