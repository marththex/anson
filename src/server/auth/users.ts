import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import { notifyControl } from '../commands/events.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import type { Tx } from '../db/tx.js';
import { revokeUserSessions, truncateToHour } from './sessions.js';
import type { SessionUser } from './sessions.js';

type Role = 'admin' | 'user';

/** A human user as the admin list shows it. No password hash, no Anson row. */
export interface AdminUser {
  id: string;
  username: string;
  email: string | null;
  displayName: string;
  role: Role;
  isActive: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
}

interface UserRow {
  id: string;
  username: string;
  email: string | null;
  display_name: string;
  role: Role;
  is_active: boolean;
  created_at: Date;
  last_seen_at: Date | null;
}

const USER_COLUMNS = `id::text AS id, username, email, display_name, role, is_active,
                      created_at, last_seen_at`;

function toAdminUser(row: UserRow): AdminUser {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    isActive: row.is_active,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

/** Every human user, deactivated ones included. The Anson user is never listed. */
export async function listUsers(pool: Pool): Promise<AdminUser[]> {
  const { rows } = await pool.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM users WHERE kind = 'human' ORDER BY created_at, id`,
  );
  return rows.map(toAdminUser);
}

export interface LockedUser {
  kind: 'human' | 'anson';
  role: Role;
  isActive: boolean;
}

export type UserLockMode = 'share' | 'update';

/**
 * Locks the given user rows until commit, in one statement in ascending id order (the same order
 * `updateUser` takes its `FOR UPDATE` locks in, so transactions can wait for each other but never
 * form a cycle). The lock rule (AGENTS.md, Database rules): the per-board lock comes first, but
 * only in a transaction that writes board data (every command through `executeCommand`). Then a
 * transaction that touches a user's rows (sessions, invites, reset links, audit rows, or the user
 * itself) calls this for every user it will touch, before any dependent row; the foreign keys then
 * take no new lock on them. A transaction that writes no board data starts here. Never take a
 * conflicting board lock (SHARE, NO KEY UPDATE, UPDATE) after calling this.
 * Use `'update'` when the transaction will UPDATE a locked user (a `'share'` lock cannot be
 * upgraded without risking a deadlock), `'share'` otherwise. Ids that match no row are absent
 * from the result; undefined and repeated ids are ignored.
 */
export async function lockUsers(
  tx: Tx,
  ids: readonly (string | undefined)[],
  mode: UserLockMode,
): Promise<Map<string, LockedUser>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== undefined))];
  const lock = mode === 'update' ? 'FOR UPDATE' : 'FOR SHARE';
  const rows = await tx.query<{
    id: string;
    kind: 'human' | 'anson';
    role: Role;
    is_active: boolean;
  }>(
    `SELECT id::text AS id, kind, role, is_active FROM users
      WHERE id = ANY($1::uuid[]) ORDER BY users.id ${lock}`,
    [unique],
  );
  return new Map(rows.map((r) => [r.id, { kind: r.kind, role: r.role, isActive: r.is_active }]));
}

/** True for a human user who is an active admin. */
export function isActiveAdmin(user: LockedUser | undefined): boolean {
  return user !== undefined && user.kind === 'human' && user.role === 'admin' && user.isActive;
}

export interface UserChanges {
  role?: Role;
  displayName?: string;
  isActive?: boolean;
}

export interface UpdatedUser {
  user: AdminUser;
  sessionsRevoked: number;
}

interface LockedRow {
  id: string;
  kind: 'human' | 'anson';
  role: Role;
  is_active: boolean;
  display_name: string;
}

/**
 * Changes a user's role, display name or active state (admin action). One transaction:
 *
 * - It locks the target, the acting admin and every active admin (`FOR UPDATE`, in id order, so
 *   two such requests queue instead of deadlocking). Under those locks the active-admin count is
 *   exact, so two parallel requests that each demote a different one of two admins cannot both
 *   pass: the second re-reads the first's commit and answers 409 `last_admin`.
 * - The Anson user and unknown ids answer 404 and are never touched.
 * - Deactivating a user or demoting an admin consumes, in the same transaction, every unused
 *   invite the user created, every open reset link made by or for the user; deactivating also
 *   revokes all of the user's sessions.
 * - Each change writes its audit row (ids and enums only) in the same transaction.
 */
export async function updateUser(
  pool: Pool,
  targetId: string,
  actorId: string,
  changes: UserChanges,
  clock: Clock,
): Promise<Result<UpdatedUser>> {
  return withTx(pool, async (tx) => {
    const locked = await tx.query<LockedRow>(
      `SELECT id::text AS id, kind, role, is_active, display_name
         FROM users
        WHERE id = $1 OR id = $2 OR (kind = 'human' AND role = 'admin' AND is_active)
        ORDER BY users.id
          FOR UPDATE`,
      [targetId, actorId],
    );
    const target = locked.find((r) => r.id === targetId);
    if (target === undefined || target.kind !== 'human') {
      return err(commandError('not_found', 'User not found.'));
    }
    // The session said "admin" when the request began; a parallel request may have changed that.
    const actor = locked.find((r) => r.id === actorId);
    if (
      actor === undefined ||
      actor.kind !== 'human' ||
      actor.role !== 'admin' ||
      !actor.is_active
    ) {
      return err(commandError('forbidden', 'Only an admin can change users.'));
    }

    const role = changes.role ?? target.role;
    const isActive = changes.isActive ?? target.is_active;
    const displayName = changes.displayName ?? target.display_name;
    const roleChanged = role !== target.role;
    const activeChanged = isActive !== target.is_active;
    const nameChanged = displayName !== target.display_name;

    const wasActiveAdmin = target.role === 'admin' && target.is_active;
    const activeAdmins = locked.filter(
      (r) => r.kind === 'human' && r.role === 'admin' && r.is_active,
    ).length;
    if (wasActiveAdmin && (role !== 'admin' || !isActive) && activeAdmins <= 1) {
      return err(commandError('last_admin', 'There must be at least one active admin.'));
    }

    const now = clock.now();
    let sessionsRevoked = 0;
    if (roleChanged || activeChanged || nameChanged) {
      await tx.query(
        `UPDATE users SET role = $2, is_active = $3, display_name = $4, updated_at = $5
          WHERE id = $1`,
        [targetId, role, isActive, displayName, now],
      );
      const audit = { actorId, clock };
      const deactivated = activeChanged && !isActive;
      const demoted = roleChanged && target.role === 'admin';
      // The counts go on the audit row of the change that caused them (deactivation first), so
      // an admin can see afterwards why links died.
      const consumed = deactivated || demoted ? await consumeLinks(tx, targetId, now) : undefined;
      const consumedOn = deactivated ? 'active' : 'role';
      if (roleChanged) {
        await writeAudit(tx, 'user.role_changed', audit, {
          userId: targetId,
          from: target.role,
          to: role,
          ...(consumed !== undefined && consumedOn === 'role' ? consumed : {}),
        });
      }
      if (nameChanged) {
        await writeAudit(tx, 'user.display_name_changed', audit, { userId: targetId });
      }
      if (activeChanged) {
        await writeAudit(tx, 'user.active_changed', audit, {
          userId: targetId,
          isActive,
          ...(consumed !== undefined && consumedOn === 'active' ? consumed : {}),
        });
      }
      if (deactivated) {
        // Closes every live stream of the user at once (design 4.5); fires on commit only.
        await notifyControl(tx, [{ userId: targetId }]);
        sessionsRevoked = await revokeUserSessions(tx, targetId, clock);
        if (sessionsRevoked > 0) {
          await writeAudit(tx, 'user.sessions_revoked', audit, {
            userId: targetId,
            sessionsRevoked,
          });
        }
      }
    }

    const rows = await tx.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [
      targetId,
    ]);
    const row = rows[0];
    if (row === undefined) throw new Error('updateUser: user vanished');
    return ok({ user: toAdminUser(row), sessionsRevoked });
  });
}

/**
 * Consumes the links a user can no longer be trusted with: invites they created that are still
 * unused (an admin-role invite would otherwise outlive the admin) and reset links they made for
 * others or others made for them.
 */
async function consumeLinks(
  tx: Tx,
  userId: string,
  now: Date,
): Promise<{ invitesRevoked: number; resetLinksConsumed: number }> {
  const invites = await tx.query(
    `UPDATE invites SET revoked_at = $2
      WHERE created_by = $1 AND used_at IS NULL AND revoked_at IS NULL
      RETURNING id`,
    [userId, now],
  );
  const resets = await tx.query(
    `UPDATE password_resets SET used_at = $2
      WHERE (user_id = $1 OR created_by = $1) AND used_at IS NULL
      RETURNING id`,
    [userId, now],
  );
  return { invitesRevoked: invites.length, resetLinksConsumed: resets.length };
}

// ---------------------------------------------------------------------------------------------
// Own account
// ---------------------------------------------------------------------------------------------

export interface PasswordChange {
  userId: string;
  /** The session that stays signed in. */
  sessionId: string;
  /** The hash that the typed current password was verified against. */
  currentHash: string;
  /** An Argon2id hash made before the transaction starts. */
  newHash: string;
}

/**
 * Sets a new password and revokes the user's other sessions (design 6, REQ-ACC-10). Guarded by
 * the verified hash, so a password changed in the meantime is never overwritten (409).
 */
export async function changeOwnPassword(
  pool: Pool,
  change: PasswordChange,
  clock: Clock,
): Promise<Result<{ otherSessionsRevoked: number }>> {
  return withTx(pool, async (tx) => {
    const updated = await tx.query(
      `UPDATE users SET password_hash = $3, updated_at = $4
        WHERE id = $1 AND password_hash = $2 AND kind = 'human' AND is_active
        RETURNING id`,
      [change.userId, change.currentHash, change.newHash, clock.now()],
    );
    if (updated.length === 0) {
      return err(commandError('invalid_state', 'Your password just changed. Try again.'));
    }
    const otherSessionsRevoked = await revokeUserSessions(
      tx,
      change.userId,
      clock,
      change.sessionId,
    );
    await writeAudit(
      tx,
      'user.password_changed',
      { actorId: change.userId, clock },
      { userId: change.userId, otherSessionsRevoked },
    );
    return ok({ otherSessionsRevoked });
  });
}

export interface ProfileChanges {
  displayName?: string;
  username?: string;
  /** Null clears the address. */
  email?: string | null;
}

/**
 * Changes the signed-in user's own display name, username or email. Username and email are unique
 * ignoring case; a clash is a 422 naming the field. The role cannot be changed here.
 */
export async function updateOwnProfile(
  pool: Pool,
  userId: string,
  changes: ProfileChanges,
  clock: Clock,
): Promise<Result<SessionUser>> {
  return withTx(pool, async (tx) => {
    const rows = await tx.query<{
      username: string;
      email: string | null;
      display_name: string;
      role: Role;
    }>(
      `SELECT username, email, display_name, role FROM users
        WHERE id = $1 AND kind = 'human' AND is_active FOR UPDATE`,
      [userId],
    );
    const current = rows[0];
    if (current === undefined) return err(commandError('not_found', 'User not found.'));

    const username = changes.username ?? current.username;
    const email = changes.email === undefined ? current.email : changes.email;
    const displayName = changes.displayName ?? current.display_name;
    const usernameChanged = username !== current.username;
    const emailChanged = email !== current.email;
    const nameChanged = displayName !== current.display_name;

    if (usernameChanged || emailChanged || nameChanged) {
      const updated = await tx.tryQuery(
        `UPDATE users SET username = $2, email = $3, display_name = $4, updated_at = $5
          WHERE id = $1`,
        [userId, username, email, displayName, clock.now()],
      );
      if (!updated.ok) {
        if (updated.error.code !== 'key_taken') return err(updated.error);
        const field = updated.error.constraint === 'users_email_lower_key' ? 'email' : 'username';
        return err(
          commandError('validation_failed', 'That username or email is not available.', {
            fields: [{ path: field, message: 'Already in use.' }],
          }),
        );
      }
      const audit = { actorId: userId, clock };
      if (nameChanged) await writeAudit(tx, 'user.display_name_changed', audit, { userId });
      if (usernameChanged || emailChanged) {
        await writeAudit(tx, 'user.login_changed', audit, {
          userId,
          usernameChanged,
          emailChanged,
        });
      }
    }
    return ok({ id: userId, username, email, displayName, role: current.role });
  });
}

export interface OwnSession {
  id: string;
  createdAt: Date;
  /** Idle expiry: the session ends here unless it is used again. */
  idleExpiresAt: Date;
  expiresAt: Date;
  current: boolean;
}

/** The user's live sessions (not revoked, not expired), newest first. */
export async function listOwnSessions(
  pool: Pool,
  userId: string,
  currentSessionId: string,
  clock: Clock,
): Promise<OwnSession[]> {
  const { rows } = await pool.query<{
    id: string;
    created_at: Date;
    idle_expires_at: Date;
    expires_at: Date;
  }>(
    `SELECT id::text AS id, created_at, idle_expires_at, expires_at
       FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2 AND idle_expires_at > $2
      ORDER BY created_at DESC, id`,
    [userId, clock.now()],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    idleExpiresAt: r.idle_expires_at,
    expiresAt: r.expires_at,
    current: r.id === currentSessionId,
  }));
}

/**
 * Revokes one of the user's own live sessions. Another user's session, an unknown id and a session
 * that is already dead all answer 404, so the answer says nothing about other people's sessions.
 */
export async function revokeOwnSession(
  pool: Pool,
  userId: string,
  sessionId: string,
  clock: Clock,
): Promise<Result<void>> {
  return withTx(pool, async (tx) => {
    // Lock rule: the user row before their session row (the audit row points at the user).
    await lockUsers(tx, [userId], 'share');
    const now = clock.now();
    const revoked = await tx.query(
      `UPDATE sessions SET revoked_at = $3
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
          AND expires_at > $4 AND idle_expires_at > $4
        RETURNING id`,
      [sessionId, userId, truncateToHour(now), now],
    );
    if (revoked.length === 0) return err(commandError('not_found', 'Session not found.'));
    await writeAudit(
      tx,
      'user.sessions_revoked',
      { actorId: userId, clock },
      { userId, sessionsRevoked: 1 },
    );
    return ok(undefined);
  });
}
