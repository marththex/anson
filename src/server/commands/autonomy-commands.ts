import { AUTONOMY_ACTION_TYPES, AUTONOMY_LEVELS, autonomyPreset } from '../../shared/autonomy.js';
import type {
  AutonomyActionType,
  AutonomyLevel,
  AutonomyMatrix,
  AutonomyMode,
} from '../../shared/autonomy.js';
import {
  ansonPauseInput,
  autonomySetLevelInput,
  autonomySetModeInput,
  budgetSetInput,
} from '../../shared/commands/autonomy.js';
import { snoozeEnd } from '../anson/earned.js';
import { settleOpenSuggestion } from './suggestion-store.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import type { AutonomyBoard, AutonomySettings } from './autonomy.js';
import type { Queryable } from './context.js';
import { defineCommand } from './define.js';
import type { NewEvent, RunContext } from './types.js';

/** Everything the four commands (and the resolver's caller) read about a board's Anson settings. */
export interface AutonomyState {
  board: AutonomyBoard;
  /** `boards.autonomy_custom`: a cell was edited since the mode was chosen. */
  custom: boolean;
  budget: { runTokens: number; dayTokens: number };
  /** The rows of `autonomy_settings` (known action types only). */
  settings: AutonomySettings;
}

interface BoardAutonomyRow {
  autonomy_mode: AutonomyMode;
  autonomy_custom: boolean;
  budget_run_tokens: number;
  budget_day_tokens: number;
  anson_paused: boolean | null;
  drafting_warmup: boolean | null;
}

const isLevel = (value: string): value is AutonomyLevel =>
  (AUTONOMY_LEVELS as readonly string[]).includes(value);
const isActionType = (value: string): value is AutonomyActionType =>
  (AUTONOMY_ACTION_TYPES as readonly string[]).includes(value);

/**
 * Reads one board's autonomy mode, budgets, pause and warm-up flags and its matrix rows, scoped by
 * board id. A board with no `board_state` row reads as not paused and still warming up (the table
 * defaults). Read only; commands call it with the board lock held.
 */
export async function loadAutonomyState(db: Queryable, boardId: string): Promise<AutonomyState> {
  const boards = await db.query<BoardAutonomyRow>(
    `SELECT b.autonomy_mode, b.autonomy_custom, b.budget_run_tokens, b.budget_day_tokens,
            s.anson_paused, s.drafting_warmup
       FROM boards b LEFT JOIN board_state s ON s.board_id = b.id
      WHERE b.id = $1`,
    [boardId],
  );
  const row = boards[0];
  if (row === undefined) throw new Error('board row missing under its own lock');
  const rows = await db.query<{ action_type: string; level: string }>(
    'SELECT action_type, level FROM autonomy_settings WHERE board_id = $1',
    [boardId],
  );
  const settings: Partial<Record<AutonomyActionType, AutonomyLevel>> = {};
  for (const r of rows) {
    if (isActionType(r.action_type) && isLevel(r.level)) settings[r.action_type] = r.level;
  }
  return {
    board: {
      autonomyMode: row.autonomy_mode,
      ansonPaused: row.anson_paused ?? false,
      draftingWarmup: row.drafting_warmup ?? true,
    },
    custom: row.autonomy_custom,
    budget: { runTokens: row.budget_run_tokens, dayTokens: row.budget_day_tokens },
    settings,
  };
}

/**
 * Writes the whole matrix of a mode for one board (`board.create`, `autonomy.setMode`): one row
 * per action type with `updated_by` null, since a preset wrote it and no person edited a cell.
 * An existing row is overwritten. Rows go in the fixed order of `AUTONOMY_ACTION_TYPES`.
 */
