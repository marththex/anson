import { useEffect } from 'react';
import { NavLink, useMatch } from 'react-router';
import type { ReactNode } from 'react';
import { AnsonStatus } from '../features/chat/AnsonStatus.js';
import { CommandPalette } from '../features/palette/CommandPalette.js';
import { OPEN_PALETTE_EVENT } from '../features/palette/events.js';
import { useAuth } from './auth.js';
import { BoardSwitcher } from './BoardSwitcher.js';
import { clearLastBoard, hasOtherUsersBoard, readLastBoard } from './boards.js';
import { SignOut } from './SignOut.js';
import { AppRoutes } from './router.js';

function MainNav(): ReactNode {
  const match = useMatch('/b/:key/*');
  // Off a board (settings, start page) the links use the last board when one is known.
  const { state } = useAuth();
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const key = match?.params.key ?? readLastBoard(userId);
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

/** Says so in the sidebar while no model is connected (REQ-CHAT-06). Shows nothing when unknown. */
function SidebarAnsonStatus(): ReactNode {
  const match = useMatch('/b/:key/*');
  return <AnsonStatus boardKey={match?.params.key} />;
}

export { OPEN_PALETTE_EVENT };

/** The top bar's middle (design 16.3): the sprint status line and the ⌘K box (a button that looks like an input). */
function TopBarTools(): ReactNode {
  return (
    <div className="top-bar-tools">
      {/* One string. P4-31 fills it with the sprint's day, points and risk; until then it says so. */}
      <p role="status" className="sprint-line">
        Sprint status appears here once sprints report it.
      </p>
      <button
        type="button"
        className="cmdk-box"
        aria-keyshortcuts="Control+K Meta+K"
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT))}
      >
        <span>Search or ask Anson</span> <kbd>Ctrl K</kbd>
      </button>
    </div>
  );
}

/**
 * Forgets a remembered board stored for another user (the entry holds its user id, so it is also ignored until then). The cache itself is emptied by
 * AuthProvider before the new user state is set. Sign-out clears the remembered board in SignOut;
 * an expired session on load keeps it.
 */
function useForgetBoardOnUserChange(): void {
  const { state } = useAuth();
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  useEffect(() => {
    if (userId !== undefined && hasOtherUsersBoard(userId)) clearLastBoard();
  }, [userId]);
}

/** Page frame: header, a sidebar (`aside`) with the board switcher and main nav for signed-in users, and `main`. */
export function Shell(): ReactNode {
  const { state } = useAuth();
  useForgetBoardOnUserChange();
  const signedIn = state.status === 'signed-in';
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="app-header">
        <strong>Anson</strong>
        {signedIn ? <TopBarTools /> : null}
        {signedIn ? <CommandPalette /> : null}
        <SignOut />
      </header>
      <div className="app-body">
        {signedIn ? (
          <aside className="app-sidebar" aria-label="Boards and pages">
            <BoardSwitcher />
            <MainNav />
            <SidebarAnsonStatus />
          </aside>
        ) : null}
        <main id="main" tabIndex={-1}>
          {/* Keyed by user: a direct swap remounts every page, so nothing of the old user stays. */}
          <AppRoutes key={userId ?? 'anonymous'} />
        </main>
      </div>
    </>
  );
}
