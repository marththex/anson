import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import { loadBoardContext, lockBoardByKey } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import type { BoardContext, BoardRoleName } from '../commands/types.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import type { Tx } from '../db/tx.js';
import { generateLinkToken, linkTokenHash } from './link-token.js';
import {
  BOARD_INVITE_USABLE,
  OPEN_INVITE_LIMIT,
  OPEN_INVITE_SELECT,
  toOpenInviteSummary,
} from './invites.js';
import type { CreatedInvite, OpenInviteRow, OpenInviteSummary } from './invites.js';
import { lockUsers } from './users.js';

const DAY_MS = 86_400_000;

export interface CreatedBoardInvite extends Omit<CreatedInvite, 'role'> {
  boardRole: BoardRoleName;
}

/**
 * The acting user's standing on the board, read under the locks of AGENTS.md: the per-board
 * lock first (so a parallel demotion or removal of the actor either finished before or waits
 * until this commits), then the actor's `users` row, then the membership through
 * `loadBoardContext` (the one place membership is read). A missing board, a non-member who is
 * not an Admin, and an inactive actor all get `not_found`, as for a command.
 */
async function lockedStanding(
  tx: Tx,
  boardKey: string,
  actorId: string,
): Promise<Result<BoardContext>> {
  const notFound = err(commandError('not_found', 'Board not found.'));
  if ((await lockBoardByKey(tx, boardKey)) === null) return notFound;
  const locked = await lockUsers(tx, [actorId], 'share');
  const actor = locked.get(actorId);
  if (actor === undefined || actor.kind !== 'human' || !actor.isActive) return notFound;
  return loadBoardContext(tx, boardKey, {
    kind: 'user',
    userId: actorId,
    isAdmin: actor.role === 'admin',
  });
}

/**
 * An Owner (or an Admin, who acts as Owner) creates an invite for the board with a board role
 * (REQ-ACC-05). The invite carries instance role `user`: board invites never make an Admin. Only
 * the token's SHA-256 is stored. The audit row holds ids and enums.
 */
export async function createBoardInvite(
  pool: Pool,
  input: { boardKey: string; actorId: string; boardRole: BoardRoleName; days: number },
  clock: Clock,
): Promise<Result<CreatedBoardInvite>> {
  return withTx(pool, async (tx) => {
    const standing = await lockedStanding(tx, input.boardKey, input.actorId);
    if (!standing.ok) return standing;
    const board = standing.value;
    if (board.archived) return err(commandError('invalid_state', 'This board is archived.'));
    if (!roleAtLeast(board.role, 'owner')) {
      return err(commandError('forbidden', 'Only an Owner can invite people to a board.'));
    }
    const now = clock.now();
    const expiresAt = new Date(now.getTime() + input.days * DAY_MS);
    const token = generateLinkToken();
    const hash = linkTokenHash(token);
    if (hash === undefined)
      throw new Error('createBoardInvite: generated token has the wrong shape');
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO invites (token_hash, created_by, instance_role, board_id, board_role,
                            created_at, expires_at)
       VALUES ($1, $2, 'user', $3, $4, $5, $6)
       RETURNING id::text AS id`,
      [hash, input.actorId, board.id, input.boardRole, now, expiresAt],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('createBoardInvite: insert returned no row');
    await writeAudit(
      tx,
      'invite.created',
      { actorId: input.actorId, clock },
      { inviteId: id, role: 'user', boardId: board.id, boardRole: input.boardRole },
    );
    return ok({ id, token, boardRole: input.boardRole, createdAt: now, expiresAt });
  });
}

/**
 * Revokes an open invite of this board. Allowed for the Owner who created it and for an Admin
 * (REQ-ACC-05#5); another Owner gets `forbidden`. An invite of another board is `not_found`
 * (the id is looked up with the board id), one that is used, revoked or expired is 409
 * `invalid_state`.
 */
export async function revokeBoardInvite(
  pool: Pool,
  input: { boardKey: string; inviteId: string; actorId: string },
  clock: Clock,
): Promise<Result<void>> {
  return withTx(pool, async (tx) => {
    const standing = await lockedStanding(tx, input.boardKey, input.actorId);
    if (!standing.ok) return standing;
    const board = standing.value;
    if (!roleAtLeast(board.role, 'owner')) {
      return err(commandError('forbidden', 'Only an Owner can revoke an invite.'));
    }
    const found = await tx.query<{ created_by: string }>(
      'SELECT created_by::text AS created_by FROM invites WHERE id = $1 AND board_id = $2 FOR NO KEY UPDATE',
      [input.inviteId, board.id],
    );
    const invite = found[0];
    if (invite === undefined) return err(commandError('not_found', 'Invite not found.'));
    if (invite.created_by !== input.actorId && !board.isAdmin) {
      return err(
        commandError('forbidden', 'Only the Owner who created it can revoke this invite.'),
      );
    }
    const now = clock.now();
    const revoked = await tx.query(
      `UPDATE invites SET revoked_at = $2
        WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
        RETURNING id`,
      [input.inviteId, now],
    );
    if (revoked.length === 0) {
      return err(commandError('invalid_state', 'That invite is no longer open.'));
    }
    await writeAudit(
      tx,
      'invite.revoked',
      { actorId: input.actorId, clock },
      { inviteId: input.inviteId, boardId: board.id },
    );
    return ok(undefined);
  });
}

/**
 * The open invites of a board, newest first: unused, unrevoked, unexpired, and still usable (the
 * creator is an active Admin or an Owner of the board, the board is not archived), so the list
 * shows exactly the links that would still work. The caller has checked that the viewer may see
 * it. The token and its hash are never selected.
 */
export async function listOpenBoardInvites(
  db: Queryable,
  boardId: string,
  now: Date,
): Promise<OpenInviteSummary[]> {
  const rows = await db.query<OpenInviteRow>(
    `${OPEN_INVITE_SELECT}
      WHERE i.board_id = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $2
        AND ${BOARD_INVITE_USABLE}
      ORDER BY i.created_at DESC, i.id
      LIMIT ${OPEN_INVITE_LIMIT}`,
    [boardId, now],
  );
  return rows.map(toOpenInviteSummary);
}
