import { parseInput } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { mapConstraintError } from './constraints.js';
import { checkApprover, checkPermission } from './permissions.js';
import type {
  AnyCommandDef,
  CommandRun,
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
  if (def.scope !== 'board') throw new Error(`${def.name}: only board commands can be applied`);
  const allowed = checkPermission(def, ctx.actor, ctx.board, ctx.onBehalfOf !== undefined);
  if (!allowed.ok) return allowed;
  if (ctx.onBehalfOf !== undefined) {
    if (ctx.approver === null) {
      return err(commandError('forbidden', 'The approver is not a member of this board.'));
    }
    const approved = checkApprover(def, ctx.approver);
    if (!approved.ok) return approved;
  }
  const state = await mapped(def, () => def.load(tx, ctx, input));
  if (!state.ok) return state;
  const conflict = versionConflict(def.versionOf(input, state.value));
  if (!conflict.ok) return conflict;
  return mapped(def, () => def.run(tx, ctx, input, state.value));
}
