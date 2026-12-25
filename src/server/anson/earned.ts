import { AUTONOMY_ACTION_TYPES, isLevelAllowed } from '../../shared/autonomy.js';
import type { AutonomyActionType, AutonomyLevel } from '../../shared/autonomy.js';
import { SUGGESTION_SNOOZE_DAYS } from '../../shared/commands/suggestions.js';
import type { Tx } from '../db/tx.js';
import type { ProposalStatus } from '../commands/proposal-store.js';
import { insertOpenSuggestion } from '../commands/suggestion-store.js';
import type { SuggestionStats } from '../commands/suggestion-store.js';

/**
 * Earned autonomy (design 8.5, REQ-AUTO-11). After a proposal is decided the app looks at how
 * often people approved Anson's proposals of that action type and, when the record is good
 * enough, suggests to the Owners that the type could be `auto`.
 *
 * - **Which proposals.** Those of one board whose `deciding_action_type` is the action type (the
 *   type whose level caused the ask, so a warm-up ask counts to `draft_story`; the stored value
 *   is the deterministic one of the resolver). The latest 50 that were decided, newest first by
 *   `decided_at` (ties: creation order, then id).
 * - **Approved** means `accepted`, whether in full, in part (`fields`) or after edits. `rejected`
 *   is not approved. `superseded` and `expired` were never decided by a person: they are left out
 *   of the window entirely, so they neither count nor fill a place.
 * - **The suggestion** is created when there are 50 and `approved * 100 >= 95 * 50` (exact integer
 *   arithmetic), unless the action type can never be `auto` (`remember`), its level already is
 *   `auto` (or `never`: an Owner who blocked it did not ask), a suggestion is already open for it
 *   (the partial unique index; a 23505 from the insert is read as "already open"), or a dismissal
 *   of it is still snoozed (a `dismissed` row whose `snooze_until` is later than now).
 * - **Where it runs.** `afterProposalDecided` calls it from `proposal.accept` and
 *   `proposal.reject` in the decision's transaction under the board lock, which also serializes
 *   two decisions that would both create one. Expiry and supersede do not call it: they change no
 *   rate. The write is an `autonomy_suggestions` row only, no event and no audit row (design
 *   4.3 lists none; the Owner's `suggestion.decide` is audited).
 */

/** How many decided proposals the rate is taken over, and how many must exist. */
export const EARNED_WINDOW = 50;
/** The approval rate that earns a suggestion, in percent. */
export const EARNED_MIN_PERCENT = 95;

/** The counts a suggestion stores in `stats` (counts and a ratio only). */
export type ApprovalStats = SuggestionStats;

/**
 * The approval record of the latest decided proposals. `latestFirst` is the proposals of one
 * action type, newest first, with any status: `superseded`, `expired` and `pending` are skipped,
 * the first `window` decided ones are taken. Null when there are fewer than `window` of them.
 * Pure.
 */
export function approvalStats(
  latestFirst: readonly ProposalStatus[],
  window: number = EARNED_WINDOW,
): ApprovalStats | null {
  const decided = latestFirst.filter((s) => s === 'accepted' || s === 'rejected').slice(0, window);
  if (decided.length < window) return null;
  const approved = decided.filter((s) => s === 'accepted').length;
  return { window, approved, rate: approved / window };
}

/** True when the record earns a suggestion: `approved / window >= 95 %`, compared in integers. */
export function earnsSuggestion(stats: ApprovalStats | null): boolean {
  return stats !== null && stats.approved * 100 >= EARNED_MIN_PERCENT * stats.window;
}

export type EarnedSkip =
  | 'cannot_be_auto'
  | 'already_auto'
  | 'level_never'
  | 'not_enough_decisions'
  | 'below_rate'
  | 'snoozed'
  | 'already_open';

export type EarnedOutcome =
  | { kind: 'created'; suggestionId: string; stats: ApprovalStats }
  | { kind: 'skipped'; reason: EarnedSkip };

export interface EarnedCheck {
  boardId: string;
  /** The deciding action type of the proposal that was just decided. */
  actionType: string;
  /** The command time (`ctx.now`): the snooze is compared with it, so a test clock moves it. */
  now: Date;
}

const isActionType = (value: string): value is AutonomyActionType =>
  (AUTONOMY_ACTION_TYPES as readonly string[]).includes(value);

/** The statuses of the latest decided proposals of one action type, newest first. */
export async function latestDecisions(
  tx: Tx,
  boardId: string,
  actionType: string,
  limit: number = EARNED_WINDOW,
): Promise<ProposalStatus[]> {
  const rows = await tx.query<{ status: ProposalStatus }>(
    `SELECT status FROM proposals
      WHERE board_id = $1 AND deciding_action_type = $2 AND status IN ('accepted', 'rejected')
      ORDER BY decided_at DESC, created_at DESC, id DESC
      LIMIT $3`,
    [boardId, actionType, limit],
  );
  return rows.map((r) => r.status);
}

/** True while a dismissed suggestion of the type has a `snooze_until` after `now`. */
export async function snoozeActive(
  tx: Tx,
  boardId: string,
  actionType: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM autonomy_suggestions
      WHERE board_id = $1 AND action_type = $2 AND status = 'dismissed' AND snooze_until > $3
      LIMIT 1`,
    [boardId, actionType, now],
  );
  return rows.length > 0;
}

/**
 * Looks at the record of one action type after a decision and creates the suggestion when it is
 * earned (see the header for every rule). Call it with the board lock held, after the decided
 * proposal's row is written. Cheap checks come first: the level, then the window, then the open
 * and snooze checks.
 */
export async function evaluateEarnedAutonomy(tx: Tx, check: EarnedCheck): Promise<EarnedOutcome> {
  const { boardId, actionType, now } = check;
  if (!isActionType(actionType) || !isLevelAllowed(actionType, 'auto')) {
    return { kind: 'skipped', reason: 'cannot_be_auto' };
  }
  const rows = await tx.query<{ level: AutonomyLevel }>(
    'SELECT level FROM autonomy_settings WHERE board_id = $1 AND action_type = $2',
    [boardId, actionType],
  );
  const level: AutonomyLevel = rows[0]?.level ?? 'ask';
  if (level === 'auto') return { kind: 'skipped', reason: 'already_auto' };
  if (level === 'never') return { kind: 'skipped', reason: 'level_never' };

  const stats = approvalStats(await latestDecisions(tx, boardId, actionType));
  if (stats === null) return { kind: 'skipped', reason: 'not_enough_decisions' };
  if (!earnsSuggestion(stats)) return { kind: 'skipped', reason: 'below_rate' };
  if (await snoozeActive(tx, boardId, actionType, now)) {
    return { kind: 'skipped', reason: 'snoozed' };
  }
  const id = await insertOpenSuggestion(tx, boardId, actionType, stats, now);
  if (id === null) return { kind: 'skipped', reason: 'already_open' };
  return { kind: 'created', suggestionId: id, stats };
}

/** The moment a dismissal made at `now` stops snoozing. */
export function snoozeEnd(now: Date): Date {
  return new Date(now.getTime() + SUGGESTION_SNOOZE_DAYS * 86_400_000);
}
