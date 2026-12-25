import {
  MEMORY_MAX_ACTIVE,
  memoryForgetInput,
  memoryRememberInput,
} from '../../shared/commands/memory.js';
import type { MemoryKindName, MemorySource } from '../../shared/commands/memory.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { isOnBehalfOf } from './on-behalf-of.js';
import type { RunContext } from './types.js';

/**
 * Anson's memory (design 4.3, 8.1, REQ-TOOL-09, REQ-BRD-07): short team notes that later runs read
 * as quoted data. Two commands, `memory.remember` and `memory.forget`, both for a Member or Owner
 * and both open to Anson, whose calls can never apply by themselves:
 *
 * - A person's call applies at once; the entry's `source` is `human` and it has no approver.
 * - Anson's call is always a proposal, in both modes and whatever the matrix says: the action type
 *   is `remember`, which the autonomy settings refuse to set to `auto` (shared/autonomy.ts, the
 *   database check, the command), which the resolver reads as `ask` even from a tampered row,
 *   and which no approval quote can confirm (autonomy.ts). On top of that, `run` itself refuses an
 *   Anson call that does not carry a person's approval (`writerOf`), so a mistake in any earlier
 *   layer still cannot write memory. A proposal that a person accepts applies as source `anson`,
 *   `approved_by` that person and `source_run_id` the run that proposed it.
 * - `forget` archives the entry (`archived_at`): the runtime role cannot delete.
 *
 * The cap of 50 active entries and the duplicate check are made in `load`, which runs under the
 * per-board lock for every caller, so two calls at 49 cannot both pass. They run again on the
 * approved path (`proposal.accept` calls `load` of the stored command), so a proposal accepted at
 * the cap fails with `invalid_state` and stays pending (a batch reports it as `failure`).
 *
 * Events carry ids, enums and a count, never the text: `anson_memory` is the only place the text
 * lives (besides the proposal that asked for it), and the undo needs only the entry id.
 */

/** An entry row as the memory commands see it (locked by `load`). */
export interface MemoryRecord {
  id: string;
  kind: MemoryKindName;
  text: string;
  source: MemorySource;
  archived: boolean;
  version: number;
}

interface MemorySqlRow {
  id: string;
  kind: MemoryKindName;
  text: string;
  source: MemorySource;
  archived: boolean;
  version: number;
}

/** Locks (`FOR NO KEY UPDATE`) one entry of this board. An id of another board is simply absent. */
export async function loadMemoryEntry(
  tx: Tx,
  boardId: string,
  memoryId: string,
): Promise<MemoryRecord | null> {
  const rows = await tx.query<MemorySqlRow>(
    `SELECT id, kind, text, source, archived_at IS NOT NULL AS archived, version
       FROM anson_memory WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    [boardId, memoryId],
  );
  return rows[0] ?? null;
}

/** The number of active (not forgotten) entries. Call it only with the board lock held. */
export async function activeMemoryCount(tx: Tx, boardId: string): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM anson_memory WHERE board_id = $1 AND archived_at IS NULL`,
    [boardId],
  );
  return rows[0]?.n ?? 0;
}

/** The texts of the `memory.remember` proposals that wait for a decision (at most 50 can: an Anson
 * call is refused when the board's notes and these reach the cap). The comparison with a new note
 * (`sameKey`: NFC and case) relies on these stored inputs being normalised already (whitespace
 * flattened, trimmed): the command pipeline parses an input with `MemoryText` before a proposal
 * stores it. A row stored by any other path would not be, and `sameKey` would miss a difference
 * in spacing. */
async function pendingRememberTexts(tx: Tx, boardId: string): Promise<string[]> {
  const rows = await tx.query<{ text: string | null }>(
    `SELECT input->>'text' AS text FROM proposals
      WHERE board_id = $1 AND status = 'pending' AND command_name = 'memory.remember'`,
    [boardId],
  );
  return rows.map((r) => r.text ?? '');
}

