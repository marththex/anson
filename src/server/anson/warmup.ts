import type { AutonomyLevel } from '../../shared/autonomy.js';
import { editFraction } from '../../shared/editRatio.js';
import type { DraftFields, EditFraction } from '../../shared/editRatio.js';
import type { Queryable } from '../commands/context.js';
import type { Tx } from '../db/tx.js';
import {
  loadAutonomyState,
  setBoardStateFlag,
  upsertAutonomyLevel,
} from '../commands/autonomy-commands.js';
import { assertIdsAndCounts } from '../commands/events.js';
import type { ProposalRow } from '../commands/proposal-store.js';
import type { Actor, FollowUpEvents, NewEvent } from '../commands/types.js';

/**
 * Drafting warm-up (design 8.5, REQ-DRAFT-07). A board starts with `board_state.drafting_warmup`
 * true: until it clears, Anson's story drafts are proposals (the resolver reads `draft_story` as
 * `ask` whatever the row says). It clears when at least 20 story-type drafts have been accepted
 * and the median edit ratio of the latest 20 is 0.15 or less; then the flag is false and, on an
 * Autopilot board, `draft_story` is `auto`.
 *
 * - **Story-type drafts** are the accepted `item.create` proposals that list `draft_story` among
 *   their action types, that is every create of an epic, story, bug or spike (a task is
 *   `create_task`). Edit ratio is `editRatio` of the proposal's `input` against its `final_input`
 *   (what really ran), as title, description and criteria text; the ratios are computed here
 *   from those two columns, nothing is stored.
 * - **Where it runs.** `afterProposalDecided` calls it from `proposal.accept` in the transaction of
 *   the accept, under the board lock, once the proposal row is `accepted`; a batch accept is one
 *   such transaction per proposal, so it runs for each. It is idempotent: it does nothing unless
 *   the flag is still true, and clearing sets it false in the same transaction.
 * - **An Owner's explicit choice wins.** Setting `draft_story` by hand (`autonomy.setLevel`) ends
 *   warm-up at once (the flag is false), so this code never runs for such a board. As a second
 *   guard the row is only moved to `auto` when it reads `ask` (or is missing), is not Supervised,
 *   and was written by a preset (`updated_by` null); a row a person set, or `never`, is left
 *   alone and only the flag clears.
 * - **The announcement** is a `board.autonomyLevelSet` event with `extra.viaWarmup: true`
 *   (`autonomy.setLevel` writes the same type with `extra.warmupEnded: true` and never
 *   `viaWarmup`, so the two stay apart). Its actor is Anson with the run and trigger of the
 *   proposal that completed the warm-up, so "What Anson did" shows it in that run; the code wrote
 *   it, not a model call. It is not undoable, carries ids, enums and counts only (checked), and
 *   its `reason` is one fixed sentence.
 */

/** Accepted story drafts needed before the median is looked at. */
export const WARMUP_MIN_ACCEPTED = 20;
/** The median edit ratio must be at most 3/20 = 0.15, compared exactly (no float rounding). */
export const WARMUP_MAX_MEDIAN = { numerator: 3, denominator: 20 } as const;

/** One ratio as an exact fraction (0/0 is 0/1). */
interface Fraction {
  n: number;
  d: number;
}

const toFraction = (f: EditFraction): Fraction =>
  f.length === 0 ? { n: 0, d: 1 } : { n: f.distance, d: f.length };

/** Exact order of two fractions: negative when `a` is smaller. */
const compareFractions = (a: Fraction, b: Fraction): number => a.n * b.d - b.n * a.d;

/**
 * Whether the median of `ratios` is at most `WARMUP_MAX_MEDIAN`, in exact integer arithmetic: the
 * middle value, or for an even count the mean of the two middle values (so ten 0.1 and ten 0.2
 * give 0.15, which is allowed, and 0.1 and 0.2 with a float mean of 0.15000000000000002 cannot
 * go wrong). An empty list is false.
 */
export function medianWithinLimit(ratios: readonly EditFraction[]): boolean {
  if (ratios.length === 0) return false;
  const sorted = ratios.map(toFraction).sort(compareFractions);
  const { numerator, denominator } = WARMUP_MAX_MEDIAN;
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) {
    const m = sorted[mid] as Fraction;
    return m.n * denominator <= numerator * m.d;
  }
  const lo = sorted[mid - 1] as Fraction;
  const hi = sorted[mid] as Fraction;
  // (lo + hi) / 2 <= numerator / denominator
  return (lo.n * hi.d + hi.n * lo.d) * denominator <= 2 * numerator * lo.d * hi.d;
}

