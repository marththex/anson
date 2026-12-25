import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ANSON_USER_ID } from '../../shared/anson.js';
import { parseInput, trimmedText, zodFieldErrors } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import type { NewAudit } from '../audit/audit.js';
import { lockUsers } from '../auth/users.js';
import type { LockedUser } from '../auth/users.js';
import { withTx } from '../db/tx.js';
import type { Tx } from '../db/tx.js';
import { applyParsed, auditRows, checkAccess, loadChecked, mapped, runLoaded } from './apply.js';
import {
  beforeLoad,
  chargeWriteAttempt,
  gateAnson,
  isAnsonRun,
  isDirectAnson,
} from './anson-actor.js';
import { scrubError } from './constraints.js';
import { loadBoardContext, lockBoardByKey, poolQueryable } from './context.js';
import type { Principal } from './context.js';
import {
  assertFollowUps,
  assertWritten,
  eventActorFields,
  insertEvents,
  markAnsonEvents,
  notifyBoard,
  notifyControl,
} from './events.js';
import { isOnBehalfOf } from './on-behalf-of.js';
import { commandRegistry } from './registry.js';
import type { CommandRegistry } from './registry.js';
import type {
  AnyCommandDef,
  BoardContext,
  CommandContext,
  CommandOutcome,
  CommandResult,
  CommandRun,
  NewBoardRunContext,
  RunContext,
} from './types.js';

/** Anson's identity fields, validated in step 1 together with the input. */
const ansonActorSchema = z.object({
  runId: z.uuid(),
  trigger: z.strictObject({
    type: z.enum(['request', 'schedule', 'event']),
    ref: trimmedText(200),
  }),
  // `trimmedText` also refuses control characters (NUL) and lone surrogates, which the event
  // insert would reject as `internal`.
  reason: trimmedText(200),
});

/** Step 1: input schema, plus Anson's run id, trigger and `reason` (1 to 200 characters). */
function validate(def: AnyCommandDef, rawInput: unknown, ctx: CommandContext): Result<unknown> {
  const input = parseInput(def.input, rawInput);
  const fields: FieldError[] = input.ok ? [] : (input.error.fields ?? []);
  if (ctx.actor.type === 'anson') {
    const { runId, trigger, reason } = ctx.actor;
    const parsed = ansonActorSchema.safeParse({ runId, trigger, reason });
    if (!parsed.success) {
      // One message per field is enough for the model.
      const seen = new Set<string>();
      for (const f of zodFieldErrors(parsed.error)) {
        const path = f.path === 'reason' ? f.path : `actor.${f.path}`;
        if (seen.has(path)) continue;
        seen.add(path);
        fields.push({ ...f, path });
      }
    }
  }
  if (fields.length > 0) {
    return err(commandError('validation_failed', 'Invalid input.', { fields }));
  }
  return input;
}

function actorUserId(ctx: CommandContext): string | null {
  switch (ctx.actor.type) {
    case 'user':
      return ctx.actor.userId;
    case 'anson':
      return ANSON_USER_ID;
    case 'system':
      return null;
  }
}

/** The acting user must exist, be active and be a human (Anson: the Anson row). The role comes
 * from this locked row, not from the caller's claim. */
function principalFor(
  def: AnyCommandDef,
  ctx: CommandContext,
  users: ReadonlyMap<string, LockedUser>,
): Result<Principal> {
  if (ctx.actor.type === 'system') return ok({ kind: 'system' });
  const id = actorUserId(ctx);
  const user = id === null ? undefined : users.get(id);
  const wanted = ctx.actor.type === 'anson' ? 'anson' : 'human';
  if (id === null || user === undefined || user.kind !== wanted || !user.isActive) {
    // On a board the answer is the same as for a missing board, so it does not reveal the board.
    return def.scope === 'board'
      ? err(commandError('not_found', 'Board not found.'))
      : err(commandError('unauthenticated', 'The acting user is not active.'));
  }
  return ok({
    kind: 'user',
    userId: id,
    isAdmin: ctx.actor.type === 'user' && user.role === 'admin',
  });
}

async function writeAuditRow(
  tx: Tx,
  ctx: CommandContext,
  now: Date,
  audit: NewAudit,
): Promise<void> {
  await writeAudit(
    tx,
    audit.action,
    { actorId: actorUserId(ctx), clock: { now: () => now } },
    audit.details,
  );
}

/**
 * Lock-free membership pre-check (L1): a non-member, or a missing board, gets `not_found` at once,
 * without queueing for the board lock or holding it. It only ever rejects; everything is checked
 * again under the lock, which is authoritative (a removal commits only under that lock). An
 * unknown or inactive user gets the same `not_found`.
 */
