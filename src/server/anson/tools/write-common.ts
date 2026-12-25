/**
 * What every write tool of Anson shares (design 7.4, 7.6; REQ-TOOL-01, REQ-TOOL-04, REQ-CMD-08):
 * the checks before a call (the run is alive, the task may call the tool and may make this call),
 * the lookups that turn the names a model uses (item keys, sprint, member and column names) into
 * ids, the one place that calls `executeCommand`, and the mapping of what comes back to the value
 * the model sees.
 *
 * - **The board is the run's.** No tool takes a board; every lookup is scoped by `ctx.boardId` and
 *   the command runs with `ctx.boardKey`, both fixed by the loop. A key, name or id of another board
 *   finds nothing, so it is `not_found`, never a write.
 * - **The approval quote.** The model's `confirmsUserRequest` is a quote it claims to take from the
 *   user's message. It is given to `ctx.commandContext`, which puts it on the actor of this one call
 *   next to the stored user message the loop loaded; `approval.ts` checks it and a failed check only
 *   makes a proposal. Nothing else a model sends reaches the actor: the handlers copy named fields.
 * - **Results.** `applied` (with the new version and the ids the model needs), `proposed` (nothing
 *   changed yet: a person decides) or an error with a code and a fixed sentence. A command error
 *   keeps its code and its message (fixed text of the command layer, cleaned) and, for a version
 *   conflict, the current version; the internal error carries no request id or detail.
 *
 * Nothing here logs. Arguments and results are never written to a log at any level.
 */
import type { CommandError, FieldError } from '../../../shared/errors.js';
import { err, ok } from '../../../shared/result.js';
import type { Result } from '../../../shared/result.js';
import { poolQueryable } from '../../commands/context.js';
import type { Queryable } from '../../commands/context.js';
import { executeCommand } from '../../commands/pipeline.js';
import type { CommandResult } from '../../commands/types.js';
import type { ToolContext, ToolOutcome } from '../run-types.js';
import { systemText } from './exec.js';
import { limitOf, refusalOf, taskMayCall } from './task-limits.js';
import type { WriteToolName } from './task-limits.js';

// ---------------------------------------------------------------------------------------------
// Values the model sees
// ---------------------------------------------------------------------------------------------

/** An error the model sees: a code, one fixed sentence and a few safe extras. */
export function fail(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): ToolOutcome {
  return {
    value: { error: code, message: systemText(cleanMessage(message)), ...extra },
    isError: true,
    summary: code,
  };
}

/** Control characters and angle brackets out, and at most 300 characters: the text is the command
 * layer's own, and this keeps a future change from putting a tag or a long text in front of the
 * model as system text. */
function cleanMessage(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\u0000-\u001f\u007f<>]/g, ' ').slice(0, 300);
}

const INTERNAL_MESSAGE = 'The write failed. Do not retry it; tell the user it could not be done.';

/** What the model is told to do next, by code (added to the command's own sentence). */
const NEXT_STEP: Readonly<Partial<Record<string, string>>> = {
  version_conflict:
    'Read the item again and retry with its current version, if it is still needed.',
  rate_limited: 'Stop writing and tell the user what is left to do.',
  budget_exceeded: 'Stop and tell the user what is left to do.',
  paused: 'Stop writing; Anson is paused on this board.',
  autonomy_blocked: 'Do not retry; tell the user a person has to do this.',
  forbidden: 'Do not retry; tell the user a person has to do this.',
};

/** The tool-argument name of a command input path, so the model can find the field it set. */
const FIELD_NAMES: Readonly<Record<string, string>> = {
  itemId: 'key',
  parentId: 'parentKey',
  columnId: 'column',
  assigneeId: 'assignee',
  sprintId: 'sprint',
  userId: 'member',
  fromItemId: 'from',
  toItemId: 'to',
  afterItemId: 'after',
  beforeItemId: 'before',
};