/**
 * Warm-up rule over the ratios of the accepted story drafts, newest first: at least
 * `WARMUP_MIN_ACCEPTED` of them, and the median of the latest `WARMUP_MIN_ACCEPTED` within the
 * limit. Pure.
 */
export function warmupClears(latestFirst: readonly EditFraction[]): boolean {
  if (latestFirst.length < WARMUP_MIN_ACCEPTED) return false;
  return medianWithinLimit(latestFirst.slice(0, WARMUP_MIN_ACCEPTED));
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The title, description and criteria text of a stored `item.create` input (the proposal's
 * `input` or `final_input`), read leniently: a missing or odd value is empty text. */
export function draftFieldsOf(value: unknown): DraftFields {
  if (!isRecord(value)) return { title: '' };
  const criteria = Array.isArray(value.criteria)
    ? value.criteria.map((c: unknown) =>
        typeof c === 'string' ? c : isRecord(c) && typeof c.text === 'string' ? c.text : '',
      )
    : [];
  return {
    title: typeof value.title === 'string' ? value.title : '',
    description: typeof value.description === 'string' ? value.description : '',
    criteria,
  };
}

/** The edit ratio of one accepted draft: what Anson proposed against what ran. */
export function draftEditFraction(proposed: unknown, final: unknown): EditFraction {
  return editFraction(draftFieldsOf(proposed), draftFieldsOf(final));
}

/** True for the proposals warm-up counts: a create whose action types include `draft_story`. */
export function isStoryDraft(p: Pick<ProposalRow, 'commandName' | 'actionTypes'>): boolean {
  return p.commandName === 'item.create' && p.actionTypes.includes('draft_story');
}

export type WarmupOutcome =
  | { kind: 'skipped'; reason: 'not_a_story_draft' | 'already_cleared' | 'not_yet' }
  | { kind: 'cleared'; followUp: FollowUpEvents; levelChanged: boolean };

export interface WarmupCheck {
  boardId: string;
  /** The command time (`ctx.now`), the clock a test moves. */
  now: Date;
  /** The proposal that was just accepted (its row is `accepted` already). */
  proposal: ProposalRow;
}

interface DraftRow {
  input: unknown;
  final_input: unknown;
}

const STORY_DRAFTS = `FROM proposals
      WHERE board_id = $1 AND status = 'accepted' AND command_name = 'item.create'
        AND 'draft_story' = ANY (action_types) AND final_input IS NOT NULL`;

/** True when one ratio is above the limit (3/20), exactly. */
const aboveLimit = (f: EditFraction): boolean => {
  const { n, d } = toFraction(f);
  return n * WARMUP_MAX_MEDIAN.denominator > WARMUP_MAX_MEDIAN.numerator * d;
};

/**
 * Whether the latest accepted story drafts of a board clear warm-up, with as little work as
 * possible under the board lock: the drafts are counted first (nothing is read or measured below
 * 20), and the ratios are measured one at a time, stopping as soon as more than half of them
 * are above the limit, because then the median cannot be within it. The final answer is
 * `warmupClears`, so the rule stays in one place.
 */
export async function latestDraftsClear(tx: Tx, boardId: string): Promise<boolean> {
  const counted = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (SELECT 1 ${STORY_DRAFTS} LIMIT $2) c`,
    [boardId, WARMUP_MIN_ACCEPTED],
  );
  if ((counted[0]?.n ?? 0) < WARMUP_MIN_ACCEPTED) return false;
  const rows = await tx.query<DraftRow>(
    `SELECT input, final_input ${STORY_DRAFTS}
      ORDER BY decided_at DESC, created_at DESC, id DESC
      LIMIT $2`,
    [boardId, WARMUP_MIN_ACCEPTED],
  );
  const ratios: EditFraction[] = [];
  let above = 0;
  for (const r of rows) {
    const fraction = draftEditFraction(r.input, r.final_input);
    ratios.push(fraction);
    if (aboveLimit(fraction)) above += 1;
    if (above > Math.floor(WARMUP_MIN_ACCEPTED / 2)) return false;
  }
  return warmupClears(ratios);
}

const REASON_AUTO = 'Drafting warm-up is over: Anson now drafts stories without asking first.';
const REASON_FLAG_ONLY = 'Drafting warm-up is over.';

/** The actor of the announcement: Anson, in the run and trigger of the draft that completed
 * warm-up. Every story draft is an Anson proposal with a run (`proposal.accept` refuses one
 * without), so anything else is a bug. */
function announcer(p: ProposalRow, reason: string): Actor {
  if (p.proposedBy !== 'anson' || p.runId === null || p.triggerType === 'manual') {
    throw new Error('a story draft is an Anson proposal with a run and a trigger');
  }
  return {
    type: 'anson',
    runId: p.runId,
    trigger: { type: p.triggerType, ref: p.triggerRef },
    reason,
  };
}

/**
 * After an accepted proposal: ends warm-up when the rule holds. Call it in the accept's
 * transaction with the board lock held, after the proposal row is `accepted`. Returns the
 * announcement for the pipeline to insert (`FollowUpEvents`), or why nothing happened.
 */
export async function evaluateWarmup(tx: Tx, check: WarmupCheck): Promise<WarmupOutcome> {
  const { boardId, now, proposal } = check;
  if (!isStoryDraft(proposal)) return { kind: 'skipped', reason: 'not_a_story_draft' };
  const state = await loadAutonomyState(tx, boardId);
  if (!state.board.draftingWarmup) return { kind: 'skipped', reason: 'already_cleared' };

  if (!(await latestDraftsClear(tx, boardId))) return { kind: 'skipped', reason: 'not_yet' };

  const rows = await tx.query<{ level: AutonomyLevel; updated_by: string | null }>(
    `SELECT level, updated_by FROM autonomy_settings
      WHERE board_id = $1 AND action_type = 'draft_story' FOR UPDATE`,
    [boardId],
  );
  const stored = rows[0];
  const before: AutonomyLevel = stored?.level ?? 'ask';
  const presetWritten = stored === undefined || stored.updated_by === null;
  const makeAuto = state.board.autonomyMode === 'autopilot' && before === 'ask' && presetWritten;
  if (makeAuto) {
    await upsertAutonomyLevel(tx, boardId, 'draft_story', 'auto', null, now);
  }
  await setBoardStateFlag(tx, boardId, 'drafting_warmup', false, now);

  const after: AutonomyLevel = makeAuto ? 'auto' : before;
  const event: NewEvent = {
    entityType: 'board',
    entityId: boardId,
    type: 'board.autonomyLevelSet',
    undoable: false,
    payload: {
      before: { level: before },
      after: { level: after },
      extra: {
        actionType: 'draft_story',
        viaWarmup: true,
        warmupEnded: true,
        levelChanged: makeAuto,
        draftsCounted: WARMUP_MIN_ACCEPTED,
      },
    },
  };
  // Ids, enums and counts only: a future edit that puts text here fails loudly.
  assertIdsAndCounts(event.payload);
  return {
    kind: 'cleared',
    levelChanged: makeAuto,
    followUp: {
      actor: announcer(proposal, makeAuto ? REASON_AUTO : REASON_FLAG_ONLY),
      events: [event],
    },
  };
}

/** What the Autonomy tab shows about drafting warm-up (REQ-DRAFT-07, design 5.2). */
export interface WarmupProgress {
  /** Accepted story drafts so far (all of them, not only the latest 20). */
  acceptedDrafts: number;
  /** Median edit ratio of the latest 20 accepted drafts; null while there are fewer than 20. */
  medianEditRatio: number | null;
  /** Accepted drafts needed before the median counts. */
  needed: number;
  /** The median must be at most this. */
  maxMedian: number;
}

/** The median of exact ratios as a number (a display value; the decision uses exact fractions). */
export function medianRatio(ratios: readonly EditFraction[]): number | null {
  if (ratios.length === 0) return null;
  const values = ratios
    .map((r) => (r.length === 0 ? 0 : r.distance / r.length))
    .sort((a, b) => a - b);
  const mid = values.length >> 1;
  const hi = values[mid] as number;
  return values.length % 2 === 1 ? hi : ((values[mid - 1] as number) + hi) / 2;
}

/** Reads the warm-up counts of a board (read only; the rule itself is `warmupClears`). */
export async function warmupProgress(db: Queryable, boardId: string): Promise<WarmupProgress> {
  const counted = await db.query<{ n: number }>(`SELECT count(*)::int AS n ${STORY_DRAFTS}`, [
    boardId,
  ]);
  const acceptedDrafts = counted[0]?.n ?? 0;
  let medianEditRatio: number | null = null;
  if (acceptedDrafts >= WARMUP_MIN_ACCEPTED) {
    const rows = await db.query<DraftRow>(
      `SELECT input, final_input ${STORY_DRAFTS}
        ORDER BY decided_at DESC, created_at DESC, id DESC
        LIMIT $2`,
      [boardId, WARMUP_MIN_ACCEPTED],
    );
    medianEditRatio = medianRatio(rows.map((r) => draftEditFraction(r.input, r.final_input)));
  }
  return {
    acceptedDrafts,
    medianEditRatio,
    needed: WARMUP_MIN_ACCEPTED,
    maxMedian: WARMUP_MAX_MEDIAN.numerator / WARMUP_MAX_MEDIAN.denominator,
  };
}
