import { ANSON_USER_ID } from '../../shared/anson.js';
import { autonomyPreset } from '../../shared/autonomy.js';
import {
  boardArchiveInput,
  boardCreateInput,
  boardRestoreInput,
  boardUpdateInput,
} from '../../shared/commands/boards.js';
import { commandError } from '../../shared/errors.js';
import { rankBetweenMany } from '../../shared/rank.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { writeAutonomyPreset } from './autonomy-commands.js';
import { lockBoard } from './context.js';
import { defineCommand, defineNewBoardCommand } from './define.js';
import type { NewEvent, RunContext } from './types.js';

/** The board fields `board.update` can change, as the locked row holds them. */
interface BoardSettings {
  name: string;
  timezone: string;
  workingDays: number[];
  sprintLengthDays: number;
  sprintStartDow: number;
  staleDays: number;
  version: number;
}

interface BoardSettingsRow {
  name: string;
  timezone: string;
  working_days: number[];
  sprint_length_days: number;
  sprint_start_dow: number;
  stale_days: number;
  version: number;
}

/** The board row. The pipeline holds the per-board lock (`FOR NO KEY UPDATE`), so a plain SELECT
 * is stable until commit; `FOR UPDATE` would also block foreign key checks of other writers. */
async function loadSettings(tx: Tx, ctx: RunContext): Promise<BoardSettings> {
  const rows = await tx.query<BoardSettingsRow>(
    `SELECT name, timezone, working_days, sprint_length_days, sprint_start_dow, stale_days, version
       FROM boards WHERE id = $1`,
    [ctx.board.id],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('board row missing under its own lock');
  return {
    name: row.name,
    timezone: row.timezone,
    workingDays: [...row.working_days].sort((a, b) => a - b),
    sprintLengthDays: row.sprint_length_days,
    sprintStartDow: row.sprint_start_dow,
    staleDays: row.stale_days,
    version: row.version,
  };
}

const settingsView = (s: BoardSettings): Record<string, unknown> => ({
  name: s.name,
  timezone: s.timezone,
  workingDays: s.workingDays,
  sprintLengthDays: s.sprintLengthDays,
  sprintStartDow: s.sprintStartDow,
  staleDays: s.staleDays,
  version: s.version,
});

/**
 * The database has the last word on a time zone (P2-06 review B-M1): the name must be in
 * `pg_timezone_names` and must not be an abbreviation (`pg_timezone_abbrevs`: CET, EET, MET, WET,
 * EST, ... are read by `AT TIME ZONE` as a fixed offset), except `UTC` and `GMT`, which are
 * fixed in both. The shared validator is only the first filter. Reads only; call it before any write.
 */
export async function checkTimezoneInDb(tx: Tx, timezone: string): Promise<Result<void>> {
  const rows = await tx.query<{ known: boolean; abbrev: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1) AS known,
            EXISTS (SELECT 1 FROM pg_timezone_abbrevs WHERE abbrev = $1) AS abbrev`,
    [timezone],
  );
  const { known, abbrev } = rows[0] ?? { known: false, abbrev: false };
  if (known && (!abbrev || timezone === 'UTC' || timezone === 'GMT')) return ok(undefined);
  return err(
    commandError('validation_failed', 'That time zone is not supported.', {
      fields: [{ path: 'timezone', message: 'must be an IANA time zone known to the database' }],
    }),
  );
}

const sameDays = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((d, i) => d === b[i]);

/**
 * Creates a board and everything it needs in one transaction (REQ-BRD-01): the board, its
 * `board_state`, the creator as Owner, Anson as Member, and the columns in the order given. The
 * pipeline has locked the acting user; the new board is locked right after its insert, before any
 * other write (AGENTS.md lock order). A taken key is `key_taken` (409), through the default
 * `boards_key_unique` mapping.
 *
 * The per-action autonomy rows are written from the chosen mode's preset (design 8.1). Not created
 * here, because the table arrives with a later phase: the default job schedules (design 4.3).
 */
export const boardCreate = defineNewBoardCommand({
  name: 'board.create',
  input: boardCreateInput,
  async run(tx, ctx, input) {
    const zone = await checkTimezoneInDb(tx, input.timezone);
    if (!zone.ok) return zone;
    const workingDays = [...input.workingDays].sort((a, b) => a - b);
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO boards (key, name, timezone, working_days, sprint_length_days, sprint_start_dow,
         autonomy_mode, created_by, created_at)
       VALUES ($1, $2, $3, $4::smallint[], $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        input.key,
        input.name,
        input.timezone,
        workingDays,
        input.sprintLengthDays,
        input.sprintStartDow,
        input.autonomyMode,
        ctx.actorUserId,
        ctx.now,
      ],
    );
    const boardId = inserted[0]?.id;
    if (boardId === undefined) throw new Error('board insert returned no row');
    await lockBoard(tx, boardId);

    await tx.query(
      'INSERT INTO board_state (board_id, created_at, updated_at) VALUES ($1, $2, $2)',
      [boardId, ctx.now],
    );
    await tx.query(
      `INSERT INTO board_members (board_id, user_id, role, added_by, created_at)
       VALUES ($1, $2, 'owner', $2, $3), ($1, $4, 'member', $2, $3)`,
      [boardId, ctx.actorUserId, ctx.now, ANSON_USER_ID],
    );

    // The matrix of the chosen mode (design 8.1). Warm-up has just started (`drafting_warmup`
    // defaults to true), so Autopilot's `draft_story` row starts at `ask`.
    await writeAutonomyPreset(
      tx,
      boardId,
      autonomyPreset(input.autonomyMode, { warmupDone: false }),
      ctx.now,
    );

    const ranks = rankBetweenMany(null, null, input.columns.length);
    const columnIds: string[] = [];
    for (const [i, column] of input.columns.entries()) {
      const rows = await tx.query<{ id: string }>(
        `INSERT INTO columns (board_id, name, status_group, rank, wip_limit, created_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [boardId, column.name, column.statusGroup, ranks[i], column.wipLimit ?? null, ctx.now],
      );
      const id = rows[0]?.id;
      if (id === undefined) throw new Error('column insert returned no row');
      columnIds.push(id);
    }

    const event: NewEvent = {
      boardId,
      entityType: 'board',
      entityId: boardId,
      entityVersion: 1,
      type: 'board.created',
      undoable: false,
      payload: {
        after: {
          key: input.key,
          name: input.name,
          timezone: input.timezone,
          workingDays,
          sprintLengthDays: input.sprintLengthDays,
          sprintStartDow: input.sprintStartDow,
          autonomyMode: input.autonomyMode,
        },
        extra: { columnIds },
      },
    };
    return ok({
      value: { boardId, key: input.key, version: 1, columnIds },
      events: [event],
      audit: { action: 'board.created', details: { boardId, columnCount: columnIds.length } },
    });
  },
});