/** True when a proposal to forget this entry waits for a decision. */
async function pendingForgetExists(tx: Tx, boardId: string, memoryId: string): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM proposals
      WHERE board_id = $1 AND status = 'pending' AND command_name = 'memory.forget'
        AND input->>'memoryId' = $2 LIMIT 1`,
    [boardId, memoryId],
  );
  return rows.length > 0;
}

/** What makes two notes the same: the text in NFC with case folded (in JavaScript, because the
 * database's `lower()` leaves non-ASCII letters alone in the C locale). */
const sameKey = (text: string): string => text.normalize('NFC').toLowerCase();

/** The id of an active entry (other than `exceptId`) with the same text, or null. A board holds at
 * most 50 active entries, so they are all read and compared here. Call it with the board lock held. */
export async function activeDuplicate(
  tx: Tx,
  boardId: string,
  text: string,
  exceptId?: string,
): Promise<string | null> {
  const rows = await tx.query<{ id: string; text: string }>(
    `SELECT id, text FROM anson_memory WHERE board_id = $1 AND archived_at IS NULL LIMIT 200`,
    [boardId],
  );
  const key = sameKey(text);
  return rows.find((r) => r.id !== exceptId && sameKey(r.text) === key)?.id ?? null;
}

export const memoryFull = (withPending = false): Result<never> =>
  err(
    commandError(
      'invalid_state',
      withPending
        ? `Anson's memory is full (${MEMORY_MAX_ACTIVE} notes, counting the notes waiting for approval). Forget one first, or wait for a decision on a pending note.`
        : `Anson's memory is full (${MEMORY_MAX_ACTIVE} notes). Forget one first, then add this one.`,
    ),
  );

const alreadyRemembered = (): Result<never> =>
  err(commandError('invalid_state', 'This note is already in Anson memory.'));

const memoryNotFound = (): Result<never> =>
  err(commandError('not_found', 'Memory entry not found.'));

const alreadyForgotten = (): Result<never> =>
  err(commandError('invalid_state', 'This note was forgotten already.'));

/** What a memory write is recorded as. */
export interface MemoryWriter {
  source: MemorySource;
  /** The person who approved an Anson proposal; null for a person's own entry. */
  approvedBy: string | null;
  /** The run that proposed the entry; null for a person's own entry. */
  runId: string | null;
}

/**
 * Who a memory write is, or a refusal. A person writes as `human`. Anson writes only on the
 * approved path (`proposal.accept` made `onBehalfOf` after it locked the pending proposal); an
 * Anson call without one is refused here even though the autonomy step should have turned it into
 * a proposal (defence in depth: REQ-TOOL-09#1, a run that read untrusted text must never change
 * memory without a person). The system actor never writes memory.
 */
export function writerOf(ctx: RunContext): Result<MemoryWriter> {
  switch (ctx.actor.type) {
    case 'user':
      return ok({ source: 'human', approvedBy: null, runId: null });
    case 'anson':
      if (ctx.onBehalfOf === undefined || !isOnBehalfOf(ctx.onBehalfOf)) {
        return err(
          commandError(
            'forbidden',
            "A change to Anson's memory needs a person's approval. It was not applied.",
          ),
        );
      }
      return ok({ source: 'anson', approvedBy: ctx.onBehalfOf.approvedBy, runId: ctx.actor.runId });
    case 'system':
      return err(commandError('forbidden', 'The system cannot change Anson memory.'));
  }
}

interface RememberState {
  active: number;
}

/**
 * `memory.remember` (member; Anson only as a proposal): adds one entry, `{kind, text}` (text one
 * line of at most 500 characters, see `MemoryText`). The same note twice, ignoring case, is
 * `invalid_state`, and so is a 51st active entry (the message tells the person to forget one
 * first). The check is made in `load`, so it also stops Anson from proposing into a full memory
 * and fails an accept that arrives at the cap.
 *
 * Event `memory.added` (entity `memory`, version 1, undoable: the undo forgets the entry), with
 * `after.kind`, `after.source` and `extra.textLength` (code points), no text. The value is `{memoryId, version}`.
 * Autonomy: `remember` (always ask or never).
 */
