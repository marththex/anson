import { createHash, randomBytes } from 'node:crypto';
import type { Clock } from '../../shared/clock.js';
import type { Pool } from '../db/pool.js';
import type { Tx } from '../db/tx.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const SESSION_IDLE_MS = 14 * DAY_MS;
export const SESSION_ABSOLUTE_MS = 30 * DAY_MS;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The start of the UTC hour. Every stored session time is cut to it (REQ-ACC-08#3). */
export function truncateToHour(date: Date): Date {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

/** SHA-256 of a session token; only this is stored (REQ-SEC-04). */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** The user fields a session carries. No password hash, no internal flags. */
export interface SessionUser {
  id: string;
  username: string;
  email: string | null;
  displayName: string;
  role: 'admin' | 'user';
}

export interface LoadedSession {
  id: string;
  csrfToken: string;
  user: SessionUser;
}

/** The session a browser already holds when it signs in again: its id and its owner. */
export interface PreviousSession {
  id: string;
  userId: string;
}

export interface NewSession {
  id: string;
  /** The raw token: goes into the cookie once and is never stored. */
  token: string;
  csrfToken: string;
  expiresAt: Date;
}

/** Inserts a session for a human user. The caller's transaction decides whether it commits. */
export async function createSession(tx: Tx, userId: string, clock: Clock): Promise<NewSession> {
  const now = clock.now();
  const expiresAt = truncateToHour(new Date(now.getTime() + SESSION_ABSOLUTE_MS));
  const idleExpiresAt = new Date(
    Math.min(
      truncateToHour(new Date(now.getTime() + SESSION_IDLE_MS)).getTime(),
      expiresAt.getTime(),
    ),
  );
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(24).toString('base64url');
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id::text AS id`,
    [hashToken(token), csrfToken, userId, truncateToHour(now), expiresAt, idleExpiresAt],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('createSession: insert returned no row');
  return { id: row.id, token, csrfToken, expiresAt };
}

interface SessionRow {
  id: string;
  csrf_token: string;
  expires_at: Date;
  idle_expires_at: Date;
  user_id: string;
  username: string;
  email: string | null;
  display_name: string;
  role: 'admin' | 'user';
  last_seen_at: Date | null;
}

/**
 * Finds the live session for a cookie token: not revoked, not past its absolute or idle
 * expiry, and the user is an active human (so deactivation stops open sessions on the next
 * request). Slides the idle expiry and `last_seen_at`, each at most once an hour because both
 * are cut to the hour and only written when that value is later than the stored one.
 */
export async function findSession(
  pool: Pool,
  token: string,
  clock: Clock,
): Promise<LoadedSession | undefined> {
  if (!TOKEN_PATTERN.test(token)) return undefined;
  const now = clock.now();
  const { rows } = await pool.query<SessionRow>(
    `SELECT s.id::text AS id, s.csrf_token, s.expires_at, s.idle_expires_at,
            u.id::text AS user_id, u.username, u.email, u.display_name, u.role, u.last_seen_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > $2
        AND s.idle_expires_at > $2
        AND u.is_active
        AND u.kind = 'human'`,
    [hashToken(token), now],
  );
  const row = rows[0];
  if (row === undefined) return undefined;

  const slidIdle = Math.min(
    truncateToHour(new Date(now.getTime() + SESSION_IDLE_MS)).getTime(),
    row.expires_at.getTime(),
  );
  if (slidIdle > row.idle_expires_at.getTime()) {
    await pool.query(
      'UPDATE sessions SET idle_expires_at = $2 WHERE id = $1 AND idle_expires_at < $2',
      [row.id, new Date(slidIdle)],
    );
  }
  const hour = truncateToHour(now);
  if (row.last_seen_at === null || row.last_seen_at.getTime() < hour.getTime()) {
    await pool.query(
      'UPDATE users SET last_seen_at = $2 WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < $2)',
      [row.user_id, hour],
    );
  }
  return {
    id: row.id,
    csrfToken: row.csrf_token,
    user: {
      id: row.user_id,
      username: row.username,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
    },
  };
}

/** Marks the session revoked (time cut to the hour). Already revoked rows keep their time. */
export async function revokeSession(pool: Pool, sessionId: string, clock: Clock): Promise<void> {
  await pool.query('UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [
    sessionId,
    truncateToHour(clock.now()),
  ]);
}

/** Like `revokeSession`, inside the caller's transaction (so it commits with its audit row). */
export async function revokeSessionIn(tx: Tx, sessionId: string, clock: Clock): Promise<void> {
  await tx.query('UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [
    sessionId,
    truncateToHour(clock.now()),
  ]);
}

/**
 * Revokes every live session of a user, except `exceptSessionId` (password change keeps the
 * current one), inside the caller's transaction. Returns how many were revoked, for the audit row.
 */
export async function revokeUserSessions(
  tx: Tx,
  userId: string,
  clock: Clock,
  exceptSessionId?: string,
): Promise<number> {
  const rows = await tx.query<{ id: string }>(
    `UPDATE sessions SET revoked_at = $2
      WHERE user_id = $1 AND revoked_at IS NULL AND ($3::uuid IS NULL OR id <> $3::uuid)
      RETURNING id::text AS id`,
    [userId, truncateToHour(clock.now()), exceptSessionId ?? null],
  );
  return rows.length;
}