export async function writeAutonomyPreset(
  tx: Tx,
  boardId: string,
  matrix: AutonomyMatrix,
  now: Date,
): Promise<void> {
  await tx.query(
    `INSERT INTO autonomy_settings (board_id, action_type, level, updated_by, created_at, updated_at)
     SELECT $1, t.action_type, t.level, NULL, $4, $4
       FROM unnest($2::text[], $3::text[]) AS t(action_type, level)
     ON CONFLICT (board_id, action_type)
     DO UPDATE SET level = EXCLUDED.level, updated_by = NULL, updated_at = EXCLUDED.updated_at`,
    [boardId, [...AUTONOMY_ACTION_TYPES], AUTONOMY_ACTION_TYPES.map((t) => matrix[t]), now],
  );
}

/** Writes one cell of the matrix (insert or overwrite). `updatedBy` is the person who chose it, or
 * null when the code moved it by rule (warm-up, P3-19), like a preset. */
export async function upsertAutonomyLevel(
  tx: Tx,
  boardId: string,
  actionType: AutonomyActionType,
  level: AutonomyLevel,
  updatedBy: string | null,
  now: Date,
): Promise<void> {
  await tx.query(
    `INSERT INTO autonomy_settings (board_id, action_type, level, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (board_id, action_type)
     DO UPDATE SET level = EXCLUDED.level, updated_by = EXCLUDED.updated_by,
                   updated_at = EXCLUDED.updated_at`,
    [boardId, actionType, level, updatedBy, now],
  );
}

/** Writes one `board_state` switch. The row normally exists (created with the board); the upsert
 * covers a board that predates it. `anson_paused` and `drafting_warmup` are separate statements
 * so each leaves the other column as it is. */
export async function setBoardStateFlag(
  tx: Tx,
  boardId: string,
  column: 'anson_paused' | 'drafting_warmup',
  value: boolean,
  now: Date,
): Promise<void> {
  await tx.query(
    `INSERT INTO board_state (board_id, ${column}, created_at, updated_at)
     VALUES ($1, $2, $3, $3)
     ON CONFLICT (board_id) DO UPDATE SET ${column} = EXCLUDED.${column}, updated_at = EXCLUDED.updated_at`,
    [boardId, value, now],
  );
}

const loadState = async (tx: Tx, ctx: RunContext) => ok(await loadAutonomyState(tx, ctx.board.id));

/** `autonomy.setMode`: the Owner picks Autopilot or Supervised. Every row of the matrix is
 * rewritten to the preset and the board is no longer custom (design 8.1, REQ-AUTO-01#2). The
 * warm-up flag is left alone: Autopilot's `draft_story` is `auto` only when warm-up is done. */
export const autonomySetMode = defineCommand({
  name: 'autonomy.setMode',
  input: autonomySetModeInput,
  minRole: 'owner',
  versionOf: null,
  load: loadState,
  async run(tx, ctx, input, state) {
    const matrix = autonomyPreset(input.mode, { warmupDone: !state.board.draftingWarmup });
    await writeAutonomyPreset(tx, ctx.board.id, matrix, ctx.now);
    // The preset is the Owner's choice for every cell it changes: the open suggestion of such a
    // cell is settled like a hand edit of it (accepted when it is now `auto`, else dismissed with
    // the snooze). A cell the preset leaves as it is keeps its open suggestion.
    const open = await tx.query<{ action_type: string }>(
      "SELECT DISTINCT action_type FROM autonomy_suggestions WHERE board_id = $1 AND status = 'open'",
      [ctx.board.id],
    );
    for (const { action_type } of open) {
      if (!isActionType(action_type)) continue;
      if ((state.settings[action_type] ?? 'ask') === matrix[action_type]) continue;
      await settleOpenSuggestion(tx, {
        boardId: ctx.board.id,
        actionType: action_type,
        level: matrix[action_type],
        decidedBy: ctx.actorUserId,
        now: ctx.now,
        snoozeUntil: snoozeEnd(ctx.now),
      });
    }
    await tx.query('UPDATE boards SET autonomy_mode = $2, autonomy_custom = false WHERE id = $1', [
      ctx.board.id,
      input.mode,
    ]);
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      type: 'board.autonomyModeSet',
      undoable: false,
      payload: {
        before: { mode: state.board.autonomyMode, custom: state.custom, levels: state.settings },
        after: { mode: input.mode, custom: false, levels: matrix },
      },
    };
    return ok({
      value: { mode: input.mode, custom: false },
      events: [event],
      audit: {
        action: 'autonomy.mode_set',
        details: { boardId: ctx.board.id, from: state.board.autonomyMode, to: input.mode },
      },
    });
  },
});

