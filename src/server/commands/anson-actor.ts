import type { AutonomyActionType } from '../../shared/autonomy.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { confirmsUserRequest } from './approval.js';
import { effectiveLevel, resolveAutonomy } from './autonomy.js';
import { loadAutonomyState } from './autonomy-commands.js';
import { proposalCreator } from './proposals.js';
import type { AutonomyState } from './autonomy-commands.js';
import { sharedWriteLimiter } from './write-limits.js';
import type { WriteLimiter } from './write-limits.js';
import type { Actor, AnyCommandDef, CommandContext, NewEvent, RunContext } from './types.js';

/**
 * What the pipeline does for an Anson caller (design 4.2 step 2, 7.6, 8.2, 8.4), kept apart from
 * the generic steps: the write limits, the per-run budget, and the autonomy decision with its two
 * seams (the approval quote of P3-15 and the proposal store of P3-16).
 */

export type AnsonActor = Extract<Actor, { type: 'anson' }>;

/** A context whose actor is Anson, with the board loaded (the pipeline's `RunContext`). */
export interface AnsonRunContext extends RunContext {
  actor: AnsonActor;
}

export function isAnsonRun(ctx: RunContext): ctx is AnsonRunContext {
  return ctx.actor.type === 'anson';
}

// ---------------------------------------------------------------------------------------------
// The approval quote (approval.ts, P3-15).
// ---------------------------------------------------------------------------------------------

/** Everything the request-approval rule (design 7.6) may look at. `approval.ts` reads the quote
 * from the actor's `confirmsUserRequest` and the message from `requestMessage`, the call's target
 * from `def.approvalTarget`, and checks the requester's board role inside the step (it gets the
 * transaction for that). */
export interface ApprovalCall {
  tx: Tx;
  ctx: AnsonRunContext;
  def: AnyCommandDef;
  input: unknown;
  state: unknown;
  /** The action types the command touches (never empty here). */
  actionTypes: readonly AutonomyActionType[];
}

/**
 * Returns the action types the user's own words confirmed, per type (design 7.6). An `ask` can
 * become `apply` only for types in this set. P3-15 supplies the real check through
 * `AnsonServices.approvedTypes`; the default is `confirmsUserRequest` of `approval.ts`.
 */
export type ApprovedTypesCheck = (call: ApprovalCall) => Promise<ReadonlySet<AutonomyActionType>>;

// ---------------------------------------------------------------------------------------------
// The proposals module (proposals.ts).
// ---------------------------------------------------------------------------------------------

/** What the proposals module needs to store a proposal (design 8.3). The pipeline has already
 * validated the input, checked permission and the version, and holds the board lock. */
export interface ProposalRequest {
  ctx: AnsonRunContext;
  def: AnyCommandDef;
  /** The parsed command input. */
  input: unknown;
  /** The state `def.load` returned (the target rows, locked). */
  state: unknown;
  actionTypes: readonly AutonomyActionType[];
  /** The action type whose level caused the ask. */
  decidingActionType: AutonomyActionType;
  /** `warmup` when the ask came from drafting warm-up (counts to `draft_story`). */
  cause: 'level' | 'warmup';
}

export interface CreatedProposal {
  proposalId: string;
  /** The `proposal.created` event(s). The pipeline inserts them with the Anson actor fields
   * (reason, trigger, run id) and notifies, in the same transaction as the proposal row. */
  events: NewEvent[];
}

/** Stores a proposal inside the caller's transaction. The real one is `proposalCreator` in
 * `proposals.ts`; tests may replace it through `AnsonServices.proposals`. */
export interface ProposalCreator {
  create(tx: Tx, request: ProposalRequest): Promise<Result<CreatedProposal>>;
}

// ---------------------------------------------------------------------------------------------
// Services a context may replace (tests, later phases).
// ---------------------------------------------------------------------------------------------

export interface AnsonServices {
  writeLimiter?: WriteLimiter;
  proposals?: ProposalCreator;
  approvedTypes?: ApprovedTypesCheck;
}

export interface ResolvedAnsonServices {
  writeLimiter: WriteLimiter;
  proposals: ProposalCreator;
  approvedTypes: ApprovedTypesCheck;
}

export function ansonServices(ctx: Pick<CommandContext, 'anson'>): ResolvedAnsonServices {
  return {
    writeLimiter: ctx.anson?.writeLimiter ?? sharedWriteLimiter,
    proposals: ctx.anson?.proposals ?? proposalCreator,
    approvedTypes: ctx.anson?.approvedTypes ?? confirmsUserRequest,
  };
}

// ---------------------------------------------------------------------------------------------
// Write limits (design 7.6).
// ---------------------------------------------------------------------------------------------

/** True for an Anson call the person has not approved: the approved path "is not charged". */
export function isDirectAnson(ctx: Pick<CommandContext, 'actor' | 'onBehalfOf'>): boolean {
  return ctx.actor.type === 'anson' && ctx.onBehalfOf === undefined;
}

/**
 * Counts one Anson command attempt and refuses it over a limit with `rate_limited`. Call it once
 * per attempt before anything else, so a validation failure or a rejection counts as well. The
 * approved-proposal path and other actors are not counted.
 */
