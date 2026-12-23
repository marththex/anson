import { randomUUID } from 'node:crypto';
import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import { lockBoard } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import { eventActorFields, insertEvents, notifyBoard } from '../commands/events.js';
import { memberAddedEvent, upsertMember } from '../commands/members.js';
import type { BoardRoleName } from '../commands/types.js';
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
 * Inserts an instance invite (board_id and board_role stay null; board invites are in
 * board-invites.ts) and its audit row in the caller's transaction. Only the SHA-256 of the token
 * is stored.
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

/**
 * The part of "open" that is not about the token's own state: an instance invite is always fine
 * (its creator's deactivation or demotion already revokes it); a board invite needs a live board
 * and a creator who is still an active Admin or an Owner member of that board. So an Owner who
 * was demoted or removed, or a board that was archived, makes the link dead (410) without a
 * separate cleanup job. `i` is the invites alias. The caller holds the board lock and a share
 * lock on the creator when it claims, so the answer cannot change before commit.
 */
export const BOARD_INVITE_USABLE = `(i.board_id IS NULL OR EXISTS (
  SELECT 1 FROM boards b JOIN users c ON c.id = i.created_by
   WHERE b.id = i.board_id AND b.archived_at IS NULL AND c.is_active AND c.kind = 'human'
     AND (c.role = 'admin' OR EXISTS (
       SELECT 1 FROM board_members m
        WHERE m.board_id = b.id AND m.user_id = c.id AND m.role = 'owner'
          AND m.removed_at IS NULL))))`;

/** One row of an open-invite list. Never the token or its hash: neither is selected. */
export interface OpenInviteSummary {
  id: string;
  role: InstanceRole;
  boardRole: BoardRoleName | null;
  createdBy: { id: string; displayName: string };
  createdAt: Date;
  expiresAt: Date;
}

export interface OpenInviteRow {
  id: string;
  instance_role: InstanceRole;
  board_role: BoardRoleName | null;
  created_by: string;
  created_by_name: string;
  created_at: Date;
  expires_at: Date;
}

/** The most invites one list returns (newest first); `nextCursor` stays null. */
export const OPEN_INVITE_LIMIT = 200;

/** Columns and joins shared by the two list queries (`i` is the invites alias). */
export const OPEN_INVITE_SELECT = `SELECT i.id::text AS id, i.instance_role, i.board_role,
       i.created_by::text AS created_by, u.display_name AS created_by_name,
       i.created_at, i.expires_at
  FROM invites i JOIN users u ON u.id = i.created_by`;

