import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { Tx } from '../db/tx.js';
import type { Queryable } from './context.js';
import type { FieldDiff, NewEvent } from './types.js';

/**
 * The SQL of the `proposals` table (design 3.2, 8.3). Everything that writes it goes through
 * `proposals.ts` inside a command transaction with the board lock held; this file only builds the
 * statements. The state machine lives in the `WHERE status = 'pending'` of every decision and in
 * the callers, which lock the row first.
 */

export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'superseded' | 'expired';
export type ProposalTriggerType = 'request' | 'schedule' | 'event' | 'manual';

export interface ProposalRow {
  id: string;
  boardId: string;
  proposedBy: 'anson' | 'system';
  commandName: string;
  input: Record<string, unknown>;
  actionTypes: string[];
  decidingActionType: string;
  itemId: string | null;
  baseVersion: number | null;
  baseEventId: number | null;
  status: ProposalStatus;
  summary: string;
  reason: string;
  preview: FieldDiff[];
  triggerType: ProposalTriggerType;
  triggerRef: string;
  runId: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  decision: Record<string, unknown> | null;
  finalInput: Record<string, unknown> | null;
  resultEventIds: number[];
  createdAt: Date;
}

export interface ProposalSqlRow {
  id: string;
  board_id: string;
  proposed_by: 'anson' | 'system';
  command_name: string;
  input: Record<string, unknown>;
  action_types: string[];
  deciding_action_type: string;
  item_id: string | null;
  base_version: number | null;
  base_event_id: string | null;
  status: ProposalStatus;
  summary: string;
  reason: string;
  preview: FieldDiff[];
  trigger_type: ProposalTriggerType;
  trigger_ref: string;
  run_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision: Record<string, unknown> | null;
  final_input: Record<string, unknown> | null;
  result_event_ids: string[];
  created_at: Date;
}

/** bigint columns come back as strings: they are cast to text here and read back with `Number`. */
export const PROPOSAL_COLUMNS = `p.id, p.board_id, p.proposed_by, p.command_name, p.input,
  p.action_types, p.deciding_action_type, p.item_id, p.base_version, p.base_event_id::text,
  p.status, p.summary, p.reason, p.preview, p.trigger_type, p.trigger_ref, p.run_id, p.decided_by,
  p.decided_at, p.decision, p.final_input, p.result_event_ids::text[], p.created_at`;

export function toProposalRow(r: ProposalSqlRow): ProposalRow {
  return {
    id: r.id,
    boardId: r.board_id,
    proposedBy: r.proposed_by,
    commandName: r.command_name,
    input: r.input,
    actionTypes: r.action_types,
    decidingActionType: r.deciding_action_type,
    itemId: r.item_id,
    baseVersion: r.base_version,
    baseEventId: r.base_event_id === null ? null : Number(r.base_event_id),
    status: r.status,
    summary: r.summary,
    reason: r.reason,
    preview: r.preview,
    triggerType: r.trigger_type,
    triggerRef: r.trigger_ref,
    runId: r.run_id,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
    decision: r.decision,
    finalInput: r.final_input,
    resultEventIds: r.result_event_ids.map(Number),
    createdAt: r.created_at,
  };
}

/** Two previews overlap when they change the same field. A line that names a part of the field (the
 * criterion of a toggle) overlaps another only when that names the same part or none. */
export function previewsOverlap(a: readonly FieldDiff[], b: readonly FieldDiff[]): boolean {
  return a.some((x) =>
    b.some(
      (y) =>
        x.field === y.field &&
        (x.target === undefined || y.target === undefined || x.target === y.target),
    ),
  );
}

/** A proposal of this board by id, no lock: for the immutable columns (`lockUserIdsFrom`) and for
 * reads. */
export async function readProposal(
  db: Queryable,
  boardId: string,
  proposalId: string,
): Promise<ProposalRow | null> {
  const rows = await db.query<ProposalSqlRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM proposals p WHERE p.board_id = $1 AND p.id = $2`,
    [boardId, proposalId],
  );
  const row = rows[0];
  return row === undefined ? null : toProposalRow(row);
}

/** Locks one proposal of this board (`FOR UPDATE`) and returns it, or null when the id does not
 * name a proposal of this board. The caller holds the board lock already (design 4.2). */
export async function lockProposal(
  tx: Tx,
  boardId: string,
  proposalId: string,
): Promise<ProposalRow | null> {
  const rows = await tx.query<ProposalSqlRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM proposals p
      WHERE p.board_id = $1 AND p.id = $2 FOR UPDATE`,
    [boardId, proposalId],
  );
  const row = rows[0];
  return row === undefined ? null : toProposalRow(row);
}

