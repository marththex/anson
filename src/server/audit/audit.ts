import { z } from 'zod';
import type { Clock } from '../../shared/clock.js';
import type { Tx } from '../db/tx.js';
import { AUDIT_DEFINITIONS, AUDIT_TARGET_ID_KEYS } from './schemas.js';
import type { AuditAction, AuditDetails, AuditTargetType } from './schemas.js';

export { AUDIT_ACTIONS, AUDIT_DEFINITIONS, AUDIT_TARGET_TYPES } from './schemas.js';
export type { AuditAction, AuditDetails, AuditTargetType, NewAudit } from './schemas.js';

/** Who did it, where, and to what. All ids; free text has no place here. */
export interface AuditContext {
  /** The acting user. Null only for the system actor or no actor (see `AuditActorRule`). */
  actorId: string | null;
  /** Optional: taken from `details.boardId` when the action has one, and must match it. */
  boardId?: string | null;
  /** Optional: taken from the details id for the action's target type, and must match it. */
  targetId?: string | null;
  /** Source of `occurred_at`; the database clock when omitted. */
  clock?: Clock;
}

export interface AuditRow {
  id: string;
  boardId: string | null;
  actorId: string | null;
  action: AuditAction;
  targetType: AuditTargetType;
  targetId: string | null;
  details: Record<string, unknown>;
  occurredAt: Date;
}

interface AuditDbRow {
  id: string;
  board_id: string | null;
  actor_id: string | null;
  action: AuditAction;
  target_type: AuditTargetType;
  target_id: string | null;
  details: Record<string, unknown>;
  occurred_at: Date;
}

const ctxSchema = z.strictObject({
  actorId: z.uuid().nullable(),
  boardId: z.uuid().nullish(),
  targetId: z.uuid().nullish(),
});

/** A bug in the caller (bad details, ids that disagree, an actor the action forbids). */
export class AuditError extends Error {
  constructor(action: string, reason: string) {
    super(`writeAudit(${action}): ${reason}`);
    this.name = 'AuditError';
  }
}

function describe(issues: readonly z.core.$ZodIssue[]): string {
  // Paths and issue codes only: an issue message can echo the rejected value.
  return issues.map((i) => `${i.path.map(String).join('.') || '<root>'} (${i.code})`).join(', ');
}

function idIn(details: Record<string, unknown>, key: string | undefined): string | null {
  const value = key === undefined ? undefined : details[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Inserts one `audit_log` row inside the caller's transaction, so it commits or rolls back with
 * the change it records. Invalid input is a programming bug, so it throws `AuditError` (the
 * enclosing `withTx` then rolls the whole change back, and a change can never commit without its
 * audit row). The checks, all before any query: `details` against the action's strict schema
 * (unknown keys, free text and wrong types fail), the ids in `ctx` against the ids in `details`,
 * and the actor rule of the action. The message holds paths and issue codes, never values.
 */
export async function writeAudit<A extends AuditAction>(
  tx: Tx,
  action: A,
  ctx: AuditContext,
  details: AuditDetails<A>,
): Promise<AuditRow> {
  // A JS caller (or a stale string) can pass an action the types forbid.
  const definition: (typeof AUDIT_DEFINITIONS)[AuditAction] | undefined = Object.hasOwn(
    AUDIT_DEFINITIONS,
    action,
  )
    ? AUDIT_DEFINITIONS[action]
    : undefined;
  if (definition === undefined) throw new AuditError(String(action), 'unknown action');
  const parsedCtx = ctxSchema.safeParse({
    actorId: ctx.actorId,
    boardId: ctx.boardId,
    targetId: ctx.targetId,
  });
  if (!parsedCtx.success) {
    throw new AuditError(action, `invalid context: ${describe(parsedCtx.error.issues)}`);
  }
  const parsed = definition.details.safeParse(details);
  if (!parsed.success) {
    throw new AuditError(action, `invalid details: ${describe(parsed.error.issues)}`);
  }
  const data: Record<string, unknown> = parsed.data;

  // The actor rule.
  if (definition.actor === 'required' && ctx.actorId === null) {
    throw new AuditError(action, 'an actor is required');
  }
  if (definition.actor === 'none' && ctx.actorId !== null) {
    throw new AuditError(action, 'this action has no actor');
  }
  if (definition.actor === 'system_ok' && (data.bySystem === true) !== (ctx.actorId === null)) {
    throw new AuditError(action, 'bySystem must be true exactly when there is no actor');
  }

  // Ids in ctx and details must agree; either one may supply the value.
  const boardId = 'boardId' in data ? idIn(data, 'boardId') : null;
  if (ctx.boardId != null && ctx.boardId !== boardId) {
    throw new AuditError(action, 'ctx.boardId does not match the details');
  }
  const targetKey = AUDIT_TARGET_ID_KEYS[definition.targetType];
  const detailsTarget = idIn(data, targetKey);
  if (ctx.targetId != null && detailsTarget !== null && ctx.targetId !== detailsTarget) {
    throw new AuditError(action, 'ctx.targetId does not match the details');
  }
  const targetId = ctx.targetId ?? detailsTarget;

  const rows = await tx.query<AuditDbRow>(
    `INSERT INTO audit_log (board_id, actor_id, action, target_type, target_id, details, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, COALESCE($7::timestamptz, now()))
     RETURNING id::text AS id, board_id, actor_id, action, target_type, target_id, details, occurred_at`,
    [
      boardId,
      ctx.actorId,
      action,
      definition.targetType,
      targetId,
      JSON.stringify(parsed.data),
      ctx.clock?.now().toISOString() ?? null,
    ],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('writeAudit: insert returned no row');
  return {
    id: row.id,
    boardId: row.board_id,
    actorId: row.actor_id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    details: row.details,
    occurredAt: row.occurred_at,
  };
}
