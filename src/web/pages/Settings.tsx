import { NavLink, Navigate } from 'react-router';
import type { ReactNode } from 'react';
import { useAuth } from '../app/auth.js';
import { AccountTab } from '../features/settings/AccountTab.js';
import { UsersTab } from '../features/settings/UsersTab.js';

/** Signed-in settings (design 16.9). The Users tab is for admins only; the server checks too. */
export function Settings({ tab }: { tab: string | undefined }): ReactNode {
  const { state } = useAuth();
  if (state.status !== 'signed-in') return null;
  const { user } = state;
  const isAdmin = user.role === 'admin';
  if (tab !== 'account' && !(tab === 'users' && isAdmin))
    return <Navigate to="/settings/account" replace />;

  return (
    <section>
      <h1>Settings</h1>
      <nav aria-label="Settings sections" className="settings-tabs">
        <NavLink to="/settings/account">Account</NavLink>
        {isAdmin ? <NavLink to="/settings/users">Users</NavLink> : null}
      </nav>
      {tab === 'account' ? <AccountTab user={user} /> : <UsersTab />}
    </section>
  );
}
