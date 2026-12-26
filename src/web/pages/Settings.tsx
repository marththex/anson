import { Link, NavLink, Navigate } from 'react-router';
import type { ReactNode } from 'react';
import { useAuth } from '../app/auth.js';
import { readLastBoard } from '../app/boards.js';
import { AccountTab } from '../features/settings/AccountTab.js';
import { ModelsTab } from '../features/settings/ModelsTab.js';
import { UsersTab } from '../features/settings/UsersTab.js';

/** Signed-in settings (design 16.9). The Users and Models tabs are for admins only; the server checks too. */
export function Settings({ tab }: { tab: string | undefined }): ReactNode {
  const { state } = useAuth();
  if (state.status !== 'signed-in') return null;
  const { user } = state;
  const isAdmin = user.role === 'admin';
  const lastBoard = readLastBoard(user.id);
  if (tab !== 'account' && !((tab === 'users' || tab === 'models') && isAdmin))
    return <Navigate to="/settings/account" replace />;

  return (
    <section>
      <h1>Settings</h1>
      {lastBoard ? (
        <p>
          <Link to={`/b/${encodeURIComponent(lastBoard)}/settings/board`}>Board settings</Link>
        </p>
      ) : null}
      <nav aria-label="Settings sections" className="settings-tabs">
        <NavLink to="/settings/account">Account</NavLink>
        {isAdmin ? <NavLink to="/settings/users">Users</NavLink> : null}
        {isAdmin ? <NavLink to="/settings/models">Models</NavLink> : null}
      </nav>
      {tab === 'account' ? (
        <AccountTab user={user} />
      ) : tab === 'models' ? (
        <ModelsTab />
      ) : (
        <UsersTab />
      )}
    </section>
  );
}