async function precheckMembership(
  def: AnyCommandDef,
  ctx: CommandContext,
): Promise<CommandResult | null> {
  if (def.scope !== 'board' || ctx.actor.type === 'system') return null;
  const db = poolQueryable(ctx.pool);
  let principal: Principal;
  if (ctx.actor.type === 'anson') {
    principal = { kind: 'user', userId: ANSON_USER_ID, isAdmin: false };
  } else {
    const rows = await db.query<{ role: string; is_active: boolean; kind: string }>(
      'SELECT role, is_active, kind FROM users WHERE id = $1',
      [ctx.actor.userId],
    );
    const row = rows[0];
    if (row === undefined || !row.is_active || row.kind !== 'human') {
      return err(commandError('not_found', 'Board not found.'));
    }
    principal = { kind: 'user', userId: ctx.actor.userId, isAdmin: row.role === 'admin' };
  }
  const board = await loadBoardContext(db, ctx.boardKey, principal);
  return board.ok ? null : board;
}

async function transaction(
  tx: Tx,
  def: AnyCommandDef,
  input: unknown,
  ctx: CommandContext,
  commandId: string,
  registry: CommandRegistry,
): Promise<CommandResult> {
  // Lock order (AGENTS.md): the per-board lock first, so event ids of one board are
  // commit-ordered; then the users rows; then dependent rows. `board.create` has no board yet: it
  // locks users here, and its `run` locks the new board right after the insert.
  let lockedBoardId: string | null = null;
  if (def.scope === 'board') {
    lockedBoardId = await lockBoardByKey(tx, ctx.boardKey);
    if (lockedBoardId === null) return err(commandError('not_found', 'Board not found.'));
  }
  // Users: once, ascending id, after the board lock and before any dependent row. The command
  // names the other users it touches (`lockUserIds`), so they join this one statement.
  const actorId = actorUserId(ctx);
  const namedByRows =
    lockedBoardId === null ? [] : await def.lockUserIdsFrom(tx, lockedBoardId, input, registry);
  const lockIds = [actorId ?? undefined, ...def.lockUserIds(input), ...namedByRows];
  const users = await lockUsers(tx, lockIds, 'share');
  const lockedUserIds: ReadonlySet<string> = new Set(
    lockIds.filter((id): id is string => id !== undefined),
  );
  const principal = principalFor(def, ctx, users);
  if (!principal.ok) return principal;

  const now = ctx.clock.now();
  let run: CommandRun<unknown>;
  let board: BoardContext | null = null;
  let proposalId: string | null = null;

  if (def.scope === 'new_board') {
    if (ctx.actor.type !== 'user') {
      return err(commandError('forbidden', 'Only a signed-in user can create a board.'));
    }
    const rc: NewBoardRunContext = {
      ...ctx,
      commandId,
      now,
      actorUserId: ctx.actor.userId,
      users,
    };
    const ran = await mapped(def, () => def.run(tx, rc, input, undefined));
    if (!ran.ok) return ran;
    run = ran.value;
  } else {
    // 2. Membership (the approver's too), then permission, load, version check and run.
    const loaded = await loadBoardContext(tx, ctx.boardKey, principal.value);
    if (!loaded.ok) return loaded;
    board = loaded.value;
    // No caller arrives with an approval (`executeCommand` refuses one): the approved path is the
    // child context `proposal.accept` builds, so a command here has no approver.
    const rc: RunContext = {
      ...ctx,
      registry,
      board,
      commandId,
      now,
      actorUserId: actorId,
      users,
      lockedUserIds,
      approver: null,
      // Only the child context of `proposal.accept` may skip the version check.
      skipVersionCheck: false,
      // Only `suggestion.decide` makes a child context with one.
      viaSuggestion: undefined,
    };
    if (isAnsonRun(rc) && isDirectAnson(rc)) {
      // Anson's own call (not one a person approved): permission, the per-run budget, load and
      // version check, then the autonomy decision (design 4.2 step 2, 8.2), then `run`.
      const access = checkAccess(def, input, rc);
      if (!access.ok) return access;
      const pre = await beforeLoad(tx, rc);
      if (!pre.ok) return pre;
      const loaded = await loadChecked(tx, def, input, rc);
      if (!loaded.ok) return loaded;
      const gate = await gateAnson(tx, def, input, loaded.value, rc, pre.value);
      if (!gate.ok) return gate;
      if (gate.value.kind === 'proposed') {
        proposalId = gate.value.proposalId;
        run = { value: undefined, events: gate.value.events };
      } else {
        const ran = await runLoaded(tx, def, input, rc, loaded.value);
        if (!ran.ok) return ran;
        run = ran.value;
      }
    } else {
      const ran = await applyParsed(tx, def, input, rc);
      if (!ran.ok) return ran;
      run = ran.value;
    }
  }

  // Only the command's own SQL maps constraint errors to Result codes. A failing event or audit
  // insert is a bug in the pipeline or the command: it throws, rolls everything back and surfaces
  // as `internal`.
  assertWritten(def.name, board?.id ?? null, run.written ?? []);
  const inserted = [...(run.written ?? [])];
  inserted.push(
    ...(await insertEvents(tx, {
      boardId: board?.id ?? null,
      commandId,
      now,
      actor: eventActorFields(ctx.actor),
      events: run.events,
    })),
  );
  // A proposal changes nothing on the item, so it is not an Anson edit to mark.
  if (ctx.actor.type === 'anson' && proposalId === null) await markAnsonEvents(tx, inserted);
  const notifications = [...(run.notifications ?? [])];
  const control = [...(run.control ?? [])];
  const audits = auditRows(run);
  // The stored command of an accepted proposal: written with its proposer as the actor and the
  // person who accepted as `approved_by`, after the parent's own events (`proposal.accepted`).
  const delegated = run.delegated;
  if (delegated !== undefined) {
    if (board === null || delegated.actor.type === 'user' || !isOnBehalfOf(delegated.onBehalfOf)) {
      throw new Error(
        'a delegated run needs a board, a proposer that is not a user and an approval',
      );
    }
    const stored = await insertEvents(tx, {
      boardId: board.id,
      commandId,
      now,
      actor: eventActorFields(delegated.actor, delegated.onBehalfOf),
      events: delegated.run.events,
    });
    if (delegated.actor.type === 'anson') await markAnsonEvents(tx, stored);
    const followUp = await delegated.afterInsert?.(tx, stored);
    inserted.push(...stored);
    if (followUp !== undefined && followUp.events.length > 0) {
      assertFollowUps(def.name, board.id, followUp);
      const followed = await insertEvents(tx, {
        boardId: board.id,
        commandId,
        now,
        actor: eventActorFields(followUp.actor),
        events: followUp.events,
      });
      if (followUp.actor.type === 'anson') await markAnsonEvents(tx, followed);
      inserted.push(...followed);
    }
    notifications.push(...(delegated.run.notifications ?? []));
    control.push(...(delegated.run.control ?? []));
    audits.push(...auditRows(delegated.run));
  }
  for (const audit of audits) await writeAuditRow(tx, ctx, now, audit);
  await notifyBoard(tx, inserted, notifications, board?.id ?? lockedBoardId);
  await notifyControl(tx, control);

  const outcome: CommandOutcome<unknown> =
    proposalId === null
      ? { status: 'applied', value: run.value, eventIds: inserted.map((e) => e.id) }
      : { status: 'proposed', proposalId };
  return ok(outcome);
}

