import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import type { Tx } from '../db/tx.js';
import { generateLinkToken, LINK_GONE_MESSAGE, linkTokenHash } from './link-token.js';
import { createSession, revokeSessionIn } from './sessions.js';
import { isActiveAdmin, lockUsers } from './users.js';
import type { NewSession, PreviousSession, SessionUser } from './sessions.js';

const DAY_MS = 86_400_000;

export const INVITE_DEFAULT_DAYS = 7;
export const INVITE_MAX_DAYS = 30;

export type InstanceRole = 'admin' | 'user';

export interface CreatedInvite {
  id: string;
  /** The raw token: shown once in the link, never stored. */
  token: string;
  role: InstanceRole;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * Inserts an instance invite (board_id and board_role stay null until P2-07) and its audit row in
 * the caller's transaction. Only the SHA-256 of the token is stored.
 */
export async function createInvite(
  tx: Tx,
  input: { createdBy: string; role: InstanceRole; days: number },
  clock: Clock,
): Promise<Result<CreatedInvite>> {
  // Held until commit: a parallel deactivation or demotion of the creator (FOR UPDATE) waits for
  // this invite or runs first, in which case this refuses. No invite outlives its creator's rights.
  const locked = await lockUsers(tx, [input.createdBy], 'share');
  if (!isActiveAdmin(locked.get(input.createdBy))) {
    return err(commandError('forbidden', 'Only an admin can create an invite.'));
  }
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + input.days * DAY_MS);
  const token = generateLinkToken();
  const hash = linkTokenHash(token);
  if (hash === undefined) throw new Error('createInvite: generated token has the wrong shape');
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO invites (token_hash, created_by, instance_role, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id::text AS id`,
    [hash, input.createdBy, input.role, now, expiresAt],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('createInvite: insert returned no row');
  await writeAudit(
    tx,
    'invite.created',
    { actorId: input.createdBy, clock },
    { inviteId: id, role: input.role, boardId: null, boardRole: null },
  );
  return ok({ id, token, role: input.role, createdAt: now, expiresAt });
}

export interface OpenInvite {
  id: string;
  role: InstanceRole;
  expiresAt: Date;
}

/** The invite for a token when it is unused, unrevoked and unexpired; otherwise undefined. */
export async function findOpenInvite(
  pool: Pool,
  token: string,
  clock: Clock,
): Promise<OpenInvite | undefined> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return undefined;
  const { rows } = await pool.query<{ id: string; instance_role: InstanceRole; expires_at: Date }>(
    `SELECT id::text AS id, instance_role, expires_at
       FROM invites
      WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
    [hash, clock.now()],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : { id: row.id, role: row.instance_role, expiresAt: row.expires_at };
}

export interface NewAccount {
  username: string;
  email: string | null;
  displayName: string;
  /** An Argon2id hash made before the transaction starts. */
  passwordHash: string;
}

export interface AcceptedInvite {
  user: SessionUser;
  session: NewSession;
}

/**
 * Accepts an invite: one transaction that marks it used, creates the human user, writes the audit
 * rows and starts the session. The claim is a single `UPDATE ... WHERE used_at IS NULL`, so two
 * parallel accepts of one token cannot both succeed (the second waits for the first's row lock,
 * then matches nothing and gets `gone`). A taken username rolls the claim back, so the invite
 * stays usable.
 */
export async function acceptInvite(
  pool: Pool,
  token: string,
  account: NewAccount,
  clock: Clock,
  previous?: PreviousSession,
): Promise<Result<AcceptedInvite>> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
  return withTx(pool, async (tx) => {
    // Lock rule: the owner of the session that will be replaced is locked before any dependent row.
    await lockUsers(tx, [previous?.userId], 'share');
    const now = clock.now();
    const claimed = await tx.query<{ id: string; instance_role: InstanceRole }>(
      `UPDATE invites SET used_at = $2
        WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
        RETURNING id::text AS id, instance_role`,
      [hash, now],
    );
    const invite = claimed[0];
    if (invite === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));

    const inserted = await tx.tryQuery<{ id: string }>(
      `INSERT INTO users (kind, username, email, display_name, password_hash, role,
                          created_at, updated_at)
       VALUES ('human', $1, $2, $3, $4, $5, $6, $6)
       RETURNING id::text AS id`,
      [
        account.username,
        account.email,
        account.displayName,
        account.passwordHash,
        invite.instance_role,
        now,
      ],
    );
    if (!inserted.ok) {
      if (inserted.error.code !== 'key_taken') return err(inserted.error);
      // The violated index decides which field is reported.
      const field = inserted.error.constraint === 'users_email_lower_key' ? 'email' : 'username';
      return err(
        commandError('validation_failed', 'That username or email is not available.', {
          fields: [{ path: field, message: 'Already in use.' }],
        }),
      );
    }
    const userId = inserted.value[0]?.id;
    if (userId === undefined) throw new Error('acceptInvite: insert returned no row');
    await tx.query('UPDATE invites SET used_by = $2 WHERE id = $1', [invite.id, userId]);

    await writeAudit(
      tx,
      'user.created',
      { actorId: userId, clock },
      { userId, role: invite.instance_role, viaInvite: true },
    );
    await writeAudit(
      tx,
      'invite.accepted',
      { actorId: userId, clock },
      { inviteId: invite.id, userId },
    );
    if (previous !== undefined) await revokeSessionIn(tx, previous.id, clock);
    const session = await createSession(tx, userId, clock);
    return ok({
      user: {
        id: userId,
        username: account.username,
        email: account.email,
        displayName: account.displayName,
        role: invite.instance_role,
      },
      session,
    });
  });
}

/** Revokes an open invite (admin). 404 when it does not exist, 409 when it is no longer open. */
export async function revokeInvite(
  pool: Pool,
  inviteId: string,
  actorId: string,
  clock: Clock,
): Promise<Result<void>> {
  return withTx(pool, async (tx) => {
    // Lock rule: the acting admin first (the audit row points at them), and they must still be one.
    const locked = await lockUsers(tx, [actorId], 'share');
    if (!isActiveAdmin(locked.get(actorId))) {
      return err(commandError('forbidden', 'Only an admin can revoke an invite.'));
    }
    const now = clock.now();
    const revoked = await tx.query(
      `UPDATE invites SET revoked_at = $2
        WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
        RETURNING id`,
      [inviteId, now],
    );
    if (revoked.length === 0) {
      const exists = await tx.query('SELECT 1 FROM invites WHERE id = $1', [inviteId]);
      return err(
        exists.length === 0
          ? commandError('not_found', 'Invite not found.')
          : commandError('invalid_state', 'That invite is no longer open.'),
      );
    }
    await writeAudit(tx, 'invite.revoked', { actorId, clock }, { inviteId });
    return ok(undefined);
  });
}