/**
 * Changes board settings (REQ-BRD-06#1). Sprints already created keep their dates and length:
 * this command touches only the `boards` row, and sprint creation reads the settings at the time
 * (design 4.3). A request that changes nothing succeeds without a version bump, an event or an
 * audit row.
 */
export const boardUpdate = defineCommand({
  name: 'board.update',
  input: boardUpdateInput,
  minRole: 'owner',
  load: async (tx, ctx) => ok(await loadSettings(tx, ctx)),
  versionOf: (input, state) => ({
    expected: input.expectedVersion,
    actual: state.version,
    current: settingsView(state),
  }),
  async run(tx, ctx, input, state) {
    if (input.timezone !== undefined && input.timezone !== state.timezone) {
      const zone = await checkTimezoneInDb(tx, input.timezone);
      if (!zone.ok) return zone;
    }
    const next: BoardSettings = {
      ...state,
      name: input.name ?? state.name,
      timezone: input.timezone ?? state.timezone,
      workingDays:
        input.workingDays === undefined
          ? state.workingDays
          : [...input.workingDays].sort((a, b) => a - b),
      sprintLengthDays: input.sprintLengthDays ?? state.sprintLengthDays,
      sprintStartDow: input.sprintStartDow ?? state.sprintStartDow,
      staleDays: input.staleDays ?? state.staleDays,
    };
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const note = <K extends keyof BoardSettings>(key: K, same: boolean): void => {
      if (same) return;
      before[key] = state[key];
      after[key] = next[key];
    };
    note('name', next.name === state.name);
    note('timezone', next.timezone === state.timezone);
    note('workingDays', sameDays(next.workingDays, state.workingDays));
    note('sprintLengthDays', next.sprintLengthDays === state.sprintLengthDays);
    note('sprintStartDow', next.sprintStartDow === state.sprintStartDow);
    note('staleDays', next.staleDays === state.staleDays);
    const fieldCount = Object.keys(after).length;
    if (fieldCount === 0) return ok({ value: { version: state.version, changed: [] }, events: [] });

    const rows = await tx.query<{ version: number }>(
      `UPDATE boards SET name = $2, timezone = $3, working_days = $4::smallint[],
              sprint_length_days = $5, sprint_start_dow = $6, stale_days = $7,
              version = version + 1
        WHERE id = $1 RETURNING version`,
      [
        ctx.board.id,
        next.name,
        next.timezone,
        next.workingDays,
        next.sprintLengthDays,
        next.sprintStartDow,
        next.staleDays,
      ],
    );
    const version = rows[0]?.version ?? state.version + 1;
    return ok({
      value: { version, changed: Object.keys(after) },
      events: [
        {
          entityType: 'board',
          entityId: ctx.board.id,
          entityVersion: version,
          type: 'board.updated',
          undoable: false,
          payload: { before, after },
        },
      ],
      audit: { action: 'board.updated', details: { boardId: ctx.board.id, fieldCount } },
    });
  },
});