/**
 * The only write path for board data (design 4.2). Validates, loads the board context under the
 * per-board lock, checks permission and version, runs the command, and writes its events, audit
 * row and notification in one transaction. Expected failures are error Results; an unexpected
 * exception rolls back and returns `internal` with the request id and nothing else.
 *
 * Pass `registry` to run against a registry other than the production one (tests).
 */
export async function executeCommand(
  name: string,
  rawInput: unknown,
  ctx: CommandContext,
  registry: CommandRegistry = commandRegistry,
): Promise<CommandResult> {
  try {
    const def = registry.get(name);
    if (def === undefined) throw new Error(`Unknown command ${name}`);
    // An approval is made inside `proposal.accept`, after it has locked the proposal and seen it
    // pending on this board (design 4.2). No caller passes one in, whoever the actor is: a caller
    // bug, refused before anything runs.
    if (ctx.onBehalfOf !== undefined) {
      return err(commandError('forbidden', 'A command cannot carry an approval.'));
    }
    // Every Anson attempt counts against the write limits, whatever its outcome (design 7.6):
    // before validation, so an invalid or rejected call is counted too.
    const charged = chargeWriteAttempt(ctx);
    if (!charged.ok) return err(scrubError(charged.error));
    const input = validate(def, rawInput, ctx);
    if (!input.ok) return input;
    const hidden = await precheckMembership(def, ctx);
    if (hidden !== null) return hidden;
    const commandId = randomUUID();
    const result = await withTx(ctx.pool, (tx) =>
      transaction(tx, def, input.value, ctx, commandId, registry),
    );
    // Whatever a command returned, an error leaves with only the fields a client may see.
    return result.ok ? result : err(scrubError(result.error));
  } catch (e) {
    try {
      ctx.logError?.(e);
    } catch {
      // A failing logger must not turn the Result into a rejected promise.
    }
    return err(commandError('internal', `Internal error. Request id: ${ctx.requestId}`));
  }
}
