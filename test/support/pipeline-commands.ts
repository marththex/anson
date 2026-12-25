// Test-only command definitions for the pipeline tests. They are registered through
// `createRegistry`, never in the production registry (`src/server/commands/definitions.ts`).
import { z } from 'zod';
import { applyCommand } from '../../src/server/commands/apply';
import { lockBoard } from '../../src/server/commands/context';
import { defineCommand, defineNewBoardCommand } from '../../src/server/commands/define';
import {
  proposalAccept,
  proposalCreate,
  proposalExpire,
  proposalReject,
} from '../../src/server/commands/proposals';
import { createRegistry } from '../../src/server/commands/registry';
import type { CommandRegistry } from '../../src/server/commands/registry';
import type { NewEvent } from '../../src/server/commands/types';
import { commandError } from '../../src/shared/errors';
import { err, ok } from '../../src/shared/result';

interface BoardRow {
  name: string;
  version: number;
}

const renameInput = z.strictObject({ name: z.string().min(1).max(100), expectedVersion: z.int() });

/** Renames the board: bumps `boards.version` by one and writes one event. */
export const rename = defineCommand({
  name: 'test.rename',
  input: renameInput,
  minRole: 'member',
  ansonAllowed: true,
  // `pin_chart` is `auto` in both modes, so these commands apply for Anson on any board.
  actionTypes: () => ['pin_chart'],
  async load(tx, ctx) {
    const rows = await tx.query<BoardRow>(
      'SELECT name, version FROM boards WHERE id = $1 FOR UPDATE',
      [ctx.board.id],
    );
    return ok(rows[0] as BoardRow);
  },
  versionOf: (input, state) => ({
    expected: input.expectedVersion,
    actual: state.version,
    current: { name: state.name, version: state.version },
  }),
  async run(tx, ctx, input, state) {
    await tx.query('UPDATE boards SET name = $1, version = version + 1 WHERE id = $2', [
      input.name,
      ctx.board.id,
    ]);
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      entityVersion: state.version + 1,
      type: 'test.renamed',
      undoable: true,
      payload: { before: { name: state.name }, after: { name: input.name } },
    };
    return ok({ value: { version: state.version + 1 }, events: [event] });
  },
});

/** Takes the next item number from `board_state`: never touches `boards.version`. */
export const bumpCounter = defineCommand({
  name: 'test.bumpCounter',
  input: z.strictObject({}),
  minRole: 'member',
  versionOf: null,
  async run(tx, ctx) {
    const rows = await tx.query<{ n: number }>(
      `UPDATE board_state SET next_item_number = next_item_number + 1, updated_at = $2
        WHERE board_id = $1 RETURNING next_item_number - 1 AS n`,
      [ctx.board.id, ctx.now],
    );
    const n = rows[0]?.n;
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      type: 'test.counterBumped',
      undoable: false,
      payload: { extra: { number: n } },
    };
    return ok({ value: { number: n }, events: [event] });
  },
});

export const read = defineCommand({
  name: 'test.read',
  input: z.strictObject({}),
  minRole: 'viewer',
  versionOf: null,
  run: () => Promise.resolve(ok({ value: 'read', events: [] })),
});

export const ownerOnly = defineCommand({
  name: 'test.ownerOnly',
  input: z.strictObject({}),
  minRole: 'owner',
  versionOf: null,
  run: () => Promise.resolve(ok({ value: 'owner', events: [] })),
});

export const ansonDenied = defineCommand({
  name: 'test.ansonDenied',
  input: z.strictObject({}),
  minRole: 'member',
  versionOf: null,
  run: () => Promise.resolve(ok({ value: 'done', events: [] })),
});

/** Like `board.restore`: Admin only, and allowed on an archived board. */
export const restore = defineCommand({
  name: 'test.restore',
  input: z.strictObject({}),
  minRole: 'owner',
  versionOf: null,
  requiresAdmin: true,
  allowsArchivedBoard: true,
  async run(tx, ctx) {
    await tx.query('UPDATE boards SET archived_at = NULL, version = version + 1 WHERE id = $1', [
      ctx.board.id,
    ]);
    return ok({
      value: 'restored',
      events: [
        { entityType: 'board', entityId: ctx.board.id, type: 'test.restored', undoable: false },
      ],
    });
  },
});

/** The system actor's command. */
export const systemOnly = defineCommand({
  name: 'test.systemOnly',
  input: z.strictObject({}),
  minRole: 'owner',
  versionOf: null,
  systemMode: 'only',
  run: (_tx, ctx) =>
    Promise.resolve(
      ok({
        value: 'system',
        events: [
          { entityType: 'board', entityId: ctx.board.id, type: 'test.system', undoable: false },
        ],
      }),
    ),
});

