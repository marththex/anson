import { AUTONOMY_ACTION_TYPES } from '../../shared/autonomy.js';
import type { AutonomyActionType, AutonomyLevel, AutonomyMode } from '../../shared/autonomy.js';
import type { Actor, OnBehalfOf } from './types.js';

/** What the resolver needs to know about the board (design 8.2). */
export interface AutonomyBoard {
  autonomyMode: AutonomyMode;
  /** `board_state.anson_paused`. */
  ansonPaused: boolean;
  /** `board_state.drafting_warmup`: still true until warm-up is done or an Owner set `draft_story`. */
  draftingWarmup: boolean;
}

/** The matrix as stored. An action type with no row is read as `ask` (the safe default). */
export type AutonomySettings = Partial<Readonly<Record<AutonomyActionType, AutonomyLevel>>>;

export interface ResolveAutonomyInput {
  actor: Actor;
  /** Set on the approved-proposal path (design 4.2): a person confirmed this call. */
  onBehalfOf?: OnBehalfOf | undefined;
  board: AutonomyBoard;
  settings: AutonomySettings;
  /** The action types the command touches. An empty list is refused for Anson (fail closed). */
  actionTypes: readonly AutonomyActionType[];
  /** The action types the request-approval rule (design 7.6, `approval.ts`) confirmed with a
   * quote: empty when there is no quote. An `ask` can become `apply` only for these. */
  approvedTypes: ReadonlySet<AutonomyActionType>;
}

export type AutonomyDecision =
  | { outcome: 'apply' }
  /** `decidingActionType`: the type whose level caused the ask. A warm-up ask counts to
   * `draft_story` (design 8.3). */
  | { outcome: 'propose'; decidingActionType: AutonomyActionType; cause: 'level' | 'warmup' }
  | { outcome: 'block'; code: 'paused' }
  /** `actionType` is null only when the command named no action type at all. */
  | { outcome: 'block'; code: 'autonomy_blocked'; actionType: AutonomyActionType | null };

interface Effective {
  actionType: AutonomyActionType;
  level: AutonomyLevel;
  cause: 'level' | 'warmup';
}

/** The level stored for an action type: `ask` when there is no row (the resolver's default), and
 * `ask` for a `remember` row that says `auto`. Warm-up is not applied (see `effectiveLevel`). */
export function storedLevel(
  actionType: AutonomyActionType,
  settings: AutonomySettings,
): AutonomyLevel {
  const stored = settings[actionType] ?? 'ask';
  return stored === 'auto' && actionType === 'remember' ? 'ask' : stored;
}

/**
 * The level one action type resolves to: the stored level (`ask` when there is no row), except
 * that `draft_story` is `ask` with cause `warmup` while warm-up runs and its row is not `never`,
 * and `remember` is never `auto` (a bad row cannot make memory write itself).
 */
export function effectiveLevel(
  actionType: AutonomyActionType,
  board: AutonomyBoard,
  settings: AutonomySettings,
): Effective {
  const stored = storedLevel(actionType, settings);
  if (stored !== 'never' && actionType === 'draft_story' && board.draftingWarmup) {
    return { actionType, level: 'ask', cause: 'warmup' };
  }
  return { actionType, level: stored, cause: 'level' };
}

const canonicalIndex = (t: AutonomyActionType): number => AUTONOMY_ACTION_TYPES.indexOf(t);
const byCanonicalOrder = (a: Effective, b: Effective): number =>
  canonicalIndex(a.actionType) - canonicalIndex(b.actionType);

/**
 * Autonomy resolver (design 8.2). Pure: no clock, no database. The result never depends on the
 * order of `actionTypes`.
 *
 * 1. A user, the system, or a call approved by a person (`onBehalfOf`): `apply`.
 * 2. Anson on a paused board: `block` with `paused`.
 * 3. The level of the command is the strictest of its action types (`never` > `ask` > `auto`);
 *    `draft_story` during warm-up counts as `ask`. A command with no action types is refused for
 *    Anson (`autonomy_blocked`, no type): a missing declaration must not mean free rein.
 * 4. `never`: `block` with `autonomy_blocked`, naming the first `never` type in the canonical
 *    list (no proposal).
 * 5. `auto` everywhere: `apply`.
 * 6. `ask`: `apply` only in Autopilot, when the request is Anson's answer to a user's message
 *    (trigger `request`) and the approval check confirmed every asking type; otherwise
 *    `propose`. Supervised always proposes, and so does `remember`, which no quote can approve.
 *    An actor with `forceProposal` (the interview task) proposes whatever the matrix says, unless the
 *    board is paused or a type is `never`.
 *    The deciding type is a warm-up ask (`draft_story`) if there is one, else the first asking
 *    type in the canonical list.
 */
export function resolveAutonomy(input: ResolveAutonomyInput): AutonomyDecision {
  const { actor, board, settings, actionTypes, approvedTypes } = input;
  if (actor.type !== 'anson' || input.onBehalfOf !== undefined) return { outcome: 'apply' };
  if (board.ansonPaused) return { outcome: 'block', code: 'paused' };
  if (actionTypes.length === 0) {
    return { outcome: 'block', code: 'autonomy_blocked', actionType: null };
  }

  const all = actionTypes.map((t) => effectiveLevel(t, board, settings));
  const never = all.filter((e) => e.level === 'never').sort(byCanonicalOrder)[0];
  if (never !== undefined) {
    return { outcome: 'block', code: 'autonomy_blocked', actionType: never.actionType };
  }
  // The wizard interview (design 8.2) only proposes: after the pause and `never` checks, the matrix
  // and the request approval are not consulted (the flag is set by the loop alone).
  if (actor.forceProposal === true) {
    const first = [...all].sort(byCanonicalOrder)[0];
    if (first !== undefined) {
      return { outcome: 'propose', decidingActionType: first.actionType, cause: 'level' };
    }
  }
  const asks = all.filter((e) => e.level === 'ask').sort(byCanonicalOrder);
  const deciding = asks.find((e) => e.cause === 'warmup') ?? asks[0];
  if (deciding === undefined) return { outcome: 'apply' };

  const quoteApplies =
    board.autonomyMode === 'autopilot' &&
    actor.trigger.type === 'request' &&
    asks.every((e) => e.actionType !== 'remember' && approvedTypes.has(e.actionType));
  if (quoteApplies) return { outcome: 'apply' };
  return {
    outcome: 'propose',
    decidingActionType: deciding.actionType,
    cause: deciding.cause,
  };
}
