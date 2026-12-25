import { parseInput } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { NewAudit } from '../audit/audit.js';
import type { Tx } from '../db/tx.js';
import { mapConstraintError } from './constraints.js';
import { isOnBehalfOf } from './on-behalf-of.js';
import { checkApprover, checkPermission } from './permissions.js';
import type {
  AnyCommandDef,
  CommandRun,
  NewEvent,
  RunContext,
  VersionCheck,
  VersionChecks,
} from './types.js';

/** Runs a command callback. A unique, foreign key or check violation the command declared in its
 * `constraintErrors` (or the shared defaults) becomes a Result error. Any other exception,
 * including an undeclared constraint (a bug) and deadlocks that `withTx` retries, propagates. */
export async function mapped<T>(
  def: AnyCommandDef,
  fn: () => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await fn();
  } catch (e) {
    const known = mapConstraintError(e, def.constraintErrors);
    if (known !== null) return err(known);
    throw e;
  }
}

/** The first version mismatch, as a `version_conflict` with the current values. */
export function versionConflict(checks: VersionChecks): Result<void> {
  const list: readonly VersionCheck[] =
    checks === null ? [] : 'expected' in checks ? [checks] : checks;
  const stale = list.find((c) => c.actual !== c.expected);
  if (stale === undefined) return ok(undefined);
  return err(
    commandError('version_conflict', 'This was changed by someone else.', {
      current: stale.current,
    }),
  );
}

/**
 * Steps 2 to 4 of design 4.2 for one command, inside the caller's transaction: input validation,
 * permission (and approver) check, `load`, version check, `run`. It returns the command's value,
 * events, audit and notifications for the caller to merge into its own result; it inserts nothing
 * itself. It takes no lock and opens no transaction, so it is how one command runs another
 * (`undo.*`, `retro.createTask`, `sprint.complete`, the accepted-proposal path):
 *
 * - The caller is already inside the pipeline with the board lock held. Its `lockUserIds` must
 *   include every user the child touches (they are read from `ctx.users`).
 * - The child runs as the same actor, with the same `commandId`, so all events share one command.
 * - A child error (an error Result or a throw) fails the whole parent, which rolls back.
 * - A child skips its own autonomy check (design 8.2): the pipeline decides once, for the
 *   parent. A composite command that Anson may call must therefore declare the action types of
 *   every child in its own `actionTypes`, or Anson could do through it what the matrix forbids.
 */
export async function applyCommand(
  tx: Tx,
  def: AnyCommandDef,
  rawInput: unknown,
  ctx: RunContext,
): Promise<Result<CommandRun<unknown>>> {
  const input = parseInput(def.input, rawInput);
  if (!input.ok) return input;
  return applyParsed(tx, def, input.value, ctx);
}

/** `applyCommand` for input the pipeline already parsed. */
export async function applyParsed(
  tx: Tx,
  def: AnyCommandDef,
  input: unknown,
  ctx: RunContext,
): Promise<Result<CommandRun<unknown>>> {
  const access = checkAccess(def, input, ctx);
  if (!access.ok) return access;
  const loaded = await loadChecked(tx, def, input, ctx);
  if (!loaded.ok) return loaded;
  return runLoaded(tx, def, input, ctx, loaded.value);
}

/**
 * The first part of `applyParsed`: the users the command touches are locked, the caller may run
 * it (role, `ansonAllowed`, pause), and so may the approver. The pipeline calls the three parts
 * separately for Anson, because the autonomy check sits between loading and running.
 */
export function checkAccess(def: AnyCommandDef, input: unknown, ctx: RunContext): Result<void> {
  if (def.scope !== 'board') throw new Error(`${def.name}: only board commands can be applied`);
  // The child reads its users from `ctx.users`, which holds only what the parent's pipeline
  // locked. A user the parent forgot to name would be read without a lock (and could be
  // deactivated mid-command), so it is a bug in the parent: throw, which becomes `internal`.
  const unlocked = def.lockUserIds(input).filter((id) => !ctx.lockedUserIds.has(id));
  if (unlocked.length > 0) {
    throw new Error(
      `${def.name}: ${unlocked.length} user(s) it touches were not locked by the calling command (add them to its lockUserIds)`,
    );
  }
  // An approval that `proposal.accept` did not make (a cast object) skips every Anson check, so it
  // is a bug, not a Result: throw.
  if (ctx.onBehalfOf !== undefined && !isOnBehalfOf(ctx.onBehalfOf)) {
    throw new Error(`${def.name}: onBehalfOf was not made by proposal.accept`);
  }
  const allowed = checkPermission(def, ctx.actor, ctx.board, ctx.onBehalfOf !== undefined);
  if (!allowed.ok) return allowed;
  if (ctx.onBehalfOf !== undefined) {
    if (ctx.approver === null) {
      return err(commandError('forbidden', 'The approver is not a member of this board.'));
    }
    const approved = checkApprover(def, ctx.approver);
    if (!approved.ok) return approved;
  }
  return ok(undefined);
}

/** The second part: `load` (which locks the target rows) and the version check. Returns the state. */
export async function loadChecked(
  tx: Tx,
  def: AnyCommandDef,
  input: unknown,
  ctx: RunContext,
): Promise<Result<unknown>> {
  const state = await mapped(def, () => def.load(tx, ctx, input));
  if (!state.ok) return state;
  if (ctx.skipVersionCheck === true) return state;
  const conflict = versionConflict(def.versionOf(input, state.value));
  if (!conflict.ok) return conflict;
  return state;
}

/** The last part: the command's own `run`, with the state `loadChecked` returned. */
export function runLoaded(
  tx: Tx,
  def: AnyCommandDef,
  input: unknown,
  ctx: RunContext,
  state: unknown,
): Promise<Result<CommandRun<unknown>>> {
  return mapped(def, () => def.run(tx, ctx, input, state));
}

/** The audit rows of a run as a list (a run holds none, one, or several after `mergeRuns`). */
export function auditRows(run: Pick<CommandRun<unknown>, 'audit'>): NewAudit[] {
  const audit = run.audit;
  if (audit === undefined) return [];
  return 'action' in audit ? [audit] : [...audit];
}

/**
 * Joins the runs of child commands into the run of the parent that applied them, in order: events,
 * audit rows, notifications and control messages are concatenated; `value` is the parent's own.
 * `mapEvent` rewrites every child event first (`undo.*` stamps `undoOf` with it). Nothing is
 * inserted here: the pipeline writes the merged run once, in the parent's transaction.
 *
 * A child run must not carry `written` events (events a command inserted itself, only `undo.run`
 * does). They are already in the table, so joining them into the parent's `events` would insert
 * them twice, and dropping them would lose their ids and notifications. A child that has them is a
 * bug, so this throws and the transaction rolls back.
 */
export function mergeRuns<V>(
  value: V,
  runs: readonly CommandRun<unknown>[],
  mapEvent: (event: NewEvent) => NewEvent = (e) => e,
): CommandRun<V> {
  if (runs.some((r) => r.written !== undefined && r.written.length > 0)) {
    throw new Error('mergeRuns: a child run carries written events, which cannot be merged');
  }
  const audit = runs.flatMap((r) => auditRows(r));
  const notifications = runs.flatMap((r) => r.notifications ?? []);
  const control = runs.flatMap((r) => r.control ?? []);
  return {
    value,
    events: runs.flatMap((r) => r.events.map(mapEvent)),
    ...(audit.length === 0 ? {} : { audit: audit.length === 1 ? audit[0] : audit }),
    ...(notifications.length === 0 ? {} : { notifications }),
    ...(control.length === 0 ? {} : { control }),
  };
}