/** Writes a no-event notification, like `retro.addItem`. */
export const quiet = defineCommand({
  name: 'test.quiet',
  input: z.strictObject({ retroId: z.uuid() }),
  minRole: 'viewer',
  versionOf: null,
  run: (_tx, _ctx, input) =>
    Promise.resolve(ok({ value: null, events: [], notifications: [{ retroId: input.retroId }] })),
});

/** A command whose audit row the pipeline writes with the event. */
export const withAudit = defineCommand({
  name: 'test.withAudit',
  input: z.strictObject({}),
  minRole: 'owner',
  versionOf: null,
  run: (_tx, ctx) =>
    Promise.resolve(
      ok({
        value: null,
        events: [
          { entityType: 'board', entityId: ctx.board.id, type: 'test.audited', undoable: false },
        ],
        audit: { action: 'board.updated', details: { boardId: ctx.board.id, fieldCount: 1 } },
      }),
    ),
});

/** Two events for one item: they share a command id and a timestamp. The item must exist. */
export const touchItem = defineCommand({
  name: 'test.touchItem',
  input: z.strictObject({ itemId: z.uuid() }),
  minRole: 'member',
  versionOf: null,
  ansonAllowed: true,
  // `pin_chart` is `auto` in both modes, so these commands apply for Anson on any board.
  actionTypes: () => ['pin_chart'],
  run: (_tx, _ctx, input) =>
    Promise.resolve(
      ok({
        value: null,
        events: [
          {
            entityType: 'item',
            entityId: input.itemId,
            itemId: input.itemId,
            type: 'test.touched',
            undoable: true,
          },
          {
            entityType: 'item',
            entityId: input.itemId,
            itemId: input.itemId,
            type: 'test.touchedAgain',
            undoable: true,
          },
        ],
      }),
    ),
});