/** The cell as the resolver reads it: a missing row is `ask`. */
const levelOf = (state: AutonomyState, actionType: AutonomyActionType): AutonomyLevel =>
  state.settings[actionType] ?? 'ask';

interface LevelState {
  autonomy: AutonomyState;
  /** True when the row exists. A missing row is always written, even at the default level. */
  rowExists: boolean;
}

/** `autonomy.setLevel`: the Owner edits one cell. A changed cell also settles the open suggestion for
 * its type (see `run`). The board turns custom and keeps its mode label
 * (REQ-AUTO-01#2). Setting `draft_story` explicitly ends warm-up (design 8.2 rule 3). Setting the
 * level a cell already has changes nothing, unless it ends warm-up. `remember` cannot be `auto`
 * (the input schema, the database check and the audit schema all refuse it). */
export const autonomySetLevel = defineCommand({
  name: 'autonomy.setLevel',
  input: autonomySetLevelInput,
  minRole: 'owner',
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<LevelState>> {
    const autonomy = await loadAutonomyState(tx, ctx.board.id);
    if (input.viaSuggestionId !== undefined) {
      // Only `suggestion.decide` accepts a suggestion; its child context names the suggestion. A
      // direct call must not claim one in its event and audit row (it would stay open).
      if (ctx.viaSuggestion !== input.viaSuggestionId) {
        return err(
          commandError('validation_failed', 'Invalid input.', {
            fields: [
              {
                path: 'viaSuggestionId',
                message: 'is set only by accepting a suggestion (suggestion.decide)',
              },
            ],
          }),
        );
      }
      // The suggestion must belong to this board and to this action type (REQ-BRD-07).
      const found = await tx.query(
        `SELECT 1 FROM autonomy_suggestions WHERE board_id = $1 AND id = $2 AND action_type = $3`,
        [ctx.board.id, input.viaSuggestionId, input.actionType],
      );
      if (found.length === 0) {
        return err(commandError('not_found', 'Suggestion not found.'));
      }
    }
    return ok({ autonomy, rowExists: autonomy.settings[input.actionType] !== undefined });
  },
  async run(tx, ctx, input, state) {
    const { autonomy, rowExists } = state;
    const from = levelOf(autonomy, input.actionType);
    const endsWarmup = input.actionType === 'draft_story' && autonomy.board.draftingWarmup;
    if (rowExists && from === input.level && !endsWarmup) {
      return ok({
        value: {
          actionType: input.actionType,
          level: from,
          custom: autonomy.custom,
          changed: false,
        },
        events: [],
      });
    }
    await upsertAutonomyLevel(
      tx,
      ctx.board.id,
      input.actionType,
      input.level,
      ctx.actorUserId,
      ctx.now,
    );
    // Only a changed cell turns the board custom; ending warm-up alone does not edit the matrix.
    const changedCell = !rowExists || from !== input.level;
    if (changedCell && !autonomy.custom) {
      await tx.query('UPDATE boards SET autonomy_custom = true WHERE id = $1', [ctx.board.id]);
    }
    if (endsWarmup) {
      await setBoardStateFlag(tx, ctx.board.id, 'drafting_warmup', false, ctx.now);
    }
    // An open suggestion for this type is settled by the Owner's own choice (P3-19): accepted when
    // the cell is now `auto`, otherwise dismissed with the usual 30-day snooze (they said no). The
    // one this call comes from (`viaSuggestionId`) is left to `suggestion.decide`, which marks it.
    if (changedCell) {
      await settleOpenSuggestion(tx, {
        boardId: ctx.board.id,
        actionType: input.actionType,
        level: input.level,
        decidedBy: ctx.actorUserId,
        now: ctx.now,
        snoozeUntil: snoozeEnd(ctx.now),
        ...(input.viaSuggestionId === undefined ? {} : { exceptId: input.viaSuggestionId }),
      });
    }
    const extra: Record<string, unknown> = {
      actionType: input.actionType,
      warmupEnded: endsWarmup,
      ...(input.viaSuggestionId === undefined ? {} : { viaSuggestionId: input.viaSuggestionId }),
    };
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      type: 'board.autonomyLevelSet',
      undoable: false,
      payload: { before: { level: from }, after: { level: input.level }, extra },
    };
    return ok({
      value: {
        actionType: input.actionType,
        level: input.level,
        custom: autonomy.custom || changedCell,
        changed: true,
      },
      events: [event],
      audit: {
        action: 'autonomy.level_set',
        details: {
          boardId: ctx.board.id,
          actionType: input.actionType,
          from,
          to: input.level,
          ...(input.viaSuggestionId === undefined
            ? {}
            : { viaSuggestionId: input.viaSuggestionId }),
        },
      },
    });
  },
});

