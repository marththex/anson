import { ANSON_USER_ID } from '../../shared/anson.js';
import {
  memberAddInput,
  memberRemoveInput,
  memberSetRoleInput,
} from '../../shared/commands/boards.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { defineCommand } from './define.js';
import type { BoardRoleName, NewEvent, RunContext } from './types.js';

interface MemberRow {
  user_id: string;
  role: BoardRoleName;
  removed: boolean;
}

/** The members of one board as `load` left them locked. A removed member keeps a row. */
interface MemberState {
  members: MemberRow[];
  /** The row of `input.userId`, if the board has one (removed or not). */
  target: MemberRow | undefined;
}

const anson = (): Result<never> =>
  err(commandError('invalid_state', 'Anson’s membership cannot be changed.'));

/**
 * Locks every `board_members` row of the board in user-id order and returns them. The pipeline
 * already holds the per-board lock (design 4.2), which is what makes the last-owner count safe:
 * two commands that could each leave the board without an Owner cannot interleave. The row
 * locks come after the users locks, as the lock order of AGENTS.md says. Scoped by board id, so a
 * user who belongs to another board only is simply not a member here.
 */
async function loadMembers(tx: Tx, ctx: RunContext, userId: string): Promise<MemberState> {
  const members = await tx.query<MemberRow>(
    `SELECT user_id::text AS user_id, role, removed_at IS NOT NULL AS removed
       FROM board_members WHERE board_id = $1 ORDER BY user_id FOR NO KEY UPDATE`,
    [ctx.board.id],
  );
  return { members, target: members.find((m) => m.user_id === userId) };
}

const activeOwners = (state: MemberState): number =>
  state.members.filter((m) => !m.removed && m.role === 'owner').length;

/** What `upsertMember` did: the row did not exist, was removed and is back, or was already live. */
export type UpsertOutcome = 'added' | 'readded' | 'exists';

/**
 * Adds a person to a board, or brings a removed one back: one `INSERT ... ON CONFLICT DO UPDATE`
 * that clears `removed_at` and sets the new role and adder (the runtime role may update exactly
 * those columns). A live member is left untouched and reported as `exists`. The caller holds the
 * board lock; the existing row is read first with a row lock so the outcome is exact.
 */
export async function upsertMember(
  tx: Tx,
  p: { boardId: string; userId: string; role: BoardRoleName; addedBy: string; now: Date },
): Promise<UpsertOutcome> {
  const prior = await tx.query<{ removed: boolean }>(
    `SELECT removed_at IS NOT NULL AS removed FROM board_members
      WHERE board_id = $1 AND user_id = $2 FOR NO KEY UPDATE`,
    [p.boardId, p.userId],
  );
  if (prior[0] !== undefined && !prior[0].removed) return 'exists';
  await tx.query(
    `INSERT INTO board_members (board_id, user_id, role, added_by, created_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (board_id, user_id)
     DO UPDATE SET role = EXCLUDED.role, removed_at = NULL, added_by = EXCLUDED.added_by`,
    [p.boardId, p.userId, p.role, p.addedBy, p.now],
  );
  return prior[0] === undefined ? 'added' : 'readded';
}

/** The `board.memberAdded` event (ids and enums only). Shared by `member.add` and the invite
 * accept path, which writes it with the same pipeline helpers. */
export function memberAddedEvent(
  userId: string,
  role: BoardRoleName,
  extra: Record<string, boolean>,
): NewEvent {
  return {
    entityType: 'member',
    entityId: userId,
    type: 'board.memberAdded',
    undoable: false,
    payload: { after: { role }, ...(Object.keys(extra).length > 0 ? { extra } : {}) },
  };
}

const memberNotFound = (): Result<never> => err(commandError('not_found', 'Member not found.'));

const constraintErrors = { board_members_anson_not_owner_check: 'invalid_state' } as const;

/** Adds a user to the board (an Owner, or an Admin acting as one), or brings a removed member
 * back with a new role. Anson can never be added or Owner; an inactive or unknown user is
 * refused. */
