import { ANSON_USER_ID } from '../../shared/anson.js';
import type { Tx } from '../db/tx.js';
import type {
  Actor,
  BoardNotification,
  ControlNotification,
  FollowUpEvents,
  NewEvent,
  OnBehalfOf,
} from './types.js';

/** The `events` columns that come from who acted, not from the command. */
export interface EventActorFields {
  actorType: 'user' | 'anson' | 'system';
  actorId: string | null;
  approvedBy: string | null;
  triggerType: 'request' | 'schedule' | 'event' | 'manual' | null;
  triggerRef: string | null;
  reason: string | null;
  runId: string | null;
}

export const MAX_REASON_LENGTH = 200;

/**
 * Maps the actor to the event columns and enforces the rules the schema cannot (P2-04 review):
 * - `anson`: `actor_id` is always Anson's user id; trigger, run id and a 1 to 200 character reason
 *   are required.
 * - `user`: never Anson's id; trigger is `manual`; no reason and no run id.
 * - `system`: no `actor_id`; the job name is the trigger reference; no reason, no run id.
 * A violation is a bug in the caller, so it throws (the transaction rolls back).
 */
export function eventActorFields(actor: Actor, onBehalfOf?: OnBehalfOf): EventActorFields {
  const approvedBy = onBehalfOf?.approvedBy ?? null;
  switch (actor.type) {
    case 'user':
      if (actor.userId === ANSON_USER_ID) throw new Error('a user actor cannot use Anson’s id');
      if (onBehalfOf !== undefined) throw new Error('onBehalfOf is for Anson and system actors');
      return {
        actorType: 'user',
        actorId: actor.userId,
        approvedBy: null,
        triggerType: 'manual',
        triggerRef: null,
        reason: null,
        runId: null,
      };
    case 'anson': {
      const reason = actor.reason?.trim() ?? '';
      if (reason.length < 1 || reason.length > MAX_REASON_LENGTH) {
        throw new Error('an Anson event needs a reason of 1 to 200 characters');
      }
      if (actor.runId === '' || actor.trigger.ref === '') {
        throw new Error('an Anson event needs a run id and a trigger reference');
      }
      return {
        actorType: 'anson',
        actorId: ANSON_USER_ID,
        approvedBy,
        triggerType: actor.trigger.type,
        triggerRef: actor.trigger.ref,
        reason,
        runId: actor.runId,
      };
    }
    case 'system':
      return {
        actorType: 'system',
        actorId: null,
        approvedBy,
        triggerType: null,
        triggerRef: actor.job,
        reason: null,
        runId: null,
      };
  }
}

export interface InsertedEvent {
  id: number;
  type: string;
  entityType: string;
  entityId: string | null;
  itemId: string | null;
  boardId: string;
}

export interface InsertEventsParams {
  /** The board of every event that does not name its own (`new_board` commands name theirs). */
  boardId: string | null;
  commandId: string;
  now: Date;
  actor: EventActorFields;
  events: readonly NewEvent[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An enum-like code such as `went_well`: lower-case words and underscores, short. */
const CODE = /^[a-z]+(_[a-z]+)*$/;

/** Entity types whose events hold ids and counts only (design 4.4, AGENTS.md privacy rules; memory
 * events too, P3-18: the note lives in `anson_memory` only). Other
 * entity types keep their before and after values: item and comment events need them for undo. */
const IDS_AND_COUNTS_ONLY: ReadonlySet<string> = new Set(['retro', 'memory']);

/**
 * Rejects free text in a payload: a string must be a uuid or an enum-like code of at most 32
 * characters; numbers, booleans and null pass; arrays and objects are checked inside. A single
 * lower-case word still passes, so this is a backstop for bugs, not a proof (a command must not
 * put text there). It throws: a violation is a bug in the command.
 */
export function assertIdsAndCounts(value: unknown, path = 'payload'): void {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (UUID.test(value) || (value.length <= 32 && CODE.test(value))) return;
    throw new Error(`${path}: free text is not allowed in this event`);
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertIdsAndCounts(v, `${path}[${i}]`));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertIdsAndCounts(v, `${path}.${k}`);
    return;
  }
  throw new Error(`${path}: unsupported value`);
}

/** Inserts the events of one command in order, so their ids ascend in the order given. An item
 * event with no `itemId` takes its `entityId`, and a sprint event likewise, so metrics and
 * `last_anson_event_id` never miss it. */