export const memoryRemember = defineCommand({
  name: 'memory.remember',
  input: memoryRememberInput,
  minRole: 'member',
  ansonAllowed: true,
  actionTypes: () => ['remember'],
  // `kind` and `text` are edited together before an accept (both are needed to run).
  changeKeys: {
    fixed: [],
    groups: [{ name: 'kind and text', keys: ['kind', 'text'], required: true }],
  },
  preview: (input) =>
    fieldDiffs([
      ['kind', null, input.kind],
      ['text', null, input.text],
    ]),
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<RememberState>> {
    if ((await activeDuplicate(tx, ctx.board.id, input.text)) !== null) return alreadyRemembered();
    const active = await activeMemoryCount(tx, ctx.board.id);
    if (active >= MEMORY_MAX_ACTIVE) return memoryFull();
    // Anson's own call becomes a proposal: the notes already waiting count against the cap too, so
    // a run cannot bury the queue under more proposals than the board could ever take. A person's
    // call and the accept of a proposal are not asked this (an accept is checked against the notes
    // that exist when it runs).
    if (ctx.actor.type === 'anson' && ctx.onBehalfOf === undefined) {
      const waiting = await pendingRememberTexts(tx, ctx.board.id);
      const key = sameKey(input.text);
      if (waiting.some((t) => sameKey(t) === key)) {
        return err(commandError('invalid_state', 'This note is already waiting for approval.'));
      }
      if (active + waiting.length >= MEMORY_MAX_ACTIVE) return memoryFull(true);
    }
    return ok({ active });
  },
  async run(tx, ctx, input) {
    const writer = writerOf(ctx);
    if (!writer.ok) return writer;
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO anson_memory (board_id, kind, text, source, approved_by, source_run_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        ctx.board.id,
        input.kind,
        input.text,
        writer.value.source,
        writer.value.approvedBy,
        writer.value.runId,
        ctx.now,
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('memory insert returned no row');
    return ok({
      value: { memoryId: id, version: 1 },
      events: [
        {
          entityType: 'memory',
          entityId: id,
          entityVersion: 1,
          type: 'memory.added',
          undoable: true,
          payload: {
            after: { kind: input.kind, source: writer.value.source },
            extra: { textLength: [...input.text].length },
          },
        },
      ],
    });
  },
});

interface ForgetState {
  entry: MemoryRecord;
}

/** Sets `archived_at` of an entry and returns its new version; null when it was archived already. */
export async function archiveMemory(
  tx: Tx,
  boardId: string,
  memoryId: string,
  now: Date,
): Promise<number | null> {
  const rows = await tx.query<{ version: number }>(
    `UPDATE anson_memory SET archived_at = $3, version = version + 1
      WHERE board_id = $1 AND id = $2 AND archived_at IS NULL RETURNING version`,
    [boardId, memoryId, now],
  );
  return rows[0]?.version ?? null;
}

/**
 * `memory.forget` (member; Anson only as a proposal): archives one entry (`archived_at`; nothing is
 * deleted). An id that is not an entry of this board, another board's included, is `not_found`;
 * one that was forgotten already is `invalid_state`. The preview shows the note that would go.
 *
 * Event `memory.archived` (undoable: the undo brings the entry back while there is room),
 * `before.archived` false, `after.archived` true, `extra.kind`. The value is `{memoryId, version}`.
 * Autonomy: `remember` (it covers forgetting too, design 8.1).
 */
export const memoryForget = defineCommand({
  name: 'memory.forget',
  input: memoryForgetInput,
  minRole: 'member',
  ansonAllowed: true,
  actionTypes: () => ['remember'],
  changeKeys: { fixed: ['memoryId'] },
  preview: (_input, state: ForgetState) =>
    fieldDiffs([
      ['kind', state.entry.kind, null],
      ['text', state.entry.text, null],
    ]),
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<ForgetState>> {
    const entry = await loadMemoryEntry(tx, ctx.board.id, input.memoryId);
    if (entry === null) return memoryNotFound();
    if (entry.archived) return alreadyForgotten();
    // One waiting proposal per entry: a second one from another run would only pile up.
    if (
      ctx.actor.type === 'anson' &&
      ctx.onBehalfOf === undefined &&
      (await pendingForgetExists(tx, ctx.board.id, entry.id))
    ) {
      return err(
        commandError('invalid_state', 'A proposal to forget this note is already waiting.'),
      );
    }
    return ok({ entry });
  },
  async run(tx, ctx, _input, { entry }) {
    const writer = writerOf(ctx);
    if (!writer.ok) return writer;
    const version = await archiveMemory(tx, ctx.board.id, entry.id, ctx.now);
    if (version === null) return alreadyForgotten();
    return ok({
      value: { memoryId: entry.id, version },
      events: [
        {
          entityType: 'memory',
          entityId: entry.id,
          entityVersion: version,
          type: 'memory.archived',
          undoable: true,
          payload: {
            before: { archived: false },
            after: { archived: true },
            extra: { kind: entry.kind },
          },
        },
      ],
    });
  },
});