export const memberAdd = defineCommand({
  name: 'member.add',
  input: memberAddInput,
  minRole: 'owner',
  versionOf: null,
  lockUserIds: (input) => [input.userId],
  constraintErrors,
  async load(tx, ctx, input) {
    if (input.userId === ANSON_USER_ID) return anson();
    const user = ctx.users.get(input.userId);
    if (user === undefined || user.kind !== 'human') {
      return err(commandError('not_found', 'User not found.'));
    }
    if (!user.isActive) return err(commandError('invalid_state', 'That user is not active.'));
    return ok(await loadMembers(tx, ctx, input.userId));
  },
  async run(tx, ctx, input) {
    if (ctx.actorUserId === null) throw new Error('member.add needs an acting user');
    const outcome = await upsertMember(tx, {
      boardId: ctx.board.id,
      userId: input.userId,
      role: input.role,
      addedBy: ctx.actorUserId,
      now: ctx.now,
    });
    if (outcome === 'exists') {
      return err(commandError('invalid_state', 'That user is already a member.'));
    }
    return ok({
      value: { userId: input.userId, role: input.role },
      events: [
        memberAddedEvent(input.userId, input.role, outcome === 'readded' ? { readded: true } : {}),
      ],
      audit: {
        action: 'member.added',
        details: { boardId: ctx.board.id, userId: input.userId, role: input.role },
      },
    });
  },
});

/** Changes a member's role. The board keeps at least one Owner (`last_owner`, 409); Anson cannot
 * be changed. The same role again succeeds with no event and no audit row. */
export const memberSetRole = defineCommand({
  name: 'member.setRole',
  input: memberSetRoleInput,
  minRole: 'owner',
  versionOf: null,
  lockUserIds: (input) => [input.userId],
  constraintErrors,
  async load(tx, ctx, input) {
    if (input.userId === ANSON_USER_ID) return anson();
    return ok(await loadMembers(tx, ctx, input.userId));
  },
  async run(tx, ctx, input, state) {
    const { target } = state;
    if (target === undefined || target.removed) return memberNotFound();
    const value = { userId: input.userId, role: input.role };
    if (target.role === input.role) return ok({ value, events: [] });
    if (target.role === 'owner' && activeOwners(state) <= 1) {
      return err(commandError('last_owner', 'A board needs at least one Owner.'));
    }
    await tx.query(
      'UPDATE board_members SET role = $3 WHERE board_id = $1 AND user_id = $2 AND removed_at IS NULL',
      [ctx.board.id, input.userId, input.role],
    );
    return ok({
      value,
      events: [
        {
          entityType: 'member',
          entityId: input.userId,
          type: 'board.memberRoleSet',
          undoable: false,
          payload: { before: { role: target.role }, after: { role: input.role } },
        },
      ],
      audit: {
        action: 'member.role_set',
        details: {
          boardId: ctx.board.id,
          userId: input.userId,
          from: target.role,
          to: input.role,
        },
      },
    });
  },
});

/** Removes a member by setting `removed_at` (history that names them stays). The last Owner
 * cannot be removed (`last_owner`, 409); Anson cannot be removed. */
export const memberRemove = defineCommand({
  name: 'member.remove',
  input: memberRemoveInput,
  minRole: 'owner',
  versionOf: null,
  lockUserIds: (input) => [input.userId],
  constraintErrors,
  async load(tx, ctx, input) {
    if (input.userId === ANSON_USER_ID) return anson();
    return ok(await loadMembers(tx, ctx, input.userId));
  },
  async run(tx, ctx, input, state) {
    const { target } = state;
    if (target === undefined || target.removed) return memberNotFound();
    if (target.role === 'owner' && activeOwners(state) <= 1) {
      return err(commandError('last_owner', 'A board needs at least one Owner.'));
    }
    await tx.query(
      'UPDATE board_members SET removed_at = $3 WHERE board_id = $1 AND user_id = $2 AND removed_at IS NULL',
      [ctx.board.id, input.userId, ctx.now],
    );
    return ok({
      value: { userId: input.userId },
      events: [
        {
          entityType: 'member',
          entityId: input.userId,
          type: 'board.memberRemoved',
          undoable: false,
          payload: { before: { role: target.role } },
        },
      ],
      audit: { action: 'member.removed', details: { boardId: ctx.board.id, userId: input.userId } },
      // Closes the removed person's streams of this board at once (design 4.5).
      control: [{ userId: input.userId, boardId: ctx.board.id }],
    });
  },
});