export function toOpenInviteSummary(row: OpenInviteRow): OpenInviteSummary {
  return {
    id: row.id,
    role: row.instance_role,
    boardRole: row.board_role,
    createdBy: { id: row.created_by, displayName: row.created_by_name },
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * The open instance invites (unused, unrevoked, unexpired, no board), newest first. A plain read:
 * a list is a snapshot, and revoke re-checks under its own lock.
 */
export async function listOpenInstanceInvites(
  db: Queryable,
  now: Date,
): Promise<OpenInviteSummary[]> {
  const rows = await db.query<OpenInviteRow>(
    `${OPEN_INVITE_SELECT}
      WHERE i.board_id IS NULL AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $1
      ORDER BY i.created_at DESC, i.id
      LIMIT ${OPEN_INVITE_LIMIT}`,
    [now],
  );
  return rows.map(toOpenInviteSummary);
}

export interface OpenInvite {
  id: string;
  role: InstanceRole;
  expiresAt: Date;
  /** The board and role a board invite grants; null for an instance invite. */
  board: { key: string; name: string; role: BoardRoleName } | null;
}

/** The invite for a token when it is unused, unrevoked and unexpired; otherwise undefined. */
export async function findOpenInvite(
  pool: Pool,
  token: string,
  clock: Clock,
): Promise<OpenInvite | undefined> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return undefined;
  const { rows } = await pool.query<{
    id: string;
    instance_role: InstanceRole;
    expires_at: Date;
    board_key: string | null;
    board_name: string | null;
    board_role: BoardRoleName | null;
  }>(
    `SELECT i.id::text AS id, i.instance_role, i.expires_at, i.board_role,
            bd.key AS board_key, bd.name AS board_name
       FROM invites i LEFT JOIN boards bd ON bd.id = i.board_id
      WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $2
        AND ${BOARD_INVITE_USABLE}`,
    [hash, clock.now()],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const board =
    row.board_key !== null && row.board_name !== null && row.board_role !== null
      ? { key: row.board_key, name: row.board_name, role: row.board_role }
      : null;
  return { id: row.id, role: row.instance_role, expiresAt: row.expires_at, board };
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

interface InviteScope {
  boardId: string | null;
  createdBy: string;
  locked: Awaited<ReturnType<typeof lockUsers>>;
}

/**
 * The locks of an accept, in the order of AGENTS.md: the per-board lock first (a board invite
 * adds a `board_members` row, which is a board write), then the `users` rows in one ascending
 * statement (the caller's own row, and for a board invite the creator's, so the creator's rights
 * stay fixed until commit), then everything dependent. The board id comes from a plain read of
 * the invite taken before any lock: `board_id` and `created_by` never change after creation, so
 * the read is safe, and the claim that follows is the authoritative check.
 */
async function lockInviteScope(
  tx: Tx,
  hash: Buffer,
  userIds: readonly (string | undefined)[],
): Promise<Result<InviteScope>> {
  const found = await tx.query<{ board_id: string | null; created_by: string }>(
    'SELECT board_id::text AS board_id, created_by::text AS created_by FROM invites WHERE token_hash = $1',
    [hash],
  );
  const invite = found[0];
  if (invite === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
  if (invite.board_id !== null) await lockBoard(tx, invite.board_id);
  const locked = await lockUsers(
    tx,
    [...userIds, invite.board_id === null ? undefined : invite.created_by],
    'share',
  );
  return ok({ boardId: invite.board_id, createdBy: invite.created_by, locked });
}

interface ClaimedInvite {
  id: string;
  instance_role: InstanceRole;
  board_id: string | null;
  board_role: BoardRoleName | null;
  created_by: string;
}

/** Claims the invite with a single `UPDATE ... WHERE used_at IS NULL`, so two parallel uses of
 * one token cannot both win (the second waits for the first's row lock, then matches nothing). */
async function claimInvite(tx: Tx, hash: Buffer, now: Date): Promise<ClaimedInvite | undefined> {
  const claimed = await tx.query<ClaimedInvite>(
    `UPDATE invites AS i SET used_at = $2
      WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $2
        AND ${BOARD_INVITE_USABLE}
      RETURNING i.id::text AS id, i.instance_role, i.board_id::text AS board_id, i.board_role,
                i.created_by::text AS created_by`,
    [hash, now],
  );
  return claimed[0];
}

/**
 * Adds the invitee to the invite's board inside the accept transaction, with the same row
 * logic, event and audit row as `member.add` (the pipeline's own permission check cannot run
 * here: the invitee is not yet a member, and the invite is the authority). The board lock is
 * already held, so the event ids of the board stay commit-ordered. The event's actor is the
 * invitee; `added_by` is the invite's creator.
 */
async function joinBoard(
  tx: Tx,
  p: {
    boardId: string;
    role: BoardRoleName;
    userId: string;
    inviteCreator: string;
    clock: Clock;
  },
): Promise<Result<void>> {
  const now = p.clock.now();
  const outcome = await upsertMember(tx, {
    boardId: p.boardId,
    userId: p.userId,
    role: p.role,
    addedBy: p.inviteCreator,
    now,
  });
  if (outcome === 'exists') {
    return err(commandError('invalid_state', 'You are already a member of this board.'));
  }
  const inserted = await insertEvents(tx, {
    boardId: p.boardId,
    commandId: randomUUID(),
    now,
    actor: eventActorFields({ type: 'user', userId: p.userId, instanceRole: 'user' }),
    events: [
      memberAddedEvent(p.userId, p.role, {
        viaInvite: true,
        ...(outcome === 'readded' ? { readded: true } : {}),
      }),
    ],
  });
  await notifyBoard(tx, inserted, [], p.boardId);
  await writeAudit(
    tx,
    'member.added',
    { actorId: p.userId, clock: p.clock },
    { boardId: p.boardId, userId: p.userId, role: p.role },
  );
  return ok(undefined);
}

/**
 * Accepts an invite: one transaction that marks it used, creates the human user, adds the board
 * membership when the invite names a board, writes the audit rows and starts the session. The
 * claim is a single `UPDATE ... WHERE used_at IS NULL`, so two parallel accepts of one token
 * cannot both succeed. A taken username rolls the claim back, so the invite stays usable. For a
 * board invite the per-board lock comes first (see `lockInviteScope`).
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
    // Lock rule: the board (board invites), then the session owner and the creator, then rows.
    const scope = await lockInviteScope(tx, hash, [previous?.userId]);
    if (!scope.ok) return scope;
    const now = clock.now();
    const invite = await claimInvite(tx, hash, now);
    if (invite === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
    if (invite.board_id !== scope.value.boardId) {
      throw new Error('acceptInvite: the invite changed its board');
    }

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
    if (invite.board_id !== null && invite.board_role !== null) {
      const joined = await joinBoard(tx, {
        boardId: invite.board_id,
        role: invite.board_role,
        userId,
        inviteCreator: invite.created_by,
        clock,
      });
      if (!joined.ok) return joined;
    }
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

export interface JoinedBoard {
  key: string;
  name: string;
  role: BoardRoleName;
}

/**
 * A signed-in user uses a board invite with the account they already have: no user is created
 * and the session stays. The invite is claimed and the membership added (or brought back when
 * the user was removed earlier) in one transaction; an instance invite (it would create an
 * account) or a user who is already a live member gets 409 `invalid_state` and the invite stays
 * open. Same lock order as `acceptInvite`.
 */
export async function joinBoardWithInvite(
  pool: Pool,
  token: string,
  userId: string,
  clock: Clock,
): Promise<Result<JoinedBoard>> {
  const hash = linkTokenHash(token);
  if (hash === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
  return withTx(pool, async (tx) => {
    const scope = await lockInviteScope(tx, hash, [userId]);
    if (!scope.ok) return scope;
    const me = scope.value.locked.get(userId);
    if (me === undefined || me.kind !== 'human' || !me.isActive) {
      return err(commandError('unauthenticated', 'Sign in to continue.'));
    }
    const now = clock.now();
    if (scope.value.boardId === null) {
      // A dead instance invite is the one 410 like on every token route; only a live one says why
      // this route cannot use it.
      const open = await tx.query(
        `SELECT 1 FROM invites
          WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
        [hash, now],
      );
      return err(
        open.length === 0
          ? commandError('gone', LINK_GONE_MESSAGE)
          : commandError('invalid_state', 'This invite creates a new account.'),
      );
    }
    const invite = await claimInvite(tx, hash, now);
    if (invite === undefined) return err(commandError('gone', LINK_GONE_MESSAGE));
    if (invite.board_id === null || invite.board_role === null) {
      throw new Error('joinBoardWithInvite: the invite lost its board');
    }
    await tx.query('UPDATE invites SET used_by = $2 WHERE id = $1', [invite.id, userId]);
    await writeAudit(
      tx,
      'invite.accepted',
      { actorId: userId, clock },
      { inviteId: invite.id, userId },
    );
    const joined = await joinBoard(tx, {
      boardId: invite.board_id,
      role: invite.board_role,
      userId,
      inviteCreator: invite.created_by,
      clock,
    });
    if (!joined.ok) return joined;
    const board = await tx.query<{ key: string; name: string }>(
      'SELECT key, name FROM boards WHERE id = $1',
      [invite.board_id],
    );
    const row = board[0];
    if (row === undefined) throw new Error('joinBoardWithInvite: board row missing');
    return ok({ key: row.key, name: row.name, role: invite.board_role });
  });
}

/** Revokes an open invite (admin). 404 when it does not exist, 409 when it is no longer open.
 * Works for board invites too: an Admin acts as Owner on every board. */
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
    const revoked = await tx.query<{ board_id: string | null }>(
      `UPDATE invites SET revoked_at = $2
        WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
        RETURNING board_id::text AS board_id`,
      [inviteId, now],
    );
    const row = revoked[0];
    if (row === undefined) {
      const exists = await tx.query('SELECT 1 FROM invites WHERE id = $1', [inviteId]);
      return err(
        exists.length === 0
          ? commandError('not_found', 'Invite not found.')
          : commandError('invalid_state', 'That invite is no longer open.'),
      );
    }
    await writeAudit(
      tx,
      'invite.revoked',
      { actorId, clock },
      row.board_id === null ? { inviteId } : { inviteId, boardId: row.board_id },
    );
    return ok(undefined);
  });
}
