import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import { generateLinkToken, LINK_GONE_MESSAGE, linkTokenHash } from './link-token.js';
import { createSession, revokeSessionIn, revokeUserSessions } from './sessions.js';
import type { NewSession, SessionUser } from './sessions.js';

export const RESET_LINK_MS = 24 * 3_600_000;

export interface CreatedReset {
  id: string;
  /** The raw token: shown once in the link, never stored. */
  token: string;
  userId: string;
  expiresAt: Date;
}

/**
 * Creates a 24 h reset link for an active human user (admin action). The Anson user and unknown
 * ids answer 404 (the database trigger refuses a reset row for Anson as a second line); a
 * deactivated user answers 409. Only the SHA-256 of the token is stored, and the audit row is in
 * the same transaction.
 */
export async function createReset(
  pool: Pool,
  userId: string,
  actorId: string,
  clock: Clock,
): Promise<Result<CreatedReset>> {
  return withTx(pool, async (tx) => {
    const users = await tx.query<{ is_active: boolean }>(
      `SELECT is_active FROM users WHERE id = $1 AND kind = 'human'`,
      [userId],
    );
    const target = users[0];
    if (target === undefined) return err(commandError('not_found', 'User not found.'));
    if (!target.is_active) {
      return err(commandError('invalid_state', 'A deactivated user cannot have a reset link.'));
    }
    const now = clock.now();
    const expiresAt = new Date(now.getTime() + RESET_LINK_MS);
    const token = generateLinkToken();
    const hash = linkTokenHash(token);
    if (hash === undefined) throw new Error('createReset: generated token has the wrong shape');
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO password_resets (token_hash, user_id, created_by, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id::text AS id`,
      [hash, userId, actorId, now, expiresAt],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('createReset: insert returned no row');
    await writeAudit(tx, 'user.reset_link_created', { actorId, clock }, { userId });
    return ok({ id, token, userId, expiresAt });
  });
}

/** True when the token names a reset that is unused and unexpired for an active human user. */
export async function isResetOpen(pool: Pool, token: string, clock: Clock): Promise<boolean> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return false;
  const { rows } = await pool.query(
    `SELECT 1
       FROM password_resets r
       JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > $2
        AND u.is_active AND u.kind = 'human'`,
    [hash, clock.now()],
  );
  return rows.length > 0;
}

export interface UsedReset {
  user: SessionUser;
  session: NewSession;
  sessionsRevoked: number;
}

/**
 * Uses a reset link: one transaction that marks it used, sets the password, revokes every session
 * of the user, consumes the user's other open reset links, writes the audit row and starts a new
 * session. The claim is a single `UPDATE ... WHERE used_at IS NULL`, so parallel uses of one token
 * change the password once.
 */
export async function useReset(
  pool: Pool,
  token: string,
  passwordHash: string,
  clock: Clock,
  previousSessionId?: string,
): Promise<Result<UsedReset>> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
  return withTx(pool, async (tx) => {
    const now = clock.now();
    const claimed = await tx.query<{ user_id: string }>(
      `UPDATE password_resets SET used_at = $2
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
        RETURNING user_id::text AS user_id`,
      [hash, now],
    );
    const userId = claimed[0]?.user_id;
    if (userId === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));

    const updated = await tx.query<{
      username: string;
      email: string | null;
      display_name: string;
      role: 'admin' | 'user';
    }>(
      `UPDATE users SET password_hash = $2, updated_at = $3
        WHERE id = $1 AND kind = 'human' AND is_active
        RETURNING username, email, display_name, role`,
      [userId, passwordHash, now],
    );
    const user = updated[0];
    // Deactivated since the link was made: same answer as any other dead link.
    if (user === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));

    await tx.query(
      'UPDATE password_resets SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL',
      [userId, now],
    );
    const sessionsRevoked = await revokeUserSessions(tx, userId, clock);
    if (previousSessionId !== undefined) await revokeSessionIn(tx, previousSessionId, clock);
    await writeAudit(
      tx,
      'user.password_reset',
      { actorId: userId, clock },
      { userId, sessionsRevoked },
    );
    const session = await createSession(tx, userId, clock);
    return ok({
      user: {
        id: userId,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
        role: user.role,
      },
      session,
      sessionsRevoked,
    });
  });
}