const SAFE_PATH = /^[A-Za-z0-9_.[\]]{1,80}$/;
const SAFE_FIELD_MESSAGE = /^[\p{L}\p{N} .,'()=:/+<>-]{1,200}$/u;
const MAX_FIELDS = 10;

/** "has >=1 characters" as words, and no angle bracket left (a tag cannot be built from it). */
function plainComparison(message: string): string {
  return message.replace(/>=/g, 'at least ').replace(/<=/g, 'at most ').replace(/[<>]/g, ' ');
}

function modelPath(path: string): string {
  return path
    .split('.')
    .filter((part, i) => !(i === 0 && (part === 'changes' || part === 'position')))
    .map((part) => FIELD_NAMES[part] ?? part)
    .join('.');
}

function fieldsOf(fields: readonly FieldError[] | undefined): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  for (const f of fields ?? []) {
    if (out.length >= MAX_FIELDS) break;
    if (!SAFE_PATH.test(f.path)) continue;
    const message = SAFE_FIELD_MESSAGE.test(f.message) ? plainComparison(f.message) : 'invalid';
    out.push({ path: modelPath(f.path), message });
  }
  return out;
}

function versionOfCurrent(current: unknown): number | undefined {
  if (typeof current !== 'object' || current === null) return undefined;
  const version = (current as { version?: unknown }).version;
  return typeof version === 'number' && Number.isInteger(version) ? version : undefined;
}

/** A command error as the model sees it. */
export function errorOutcome(error: CommandError): ToolOutcome {
  if (error.code === 'internal') return fail('internal', INTERNAL_MESSAGE);
  const next = NEXT_STEP[error.code];
  const message = next === undefined ? error.message : `${error.message} ${next}`;
  const extra: Record<string, unknown> = {};
  const fields = fieldsOf(error.fields);
  if (fields.length > 0) {
    extra.fields = fields.map((f) => ({
      path: systemText(f.path),
      message: systemText(f.message),
    }));
  }
  const currentVersion = versionOfCurrent(error.current);
  if (currentVersion !== undefined) extra.currentVersion = currentVersion;
  if (typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs)) {
    extra.retryAfterMs = Math.max(0, Math.round(error.retryAfterMs));
  }
  const outcome = fail(error.code, message, extra);
  return error.code === 'rate_limited' ? { ...outcome, rateLimited: true } : outcome;
}

const PROPOSED_MESSAGE =
  'Nothing was changed yet: this is a proposal that a person has to approve. Tell the user it is waiting for their approval; do not make the same change again.';

/** What the model sees for the outcome of `executeCommand`. */
export function outcomeOf(
  result: CommandResult,
  describe: (value: unknown) => Record<string, unknown>,
): ToolOutcome {
  if (!result.ok) return errorOutcome(result.error);
  const outcome = result.value;
  if (outcome.status === 'proposed') {
    return {
      value: {
        status: 'proposed',
        proposalId: outcome.proposalId,
        message: systemText(PROPOSED_MESSAGE),
      },
      proposalId: outcome.proposalId,
      summary: 'proposed',
    };
  }
  const changed = outcome.eventIds.length > 0;
  return {
    value: { status: 'applied', changed, ...describe(outcome.value) },
    wrote: changed ? 1 : 0,
    summary: 'applied',
  };
}

