import type { Tx } from '../db/tx.js';
import type { ProposalRow } from '../commands/proposal-store.js';
import type { FollowUpEvents } from '../commands/types.js';
import { evaluateEarnedAutonomy } from './earned.js';
import { evaluateWarmup } from './warmup.js';

/**
 * What a decided proposal sets in motion (P3-19), in the decision's own transaction with the board
 * lock held. `proposal.accept` and `proposal.reject` are the only two ways a person decides, and
 * every path to them (a single decision, a batch, a partial accept, an accept with edits) runs
 * through them, so this is the one place the two rules are called from.
 *
 * 1. Warm-up (accepts only): an accepted story draft can end drafting warm-up (`warmup.ts`).
 * 2. Earned autonomy: the approval record of the proposal's deciding action type is looked at
 *    (`earned.ts`). It runs after warm-up, so a `draft_story` that warm-up just made `auto` gets
 *    no suggestion.
 *
 * Expiry and supersede do not call it: neither is a decision and neither changes a rate. Returns
 * the events the pipeline must still insert (the warm-up announcement), if any.
 */
export async function afterProposalDecided(
  tx: Tx,
  decided: { boardId: string; now: Date; proposal: ProposalRow },
): Promise<FollowUpEvents | undefined> {
  const { boardId, now, proposal } = decided;
  let followUp: FollowUpEvents | undefined;
  if (proposal.status === 'accepted') {
    const warmup = await evaluateWarmup(tx, { boardId, now, proposal });
    if (warmup.kind === 'cleared') followUp = warmup.followUp;
  }
  await evaluateEarnedAutonomy(tx, { boardId, now, actionType: proposal.decidingActionType });
  return followUp;
}