export async function insertEvents(tx: Tx, p: InsertEventsParams): Promise<InsertedEvent[]> {
  const out: InsertedEvent[] = [];
  for (const ev of p.events) {
    const boardId = ev.boardId ?? p.boardId;
    if (boardId === null) throw new Error(`event ${ev.type}: no board id`);
    if (ev.boardId !== undefined && p.boardId !== null && ev.boardId !== p.boardId) {
      throw new Error(`event ${ev.type}: names another board`);
    }
    if (IDS_AND_COUNTS_ONLY.has(ev.entityType)) assertIdsAndCounts(ev.payload ?? {});
    const itemId = ev.itemId ?? (ev.entityType === 'item' ? (ev.entityId ?? null) : null);
    const sprintId = ev.sprintId ?? (ev.entityType === 'sprint' ? (ev.entityId ?? null) : null);
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO events (board_id, occurred_at, entity_type, entity_id, item_id, sprint_id,
         entity_version, type, actor_type, actor_id, approved_by, trigger_type, trigger_ref,
         reason, run_id, command_id, undo_of, undoable, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
         $19::jsonb)
       RETURNING id::text AS id`,
      [
        boardId,
        p.now,
        ev.entityType,
        ev.entityId ?? null,
        itemId,
        sprintId,
        ev.entityVersion ?? null,
        ev.type,
        p.actor.actorType,
        p.actor.actorId,
        p.actor.approvedBy,
        p.actor.triggerType,
        p.actor.triggerRef,
        p.actor.reason,
        p.actor.runId,
        p.commandId,
        ev.undoOf ?? null,
        ev.undoable,
        JSON.stringify(ev.payload ?? {}),
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('event insert returned no row');
    out.push({
      id: Number(id),
      type: ev.type,
      entityType: ev.entityType,
      entityId: ev.entityId ?? null,
      itemId,
      boardId,
    });
  }
  return out;
}

/** Points `items.last_anson_event_id` at the newest Anson event of each touched item. Neither the
 * version nor `updated_at` changes: this is bookkeeping, not an edit. */
export async function markAnsonEvents(tx: Tx, inserted: readonly InsertedEvent[]): Promise<void> {
  const latest = new Map<string, InsertedEvent>();
  for (const ev of inserted) {
    if (ev.itemId !== null) latest.set(`${ev.boardId}/${ev.itemId}`, ev);
  }
  for (const ev of latest.values()) {
    await tx.query('UPDATE items SET last_anson_event_id = $1 WHERE board_id = $2 AND id = $3', [
      ev.id,
      ev.boardId,
      ev.itemId,
    ]);
  }
}

/** The commands that may return `CommandRun.written` (events they inserted themselves). `undo.run`
 * does, so each reversal is visible to the guards of the next one; no other command may. */
export const WRITES_OWN_EVENTS: ReadonlySet<string> = new Set(['undo.run']);

/** Checks a run's `written` events before the pipeline trusts them: only a command on the list
 * above may return any, and every one must belong to the command's board (a notification is sent
 * for each, so a made-up or foreign id must never get through). A violation is a bug: it throws and
 * the transaction rolls back. */
export function assertWritten(
  commandName: string,
  boardId: string | null,
  written: readonly InsertedEvent[],
): void {
  if (written.length === 0) return;
  if (!WRITES_OWN_EVENTS.has(commandName)) {
    throw new Error(`${commandName}: this command may not return written events`);
  }
  if (boardId === null || written.some((w) => w.boardId !== boardId)) {
    throw new Error(`${commandName}: a written event does not belong to the command's board`);
  }
}

/** The commands whose delegated run may return follow-up events (`FollowUpEvents`): the decision of
 * a proposal announces what it set in motion (P3-19: the end of drafting warm-up). */
export const WRITES_FOLLOW_UPS: ReadonlySet<string> = new Set(['proposal.accept']);
/** The event types a follow-up may be (not undoable: nothing reverses them). */
export const FOLLOW_UP_EVENT_TYPES: ReadonlySet<string> = new Set(['board.autonomyLevelSet']);

/**
 * Checks follow-up events before the pipeline inserts them, like `assertWritten` for `written`:
 * only a command on the list above may return any; the actor is Anson or the system, never a user;
 * every event is a `board` event about this board, of an allow-listed type and not undoable (`entityId` is the board id, a named `boardId`
 * is this board) and its payload holds ids, enums and counts only. A violation is a bug: it
 * throws and the transaction rolls back.
 */
export function assertFollowUps(
  commandName: string,
  boardId: string,
  followUp: FollowUpEvents,
): void {
  if (followUp.events.length === 0) return;
  if (!WRITES_FOLLOW_UPS.has(commandName)) {
    throw new Error(`${commandName}: this command may not return follow-up events`);
  }
  if (followUp.actor.type !== 'anson' && followUp.actor.type !== 'system') {
    throw new Error(`${commandName}: follow-up events are written by Anson or the system`);
  }
  for (const ev of followUp.events) {
    if (ev.entityType !== 'board' || ev.entityId !== boardId) {
      throw new Error(`${commandName}: a follow-up event must be a board event of this board`);
    }
    if (!FOLLOW_UP_EVENT_TYPES.has(ev.type) || ev.undoable) {
      throw new Error(`${commandName}: ${ev.type} is not an allowed follow-up event`);
    }
    if (ev.boardId !== undefined && ev.boardId !== boardId) {
      throw new Error(`${commandName}: a follow-up event names another board`);
    }
    assertIdsAndCounts(ev.payload ?? {});
  }
}

export const BOARD_CHANNEL = 'anson_board';
/** Closes a user's live streams at once (design 4.5): payload `{userId, boardId?}`, ids only. */
export const CONTROL_CHANNEL = 'anson_control';

/** Queues control messages. Like `notifyBoard`, `pg_notify` inside a transaction is delivered only
 * on commit and dropped on rollback. */
export async function notifyControl(
  tx: Tx,
  messages: readonly ControlNotification[],
): Promise<void> {
  for (const message of messages) {
    await tx.query('SELECT pg_notify($1, $2)', [CONTROL_CHANNEL, JSON.stringify(message)]);
  }
}

/** Queues the live notifications. `pg_notify` inside a transaction is delivered only on commit
 * (design 4.2 step 4), and a rollback drops it. */
export async function notifyBoard(
  tx: Tx,
  inserted: readonly InsertedEvent[],
  extras: readonly BoardNotification[],
  boardId: string | null,
): Promise<void> {
  for (const ev of inserted) {
    await tx.query('SELECT pg_notify($1, $2)', [
      BOARD_CHANNEL,
      JSON.stringify({
        boardId: ev.boardId,
        eventId: ev.id,
        type: ev.type,
        entityType: ev.entityType,
        entityId: ev.entityId,
      }),
    ]);
  }
  for (const extra of extras) {
    if (boardId === null) throw new Error('a notification needs a board');
    await tx.query('SELECT pg_notify($1, $2)', [
      BOARD_CHANNEL,
      JSON.stringify({ boardId, ...extra }),
    ]);
  }
}
