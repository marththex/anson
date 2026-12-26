import type { ReactNode } from 'react';
import { Navigate, NavLink, useParams } from 'react-router';
import { useAuth } from '../app/auth.js';
import { useBoard } from '../app/boardContext.js';
import { AutonomyTab } from '../features/settings/AutonomyTab.js';
import { BoardTab } from '../features/settings/BoardTab.js';
import { MembersTab } from '../features/settings/MembersTab.js';
import { MemoryTab } from '../features/settings/MemoryTab.js';
import { NotFound } from './NotFound.js';

/**
 * Board settings at `/b/:key/settings/:tab?` (design 16.9): Board and Members for every member
 * (read-only unless Owner), Autonomy (Owners edit; others read a summary) and Anson memory (Members
 * and Owners), plus links to the account-level Account tab and, for Admins, Users.
 * Models and Voice tabs arrive with the features they configure.
 */
export function BoardSettings(): ReactNode {
  const { tab } = useParams();
  const { board, role } = useBoard();
  const { state } = useAuth();
  const isAdmin = state.status === 'signed-in' && state.user.role === 'admin';
  const base = `/b/${encodeURIComponent(board.key)}/settings`;

  if (tab === undefined) return <Navigate to={`${base}/board`} replace />;
  if (!['board', 'members', 'autonomy', 'memory'].includes(tab)) return <NotFound />;

  return (
    <section>
      <h1>Settings</h1>
      <p>{board.name}</p>
      <nav aria-label="Settings sections" className="settings-tabs">
        <NavLink to={`${base}/board`}>Board</NavLink>
        <NavLink to={`${base}/members`}>Members</NavLink>
        <NavLink to={`${base}/autonomy`}>Autonomy</NavLink>
        {role === 'viewer' ? null : <NavLink to={`${base}/memory`}>Anson memory</NavLink>}
        <NavLink to="/settings/account">Account</NavLink>
        {isAdmin ? <NavLink to="/settings/users">Users</NavLink> : null}
      </nav>
      {tab === 'board' ? (
        <BoardTab canRestore={isAdmin} />
      ) : tab === 'members' ? (
        <MembersTab />
      ) : tab === 'autonomy' ? (
        <AutonomyTab />
      ) : (
        <MemoryTab />
      )}
    </section>
  );
}
