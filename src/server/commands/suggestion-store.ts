import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { Tx } from '../db/tx.js';

/**
 * The SQL that creates an `autonomy_suggestions` row (design 3.2, 8.5). It lives in the command
 * layer like every write of board data (REQ-CMD-01#3); `anson/earned.ts` decides when to call it
 * and the `suggestion.decide` command updates the row.
 */

/** The counts a suggestion stores in `stats` (counts and a ratio only). */
export interface SuggestionStats {
  window: number;
  approved: number;
  /** `approved / window`. */
  rate: number;
}

const OPEN_KEY = 'autonomy_suggestions_open_key';

/**
 * Inserts an open suggestion. The partial unique index allows one open row per (board, action
 * type); when one exists the insert fails with 23505 on that index, which is "already open": the
 * statement runs under a savepoint so the failure does not abort the caller's transaction, and
 * the answer is null. Any other error is thrown. `now` is the command time (`created_at`).
 */
export async function insertOpenSuggestion(
  tx: Tx,
  boardId: string,
  actionType: AutonomyActionType,
  stats: SuggestionStats,
  now: Date,
): Promise<string | null> {
  await tx.query('SAVEPOINT earned_suggestion');
  try {
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO autonomy_suggestions (board_id, action_type, to_level, stats, created_at)
       VALUES ($1, $2, 'auto', $3::jsonb, $4) RETURNING id`,
      [boardId, actionType, JSON.stringify(stats), now],
    );
    await tx.query('RELEASE SAVEPOINT earned_suggestion');
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('suggestion insert returned no row');
    return id;
  } catch (e) {
    const err = e as { code?: unknown; constraint?: unknown };
    if (err.code === '23505' && err.constraint === OPEN_KEY) {
      await tx.query('ROLLBACK TO SAVEPOINT earned_suggestion');
      await tx.query('RELEASE SAVEPOINT earned_suggestion');
      return null;
    }
    throw e;
  }
}

/**
 * Settles the open suggestion of one action type because an Owner changed its cell by hand
 * (`autonomy.setLevel`, `autonomy.setMode`): `accepted` when the cell is now `auto`, otherwise
 * `dismissed` with the usual snooze to `snoozeUntil` (they said no). `decided_by` is the Owner.
 * `exceptId` is a suggestion that is not settled here (the one `suggestion.decide` marks itself).
 */
export async function settleOpenSuggestion(
  tx: Tx,
  p: {
    boardId: string;
    actionType: string;
    level: 'auto' | 'ask' | 'never';
    decidedBy: string | null;
    now: Date;
    snoozeUntil: Date;
    exceptId?: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE autonomy_suggestions
        SET status = $3, decided_by = $4, decided_at = $5, snooze_until = $7
      WHERE board_id = $1 AND action_type = $2 AND status = 'open'
        AND ($6::uuid IS NULL OR id <> $6)`,
    [
      p.boardId,
      p.actionType,
      p.level === 'auto' ? 'accepted' : 'dismissed',
      p.decidedBy,
      p.now,
      p.exceptId ?? null,
      p.level === 'auto' ? null : p.snoozeUntil,
    ],
  );
}