interface BoardVersionState {
  version: number;
}

/** Sets or clears `archived_at` and bumps the version. The events and audit row are the same for
 * both directions apart from their names. */
async function setArchived(
  tx: Tx,
  ctx: RunContext,
  archived: boolean,
): Promise<{ version: number }> {
  const rows = await tx.query<{ version: number }>(
    `UPDATE boards SET archived_at = $2, version = version + 1 WHERE id = $1 RETURNING version`,
    [ctx.board.id, archived ? ctx.now : null],
  );
  const version = rows[0]?.version;
  if (version === undefined) throw new Error('board update returned no row');
  return { version };
}

async function loadVersion(tx: Tx, ctx: RunContext): Promise<BoardVersionState> {
  const { version } = await loadSettings(tx, ctx);
  return { version };
}

/** An Owner archives the board (REQ-BRD-06#2): it turns read-only until an Admin restores it. The
 * pipeline already refuses an archived board with `invalid_state`. */
export const boardArchive = defineCommand({
  name: 'board.archive',
  input: boardArchiveInput,
  minRole: 'owner',
  load: async (tx, ctx) => ok(await loadVersion(tx, ctx)),
  versionOf: (input, state) => ({
    expected: input.expectedVersion,
    actual: state.version,
    current: { version: state.version },
  }),
  async run(tx, ctx) {
    const { version } = await setArchived(tx, ctx, true);
    return ok({
      value: { version },
      events: [
        {
          entityType: 'board',
          entityId: ctx.board.id,
          entityVersion: version,
          type: 'board.archived',
          undoable: false,
          payload: { before: { archived: false }, after: { archived: true } },
        },
      ],
      audit: { action: 'board.archived', details: { boardId: ctx.board.id } },
    });
  },
});

/** An instance Admin brings an archived board back (REQ-BRD-06#2). The only command that runs on
 * an archived board. */
export const boardRestore = defineCommand({
  name: 'board.restore',
  input: boardRestoreInput,
  minRole: 'owner',
  requiresAdmin: true,
  allowsArchivedBoard: true,
  load: async (tx, ctx) => ok(await loadVersion(tx, ctx)),
  versionOf: (input, state) => ({
    expected: input.expectedVersion,
    actual: state.version,
    current: { version: state.version },
  }),
  async run(tx, ctx) {
    if (!ctx.board.archived) {
      return err(commandError('invalid_state', 'The board is not archived.'));
    }
    const { version } = await setArchived(tx, ctx, false);
    return ok({
      value: { version },
      events: [
        {
          entityType: 'board',
          entityId: ctx.board.id,
          entityVersion: version,
          type: 'board.restored',
          undoable: false,
          payload: { before: { archived: true }, after: { archived: false } },
        },
      ],
      audit: { action: 'board.restored', details: { boardId: ctx.board.id } },
    });
  },
});
