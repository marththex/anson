/**
 * The guard of one step (design 7.3): before every model call the loop asks whether it may go on.
 * In this order: the person cancelled, Anson is paused on the board, the call would cross a token
 * budget (design 7.7). Pure: the loop reads the inputs (`runs-repo.ts`) and acts on the answer.
 */
import { checkBudget } from './budget.js';
import type { BudgetLimits, BudgetStop, BudgetUsed } from './budget.js';

export type GuardStop =
  { kind: 'cancelled' } | { kind: 'paused' } | { kind: 'budget'; stop: BudgetStop };

export interface GuardState {
  /** The person's cancel signal has fired. */
  cancelled: boolean;
  /** `board_state.anson_paused`. */
  paused: boolean;
  used: BudgetUsed;
  limits: BudgetLimits;
  /** `calibrated prompt estimate + max output tokens` of the call about to be made. */
  estimate: number;
}

/** Why the run must stop before this call, or null to go on. A cancel outranks a pause, a pause a budget. */
export function guard(state: GuardState): GuardStop | null {
  if (state.cancelled) return { kind: 'cancelled' };
  if (state.paused) return { kind: 'paused' };
  const stop = checkBudget(state.used, state.estimate, state.limits);
  return stop === null ? null : { kind: 'budget', stop };
}