export function chargeWriteAttempt(ctx: CommandContext): Result<void> {
  if (ctx.actor.type !== 'anson' || ctx.onBehalfOf !== undefined) return ok(undefined);
  const limiter = ansonServices(ctx).writeLimiter;
  const attempt = limiter.attempt(ctx.boardKey, ctx.actor.runId, ctx.clock.now().getTime());
  if (attempt.allowed) return ok(undefined);
  if (attempt.scope === 'run') {
    return err(
      commandError('rate_limited', 'This run has used all of its writes. Stop writing and report.'),
    );
  }
  return err(
    commandError('rate_limited', 'Too many writes on this board. Wait before writing again.', {
      ...(attempt.retryAfterMs === undefined ? {} : { retryAfterMs: attempt.retryAfterMs }),
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Budget (design 4.2 step 2: per-run; the day budget is the loop's, design 7.7).
// ---------------------------------------------------------------------------------------------

/**
 * Refuses a write whose run is not an active run of this board, or has used its token budget
 * (`boards.budget_run_tokens`): the committed `anson_runs` row of this run on this board. The run
 * row is the source of truth for a run id (P3-20), so a write with no row on this board (an id made
 * up by a caller, or another board's run), or with a row that is no longer `running` (cancelled,
 * paused, finished), fails closed with `invalid_state` before anything is loaded. The agent loop
 * stops before a model call that would cross the budget line (7.7); this is the backstop for a
 * write that still arrives afterwards.
 */
async function checkRunBudget(
  tx: Tx,
  ctx: AnsonRunContext,
  state: AutonomyState,
): Promise<Result<void>> {
  const rows = await tx.query<{ used: string; status: string }>(
    `SELECT (tokens_in + tokens_out)::text AS used, status FROM anson_runs
      WHERE board_id = $1 AND id = $2`,
    [ctx.board.id, ctx.actor.runId],
  );
  const row = rows[0];
  if (row === undefined || row.status !== 'running') {
    return err(commandError('invalid_state', 'This run is not active, so it cannot write.'));
  }
  if (Number(row.used) >= state.budget.runTokens) {
    return err(commandError('budget_exceeded', 'This run has used its token budget.'));
  }
  return ok(undefined);
}

/** What `beforeLoad` hands to `gateAnson`. */
export interface AnsonPrecheck {
  state: AutonomyState;
}

/** After permission and before the target rows are loaded: the autonomy state of the board (read
 * under the board lock) and the per-run budget. */
export async function beforeLoad(tx: Tx, ctx: AnsonRunContext): Promise<Result<AnsonPrecheck>> {
  const state = await loadAutonomyState(tx, ctx.board.id);
  const budget = await checkRunBudget(tx, ctx, state);
  if (!budget.ok) return budget;
  return ok({ state });
}

// ---------------------------------------------------------------------------------------------
// Autonomy decision (design 8.2).
// ---------------------------------------------------------------------------------------------

export type AnsonGate =
  { kind: 'apply' } | { kind: 'proposed'; proposalId: string; events: NewEvent[] };

/**
 * Runs the autonomy resolver for an Anson command after `load` and the version check:
 * `apply` returns `{kind:'apply'}`; `propose` stores a proposal through the proposals module and
 * returns it; `block` returns `autonomy_blocked` or `paused`. An empty action type list is
 * refused (the resolver fails closed): a command that Anson may call must declare its types.
 */
export async function gateAnson(
  tx: Tx,
  def: AnyCommandDef,
  input: unknown,
  state: unknown,
  ctx: AnsonRunContext,
  pre: AnsonPrecheck,
): Promise<Result<AnsonGate>> {
  const services = ansonServices(ctx);
  const actionTypes = def.actionTypes(input, state);
  const call: ApprovalCall = { tx, ctx, def, input, state, actionTypes };
  // The approval check (P3-15 reads the database) runs only when the resolver could use its
  // answer: some type is `ask`, on an Autopilot board, for a run that answers a user's request,
  // and the board is not paused. Otherwise nothing can be confirmed, so it is not called.
  const board = pre.state.board;
  const mayBeApproved =
    !board.ansonPaused &&
    board.autonomyMode === 'autopilot' &&
    ctx.actor.trigger.type === 'request' &&
    actionTypes.some((t) => effectiveLevel(t, board, pre.state.settings).level === 'ask');
  const approvedTypes = mayBeApproved
    ? await services.approvedTypes(call)
    : new Set<AutonomyActionType>();
  const decision = resolveAutonomy({
    actor: ctx.actor,
    board: pre.state.board,
    settings: pre.state.settings,
    actionTypes,
    approvedTypes,
  });
  if (decision.outcome === 'apply') return ok({ kind: 'apply' });
  if (decision.outcome === 'block') {
    if (decision.code === 'paused') {
      return err(commandError('paused', 'Anson is paused on this board.'));
    }
    return err(
      commandError(
        'autonomy_blocked',
        decision.actionType === null
          ? 'Anson may not run this command: it names no action type.'
          : `Anson may not do this on this board: ${decision.actionType} is set to never.`,
      ),
    );
  }
  const created = await services.proposals.create(tx, {
    ctx,
    def,
    input,
    state,
    actionTypes,
    decidingActionType: decision.decidingActionType,
    cause: decision.cause,
  });
  if (!created.ok) return created;
  return ok({
    kind: 'proposed',
    proposalId: created.value.proposalId,
    events: created.value.events,
  });
}