export interface NewProposal {
  boardId: string;
  proposedBy: 'anson' | 'system';
  commandName: string;
  input: unknown;
  actionTypes: readonly AutonomyActionType[];
  decidingActionType: AutonomyActionType;
  itemId: string | null;
  baseVersion: number | null;
  baseEventId: number | null;
  summary: string;
  reason: string;
  preview: readonly FieldDiff[];
  triggerType: ProposalTriggerType;
  triggerRef: string;
  runId: string | null;
  /** The command time (`ctx.now`): the expiry clock reads it, so a test clock moves it. */
  now: Date;
}

/** The id of the newest event of an item (its entity), or null when it has none. */
export async function lastItemEventId(
  tx: Tx,
  boardId: string,
  itemId: string,
): Promise<number | null> {
  const rows = await tx.query<{ id: string | null }>(
    `SELECT max(id)::text AS id FROM events
      WHERE board_id = $1 AND entity_type = 'item' AND entity_id = $2`,
    [boardId, itemId],
  );
  const id = rows[0]?.id;
  return id === null || id === undefined ? null : Number(id);
}

/**
 * Inserts a pending proposal and marks the older pending proposals of the same item whose preview
 * names one of the same fields `superseded` (design 8.3). Returns the new id and the `proposal.created`
 * and `proposal.superseded` events for the caller's command to write; the caller holds the board
 * lock. The events carry ids, enums and counts only (no summary, no values), and no `itemId`, so
 * they never count as an edit of the item (history, conflicts, `last_anson_event_id`).
 */
export async function insertProposal(
  tx: Tx,
  p: NewProposal,
): Promise<{ proposalId: string; events: NewEvent[] }> {
  if (p.runId !== null) {
    const run = await tx.query(`SELECT 1 FROM anson_runs WHERE board_id = $1 AND id = $2`, [
      p.boardId,
      p.runId,
    ]);
    // The run row is written by the agent loop before its first tool call (P3-20). A proposal for
    // a run that has none is a wiring bug: fail loudly instead of storing a dangling run id.
    if (run.length === 0) throw new Error('a proposal needs the anson_runs row of its run');
  }
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO proposals (board_id, proposed_by, command_name, input, action_types,
       deciding_action_type, item_id, base_version, base_event_id, summary, reason, preview,
       trigger_type, trigger_ref, run_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14,
       $15, GREATEST($16::timestamptz, COALESCE((SELECT max(created_at) FROM proposals
                                                  WHERE board_id = $1) + interval '1 microsecond',
                                                '-infinity')),
       $16)
     RETURNING id`,
    [
      p.boardId,
      p.proposedBy,
      p.commandName,
      JSON.stringify(p.input),
      [...p.actionTypes],
      p.decidingActionType,
      p.itemId,
      p.baseVersion,
      p.baseEventId,
      p.summary,
      p.reason,
      JSON.stringify(p.preview),
      p.triggerType,
      p.triggerRef,
      p.runId,
      p.now,
    ],
  );
  const id = inserted[0]?.id;
  if (id === undefined) throw new Error('proposal insert returned no row');

  const events: NewEvent[] = [
    {
      entityType: 'proposal',
      entityId: id,
      type: 'proposal.created',
      undoable: false,
      payload: {
        after: { status: 'pending', proposedBy: p.proposedBy, command: p.commandName },
        extra: { fieldCount: p.preview.length },
      },
    },
  ];

  if (p.itemId !== null && p.preview.length > 0) {
    // The pending proposals on this item, oldest first, locked in one statement so the events come
    // out in a fixed order. Those whose preview overlaps this one's are superseded.
    const pending = await tx.query<{ id: string; preview: FieldDiff[] }>(
      `SELECT p.id, p.preview FROM proposals p
        WHERE p.board_id = $1 AND p.item_id = $2 AND p.status = 'pending' AND p.id <> $3
        ORDER BY p.created_at, p.id FOR UPDATE`,
      [p.boardId, p.itemId, id],
    );
    const older = pending.filter((o) => previewsOverlap(o.preview, p.preview));
    for (const o of older) {
      await tx.query(
        `UPDATE proposals SET status = 'superseded', updated_at = $3
          WHERE board_id = $1 AND id = $2 AND status = 'pending'`,
        [p.boardId, o.id, p.now],
      );
      events.push({
        entityType: 'proposal',
        entityId: o.id,
        type: 'proposal.superseded',
        undoable: false,
        payload: {
          before: { status: 'pending' },
          after: { status: 'superseded' },
          extra: { byProposalId: id },
        },
      });
    }
  }
  return { proposalId: id, events };
}