// ---------------------------------------------------------------------------------------------
// Reading a command's value
// ---------------------------------------------------------------------------------------------

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The named fields of a command's value that are numbers, uuids or short tokens, as they are. */
export function pick(value: unknown, names: readonly string[]): Record<string, unknown> {
  const from = record(value);
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const v = from[name];
    if (typeof v === 'number' && Number.isFinite(v)) out[name] = v;
    else if (typeof v === 'string' && v.length <= 64) out[name] = v;
    else if (v === null) out[name] = null;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Lookups on the run's board
// ---------------------------------------------------------------------------------------------

/** A name that no row has, or a missing key, answered the same way for every board. */
type Found<T> = Result<T, ToolOutcome>;

export interface ItemRow {
  id: string;
  key: string;
  criteria: { id: string; text: string; done: boolean }[];
}

/** Items found by `BoardLookup.items`: every key asked for is in it. */
export class ItemSet {
  constructor(private readonly rows: ReadonlyMap<string, ItemRow>) {}

  /** The row of a key that was asked for; asking for another key is a bug. */
  row(key: string): ItemRow {
    const row = this.rows.get(key);
    if (row === undefined) throw new Error('an item that was not looked up');
    return row;
  }
}

interface NamedRow {
  id: string;
  name: string;
}

/**
 * Looks up the rows a write names, always on the run's board (`ctx.boardId`). A reader of the
 * runtime pool: nothing here writes.
 */
export class BoardLookup {
  private readonly db: Queryable;

  constructor(private readonly ctx: Pick<ToolContext, 'pool' | 'boardId'>) {
    this.db = poolQueryable(ctx.pool);
  }

  /** The items with these keys; every key must be an item of this board. */
  async items(keys: readonly string[]): Promise<Found<ItemSet>> {
    const wanted = [...new Set(keys)];
    const found = new Map<string, ItemRow>();
    if (wanted.length > 0) {
      const rows = await this.db.query<{ id: string; key: string; criteria: unknown }>(
        'SELECT id, key, criteria FROM items WHERE board_id = $1 AND key = ANY($2::text[])',
        [this.ctx.boardId, wanted],
      );
      for (const r of rows)
        found.set(r.key, { id: r.id, key: r.key, criteria: criteriaOf(r.criteria) });
    }
    const missing = wanted.find((k) => !found.has(k));
    if (missing !== undefined) {
      return err(
        fail('not_found', 'No item with that key exists on this board.', { key: missing }),
      );
    }
    return ok(new ItemSet(found));
  }

  /** One item of this board by key. */
  async item(key: string): Promise<Found<ItemRow>> {
    const items = await this.items([key]);
    return items.ok ? ok(items.value.row(key)) : items;
  }

  /** The sprint with this name: not archived, case ignored, and only one may have it. */
  sprint(name: string): Promise<Found<string>> {
    return this.byName('sprints', name, 'sprint');
  }

  /** The column with this name: not archived, case ignored, and only one may have it. */
  column(name: string): Promise<Found<string>> {
    return this.byName('columns', name, 'column');
  }

  private async byName(
    table: 'sprints' | 'columns',
    name: string,
    noun: string,
  ): Promise<Found<string>> {
    // The table is one of two literals, never text from a model.
    const rows = await this.db.query<NamedRow>(
      `SELECT id, name FROM ${table}
        WHERE board_id = $1 AND archived_at IS NULL AND lower(name) = lower($2) LIMIT 5`,
      [this.ctx.boardId, name],
    );
    const exact = rows.filter((r) => r.name === name);
    const pickFrom = rows.length <= 1 ? rows : exact;
    const only = pickFrom.length === 1 ? pickFrom[0] : undefined;
    if (only !== undefined) return ok(only.id);
    if (rows.length === 0) {
      return err(fail('not_found', `No ${noun} with that name exists on this board.`));
    }
    return err(
      fail('ambiguous', `More than one ${noun} has that name. Ask the user which one they mean.`),
    );
  }

  /**
   * The person with this display name, username or @username who is an active human member of this
   * board and can hold the role an assignment or a capacity needs (`owner` or `member`, the filter
   * of `item.assign` and `sprint.setCapacity`), so a Viewer of the same name is nobody and does not
   * make the name ambiguous. A person of another board, a removed member, a Viewer, Anson and a name
   * nobody has all answer the same `not_found`.
   */
  async member(name: string): Promise<Found<string>> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT u.id FROM board_members m JOIN users u ON u.id = m.user_id
        WHERE m.board_id = $1 AND m.removed_at IS NULL AND m.role IN ('owner', 'member')
          AND u.kind = 'human' AND u.is_active
          AND (lower(u.display_name) = lower($2) OR lower(u.username) = lower($2)
               OR '@' || lower(u.username) = lower($2))
        LIMIT 5`,
      [this.ctx.boardId, name],
    );
    const ids = [...new Set(rows.map((r) => r.id))];
    const only = ids.length === 1 ? ids[0] : undefined;
    if (only !== undefined) return ok(only);
    if (ids.length === 0) {
      return err(fail('not_found', 'No member of this board has that name.'));
    }
    return err(
      fail('ambiguous', 'More than one member has that name. Ask the user which one they mean.'),
    );
  }

  /** The one live link between two items of this board (either direction), of this type if given. */
  async link(fromId: string, toId: string, type: string | undefined): Promise<Found<string>> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM item_links
        WHERE board_id = $1 AND removed_at IS NULL
          AND ((from_item_id = $2 AND to_item_id = $3) OR (from_item_id = $3 AND to_item_id = $2))
          AND ($4::text IS NULL OR type = $4)
        LIMIT 5`,
      [this.ctx.boardId, fromId, toId, type ?? null],
    );
    const only = rows.length === 1 ? rows[0] : undefined;
    if (only !== undefined) return ok(only.id);
    if (rows.length === 0) return err(fail('not_found', 'These items have no such link.'));
    return err(fail('ambiguous', 'These items have several links. Say which type to remove.'));
  }

  /** How many items this run has created or proposed (a draft run may create one). */
  async createdByRun(runId: string): Promise<number> {
    const rows = await this.db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM events WHERE board_id = $1 AND run_id = $2 AND type = 'item.created')::int
            + (SELECT count(*) FROM proposals
                WHERE board_id = $1 AND run_id = $2 AND command_name = 'item.create')::int AS n`,
      [this.ctx.boardId, runId],
    );
    return rows[0]?.n ?? 0;
  }
}

function criteriaOf(value: unknown): ItemRow['criteria'] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).flatMap((c) => {
    const r = record(c);
    return typeof r.id === 'string' && typeof r.text === 'string'
      ? [{ id: r.id, text: r.text, done: r.done === true }]
      : [];
  });
}

// ---------------------------------------------------------------------------------------------
// Making a write
// ---------------------------------------------------------------------------------------------

/** What `write` needs of a call: the tool, the command, its input and the model's reason and quote. */
export interface WriteCall {
  command: string;
  input: unknown;
  reason: string;
  /** The model's quote (`confirmsUserRequest`), only on tools that take one. */
  quote?: string | undefined;
  describe: (value: unknown) => Record<string, unknown>;
}

/**
 * The one call to `executeCommand` of the write tools: Anson is the actor, with this run's id and
 * trigger (`ctx.commandContext`, built by the loop), the model's reason and the quote it offers. The
 * pipeline does the rest: write limits, run budget, autonomy, version check, events and audit.
 */
export async function write(ctx: ToolContext, call: WriteCall): Promise<ToolOutcome> {
  const context = ctx.commandContext({
    reason: call.reason,
    ...(call.quote === undefined ? {} : { confirmsUserRequest: call.quote }),
  });
  const result = await executeCommand(call.command, call.input, context);
  return outcomeOf(result, call.describe);
}

/**
 * Checks before a write: the run was not cancelled, the task may call the tool, and the task's
 * limit for it allows these arguments (and, for `maxCreates`, the run has not made its item yet).
 * Returns the outcome to send back when the call must not run.
 */
export async function precheck(
  ctx: ToolContext,
  tool: WriteToolName,
  args: Readonly<Record<string, unknown>>,
  lookup: BoardLookup,
): Promise<ToolOutcome | undefined> {
  if (ctx.signal.aborted) return fail('cancelled', 'The run was cancelled.');
  if (!taskMayCall(ctx.taskName, tool)) {
    return fail('not_allowed', 'This task may not use this tool.');
  }
  const limit = limitOf(ctx.taskName, tool);
  const refusal = refusalOf(limit, args);
  if (refusal !== null) return fail('not_allowed', refusal);
  if (limit?.maxCreates !== undefined) {
    const made = await lookup.createdByRun(ctx.runId);
    if (made >= limit.maxCreates) {
      return fail(
        'not_allowed',
        `This task may create at most ${limit.maxCreates} item per run, and it has done so.`,
      );
    }
  }
  return undefined;
}

/** A model-supplied argument object, without the fields the handlers never forward. */
export function defined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}