/** Creates a board like `board.create`: insert, lock at once, then the rest. */
export const createBoard = defineNewBoardCommand({
  name: 'test.createBoard',
  input: z.strictObject({ key: z.string().regex(/^[A-Z][A-Z0-9]{1,5}$/) }),
  async run(tx, ctx, input) {
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO boards (key, name, timezone, working_days, sprint_length_days, sprint_start_dow,
         autonomy_mode, created_by)
       VALUES ($1, 'New', 'UTC', '{1,2,3,4,5}', 14, 1, 'supervised', $2) RETURNING id`,
      [input.key, ctx.actorUserId],
    );
    const id = rows[0]?.id as string;
    await lockBoard(tx, id);
    await tx.query('INSERT INTO board_state (board_id) VALUES ($1)', [id]);
    await tx.query(
      `INSERT INTO board_members (board_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)`,
      [id, ctx.actorUserId],
    );
    return ok({
      value: { boardId: id },
      events: [
        {
          boardId: id,
          entityType: 'board',
          entityId: id,
          type: 'test.boardCreated',
          undoable: false,
        },
      ],
      audit: { action: 'board.created', details: { boardId: id, columnCount: 0 } },
    });
  },
});

/** Fails once with a serialization failure (40001) after writing, then succeeds: `withTx` must
 * re-run the whole command. `flaky.calls` records the command id of every attempt. */
export const flakyState = { calls: [] as string[], failuresLeft: 1 };
export const flaky = defineCommand({
  name: 'test.flaky',
  input: z.strictObject({}),
  minRole: 'member',
  versionOf: null,
  async run(tx, ctx) {
    flakyState.calls.push(ctx.commandId);
    await tx.query(
      'UPDATE board_state SET next_item_number = next_item_number + 1 WHERE board_id = $1',
      [ctx.board.id],
    );
    if (flakyState.failuresLeft > 0) {
      flakyState.failuresLeft -= 1;
      throw Object.assign(new Error('could not serialize access'), { code: '40001' });
    }
    return ok({
      value: null,
      events: [
        { entityType: 'board', entityId: ctx.board.id, type: 'test.flaky', undoable: false },
      ],
    });
  },
});

export const FAULT_MODES = [
  'bad_event',
  'throw',
  'unique',
  'foreign_key',
  'check',
  'bad_audit',
  'domain_error',
  'event_for_missing_item',
  'unlisted_unique',
  'active_sprints',
  'retro_free_text',
] as const;
export type FaultMode = (typeof FAULT_MODES)[number];

/** Changes the board name, then fails in the way `mode` says. The name change must roll back. */
export const fault = defineCommand({
  name: 'test.fault',
  input: z.strictObject({ mode: z.enum(FAULT_MODES) }),
  minRole: 'member',
  versionOf: null,
  // Declared on purpose: the unique violation of `unique` is a default, these two are this command's.
  constraintErrors: {
    board_members_user_id_fkey: 'invalid_parent',
    boards_stale_days_check: 'validation_failed',
  },
  async run(tx, ctx, input) {
    await tx.query('UPDATE boards SET name = $1, version = version + 1 WHERE id = $2', [
      'changed by fault',
      ctx.board.id,
    ]);
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      type: 'test.fault',
      undoable: false,
    };
    switch (input.mode) {
      case 'bad_event':
        // An empty type violates events_type_check: the event insert throws.
        return ok({ value: null, events: [{ ...event, type: '' }] });
      case 'throw':
        throw new Error('secret detail: password=hunter2');
      case 'unique':
        await tx.query(
          `INSERT INTO boards (key, name, timezone, working_days, sprint_length_days,
             sprint_start_dow, autonomy_mode, created_by)
           SELECT key, 'dup', timezone, working_days, sprint_length_days, sprint_start_dow,
                  autonomy_mode, created_by FROM boards WHERE id = $1`,
          [ctx.board.id],
        );
        return ok({ value: null, events: [event] });
      case 'foreign_key':
        await tx.query(
          `INSERT INTO board_members (board_id, user_id, role, added_by)
           VALUES ($1, gen_random_uuid(), 'member', $2)`,
          [ctx.board.id, ctx.actorUserId],
        );
        return ok({ value: null, events: [event] });
      case 'check':
        await tx.query('UPDATE boards SET stale_days = 0 WHERE id = $1', [ctx.board.id]);
        return ok({ value: null, events: [event] });
      case 'bad_audit':
        return ok({
          value: null,
          events: [event],
          audit: { action: 'board.updated', details: { boardId: ctx.board.id, fieldCount: -1 } },
        });
      case 'domain_error':
        return err(commandError('invalid_state', 'domain says no'));
      case 'unlisted_unique':
        // A duplicate member row: a unique violation nobody declared, so a bug (`internal`).
        await tx.query(
          `INSERT INTO board_members (board_id, user_id, role, added_by)
           SELECT board_id, user_id, role, added_by FROM board_members WHERE board_id = $1 LIMIT 1`,
          [ctx.board.id],
        );
        return ok({ value: null, events: [event] });
      case 'active_sprints':
        // The one-active-sprint index: a state rule only a command may name, so `internal` here.
        for (const n of [1, 2]) {
          await tx.query(
            `INSERT INTO sprints (board_id, number, name, state, start_date, end_date, started_at)
             VALUES ($1, $2, 'S', 'active', '2026-01-01', '2026-01-14', now())`,
            [ctx.board.id, n],
          );
        }
        return ok({ value: null, events: [event] });
      case 'retro_free_text':
        return ok({
          value: null,
          events: [
            {
              ...event,
              entityType: 'retro',
              payload: { extra: { text: 'Bob was late to standup' } },
            },
          ],
        });
      case 'event_for_missing_item':
        return ok({
          value: null,
          events: [{ ...event, itemId: '11111111-1111-4111-8111-111111111111' }],
        });
    }
  },
});

/** An item event that names the item only through `entityId`: the pipeline fills `item_id`. */
export const touchImplicit = defineCommand({
  name: 'test.touchImplicit',
  input: z.strictObject({ itemId: z.uuid() }),
  minRole: 'member',
  ansonAllowed: true,
  // `pin_chart` is `auto` in both modes, so these commands apply for Anson on any board.
  actionTypes: () => ['pin_chart'],
  versionOf: null,
  run: (_tx, _ctx, input) =>
    Promise.resolve(
      ok({
        value: null,
        events: [
          { entityType: 'item', entityId: input.itemId, type: 'test.implicit', undoable: true },
        ],
      }),
    ),
});

/** Touches other users: the pipeline locks them with the actor in one ascending statement. */
export const lockedUsers = { runs: 0 };
export const lockUsersCommand = defineCommand({
  name: 'test.lockUsers',
  input: z.strictObject({ userIds: z.array(z.uuid()).max(5) }),
  minRole: 'viewer',
  versionOf: null,
  lockUserIds: (input) => input.userIds,
  run(_tx, ctx, input) {
    lockedUsers.runs += 1;
    const active = input.userIds.map((id) => ctx.users.get(id)?.isActive ?? false);
    return Promise.resolve(ok({ value: active, events: [] }));
  },
});

/** A command the system may run once a person approved it. */
export const proposable = defineCommand({
  name: 'test.proposable',
  input: z.strictObject({}),
  minRole: 'owner',
  proposable: true,
  versionOf: null,
  actionTypes: () => ['update_style_guide'],
  run: (_tx, ctx) =>
    Promise.resolve(
      ok({
        value: null,
        events: [
          { entityType: 'board', entityId: ctx.board.id, type: 'test.proposed', undoable: false },
        ],
      }),
    ),
});

/** Anson may run it, and only an Owner may approve it (the stored command's minRole). */
export const ansonOwnerOnly = defineCommand({
  name: 'test.ansonOwnerOnly',
  input: z.strictObject({}),
  minRole: 'owner',
  ansonAllowed: true,
  actionTypes: () => ['pin_chart'],
  versionOf: null,
  run: (_tx, ctx) =>
    Promise.resolve(
      ok({
        value: null,
        events: [
          { entityType: 'board', entityId: ctx.board.id, type: 'test.owned', undoable: false },
        ],
      }),
    ),
});

export const CHILD_MODES = ['ok', 'domain_error', 'throw', 'forbidden'] as const;
/** Runs other commands inside its own transaction with `applyCommand` and merges their events.
 * `child` picks a third step: a succeeding one, or one that fails in a way the parent must roll
 * back with everything else. */
export const composite = defineCommand({
  name: 'test.composite',
  input: z.strictObject({
    name: z.string().min(1),
    expectedVersion: z.int(),
    child: z.enum(CHILD_MODES),
  }),
  minRole: 'viewer',
  ansonAllowed: true,
  // `pin_chart` is `auto` in both modes, so these commands apply for Anson on any board.
  actionTypes: () => ['pin_chart'],
  versionOf: null,
  async run(tx, ctx, input) {
    const renamed = await applyCommand(
      tx,
      rename,
      { name: input.name, expectedVersion: input.expectedVersion },
      ctx,
    );
    if (!renamed.ok) return renamed;
    const bumped = await applyCommand(tx, bumpCounter, {}, ctx);
    if (!bumped.ok) return bumped;
    const third =
      input.child === 'ok'
        ? ok({ value: null, events: [] })
        : input.child === 'forbidden'
          ? await applyCommand(tx, ownerOnly, {}, ctx)
          : await applyCommand(tx, fault, { mode: input.child }, ctx);
    if (!third.ok) return third;
    return ok({
      value: { version: (renamed.value.value as { version: number }).version },
      events: [...renamed.value.events, ...bumped.value.events, ...third.value.events],
    });
  },
});

export const DB_ERROR_MODES = ['unique', 'foreign_key', 'check'] as const;
export type DbErrorMode = (typeof DB_ERROR_MODES)[number];

/** Returns the error Result of `tx.tryQuery` (which carries the constraint name, in `constraint`
 * and in the message) without mapping it: the pipeline must scrub it (P2-05 review A-L8). */
export const dbError = defineCommand({
  name: 'test.dbError',
  input: z.strictObject({ mode: z.enum(DB_ERROR_MODES) }),
  minRole: 'member',
  versionOf: null,
  async run(tx, ctx, input) {
    const attempt = {
      unique: () =>
        tx.tryQuery(
          `INSERT INTO boards (key, name, timezone, working_days, sprint_length_days,
             sprint_start_dow, autonomy_mode, created_by)
           SELECT key, 'dup', timezone, working_days, sprint_length_days, sprint_start_dow,
                  autonomy_mode, created_by FROM boards WHERE id = $1`,
          [ctx.board.id],
        ),
      foreign_key: () =>
        tx.tryQuery(
          `INSERT INTO board_members (board_id, user_id, role, added_by)
           VALUES ($1, gen_random_uuid(), 'member', $2)`,
          [ctx.board.id, ctx.actorUserId],
        ),
      check: () => tx.tryQuery('UPDATE boards SET stale_days = 0 WHERE id = $1', [ctx.board.id]),
    }[input.mode];
    const res = await attempt();
    if (!res.ok) return res;
    return ok({ value: null, events: [] });
  },
});

export const TEST_COMMANDS = [
  rename,
  bumpCounter,
  read,
  ownerOnly,
  ansonDenied,
  restore,
  systemOnly,
  quiet,
  withAudit,
  fault,
  touchItem,
  createBoard,
  flaky,
  touchImplicit,
  lockUsersCommand,
  proposable,
  ansonOwnerOnly,
  composite,
  dbError,
];

/** The proposal commands, for a registry that runs the approved path. */
export const PROPOSAL_COMMANDS = [proposalCreate, proposalAccept, proposalReject, proposalExpire];

export function testRegistry(): CommandRegistry {
  return createRegistry([...TEST_COMMANDS, ...PROPOSAL_COMMANDS]);
}