/** `budget.set`: the Owner sets the per-run and per-day token budgets (REQ-AUTO-12#1). Asking for
 * the values already stored changes nothing. */
export const budgetSet = defineCommand({
  name: 'budget.set',
  input: budgetSetInput,
  minRole: 'owner',
  versionOf: null,
  load: loadState,
  async run(tx, ctx, input, state) {
    const before = state.budget;
    if (before.runTokens === input.runTokens && before.dayTokens === input.dayTokens) {
      return ok({ value: { ...before, changed: false }, events: [] });
    }
    await tx.query(
      'UPDATE boards SET budget_run_tokens = $2, budget_day_tokens = $3 WHERE id = $1',
      [ctx.board.id, input.runTokens, input.dayTokens],
    );
    const event: NewEvent = {
      entityType: 'board',
      entityId: ctx.board.id,
      type: 'board.budgetSet',
      undoable: false,
      payload: {
        before: { ...before },
        after: { runTokens: input.runTokens, dayTokens: input.dayTokens },
      },
    };
    return ok({
      value: { runTokens: input.runTokens, dayTokens: input.dayTokens, changed: true },
      events: [event],
      audit: {
        action: 'budget.set',
        details: {
          boardId: ctx.board.id,
          runTokens: input.runTokens,
          dayTokens: input.dayTokens,
        },
      },
    });
  },
});

/** The two pause commands differ only in the target value and the names. */
function pauseCommand(name: 'anson.pause' | 'anson.resume', paused: boolean) {
  return defineCommand({
    name,
    input: ansonPauseInput,
    minRole: 'member',
    versionOf: null,
    load: loadState,
    async run(tx, ctx, _input, state) {
      if (state.board.ansonPaused === paused) {
        return ok({ value: { paused, changed: false }, events: [] });
      }
      await setBoardStateFlag(tx, ctx.board.id, 'anson_paused', paused, ctx.now);
      const event: NewEvent = {
        entityType: 'board',
        entityId: ctx.board.id,
        type: paused ? 'board.ansonPaused' : 'board.ansonResumed',
        undoable: false,
        payload: { before: { paused: !paused }, after: { paused } },
      };
      return ok({
        value: { paused, changed: true },
        events: [event],
        audit: {
          action: paused ? 'anson.paused' : 'anson.resumed',
          details: { boardId: ctx.board.id },
        },
      });
    },
  });
}

/** Any Member pauses Anson on this board (REQ-AUTO-10#1): its runs stop at the next step. */
export const ansonPause = pauseCommand('anson.pause', true);
/** Any Member resumes Anson on this board. */
export const ansonResume = pauseCommand('anson.resume', false);
