// Test helpers for proposals: a proposal row written straight into the database (as the owner), so
// a test of the approved path does not depend on the autonomy matrix that would create it.
import { randomUUID } from 'node:crypto';
import type { TestDb } from './db';

export interface SeedProposal {
  boardId: string;
  command: string;
  input: Record<string, unknown>;
  proposedBy?: 'anson' | 'system';
  /** Anson proposals: the run id (its `anson_runs` row is created when missing). */
  runId?: string;
  triggerType?: 'request' | 'schedule' | 'event' | 'manual';
  triggerRef?: string;
  reason?: string;
  summary?: string;
  actionTypes?: string[];
  decidingActionType?: string;
  itemId?: string | null;
  baseVersion?: number | null;
  baseEventId?: number | null;
  preview?: { field: string; from: unknown; to: unknown }[];
  createdAt?: Date;
  status?: 'pending' | 'accepted' | 'rejected' | 'superseded' | 'expired';
}

/** Makes sure the run exists (a proposal row references it). */
export async function ensureRun(
  db: Pick<TestDb, 'owner'>,
  boardId: string,
  runId: string,
): Promise<void> {
  await db.owner.query(
    `insert into anson_runs (id, board_id, trigger_type, trigger_ref, task, tier)
     values ($1, $2, 'request', 'msg-1', 'chat', 'planner') on conflict (id) do nothing`,
    [runId, boardId],
  );
}

/** Inserts a proposal and returns its id. Anson proposals default to a fresh run. */
export async function seedProposal(db: Pick<TestDb, 'owner'>, p: SeedProposal): Promise<string> {
  const proposedBy = p.proposedBy ?? 'anson';
  const runId = proposedBy === 'anson' ? (p.runId ?? randomUUID()) : null;
  if (runId !== null) await ensureRun(db, p.boardId, runId);
  const rows = await db.owner.query<{ id: string }>(
    `insert into proposals (board_id, proposed_by, command_name, input, action_types,
       deciding_action_type, item_id, base_version, base_event_id, status, summary, reason, preview,
       trigger_type, trigger_ref, run_id, created_at, updated_at, decided_at)
     values ($1, $2, $3, $4::jsonb, $5::text[], $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15,
       $16, $17::timestamptz, $17::timestamptz,
       case when $10::text in ('accepted', 'rejected') then $17::timestamptz end)
     returning id`,
    [
      p.boardId,
      proposedBy,
      p.command,
      JSON.stringify(p.input),
      p.actionTypes ?? ['pin_chart'],
      p.decidingActionType ?? 'pin_chart',
      p.itemId ?? null,
      p.baseVersion ?? null,
      p.baseEventId ?? null,
      p.status ?? 'pending',
      p.summary ?? 'A proposal',
      p.reason ?? (proposedBy === 'anson' ? 'Because the team asked' : ''),
      JSON.stringify(p.preview ?? []),
      p.triggerType ?? (proposedBy === 'anson' ? 'request' : 'schedule'),
      p.triggerRef ?? (proposedBy === 'anson' ? 'msg-1' : 'housekeeping'),
      runId,
      p.createdAt ?? new Date(),
    ],
  );
  const id = rows.rows[0]?.id;
  if (id === undefined) throw new Error('seed proposal failed');
  return id;
}
