import type { QueryResultRow } from 'pg';
import { PROPOSAL_EXPIRY_DAYS } from '../../shared/commands/proposals.js';
import type { Clock } from '../../shared/clock.js';
import type { ErrorCode } from '../../shared/errors.js';
import { ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Pool } from '../db/pool.js';
import { loadQuotableNotes, reasonQuotesNote } from '../domain/memory.js';
import { loadBoardContext, poolQueryable } from './context.js';
import type { Queryable } from './context.js';
import { executeCommand } from './pipeline.js';
import { commandRegistry } from './registry.js';
import type { CommandRegistry } from './registry.js';
import { changeValuesOf, computeConflict } from './proposal-conflicts.js';
import type { ProposalConflict } from './proposal-conflicts.js';
import { PROPOSAL_COLUMNS, toProposalRow } from './proposal-store.js';
import type { ProposalSqlRow, ProposalStatus } from './proposal-store.js';
import type { Actor, CommandContext } from './types.js';

/**
 * What the proposal routes and jobs use around the commands of `proposals.ts` (design 8.3):
 * the list with conflicts, the batch accept and reject, and the housekeeping sweep. Every write
 * here is a call of `executeCommand`; nothing writes a table directly.
 */

// ---------------------------------------------------------------------------------------------
// List (GET /api/boards/:key/proposals)
// ---------------------------------------------------------------------------------------------

export interface ProposalView {
  id: string;
  proposedBy: 'anson' | 'system';
  commandName: string;
  input: Record<string, unknown>;
  actionTypes: string[];
  decidingActionType: string;
  itemId: string | null;
  /** The key of the item, for display. */
  itemKey: string | null;
  baseVersion: number | null;
  status: ProposalStatus;
  summary: string;
  reason: string;
  preview: { field: string; from: unknown; to: unknown }[];
  trigger: { type: string; ref: string };
  runId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decision: Record<string, unknown> | null;
  finalInput: Record<string, unknown> | null;
  resultEventIds: number[];
  createdAt: string;
  /** Set on a pending proposal whose item moved on since `base_version` (design 8.3). */
  conflict: ProposalConflict | null;
}

export interface ProposalListOptions {
  status?: ProposalStatus;
  limit: number;
  /** The registry that knows the stored commands' change keys (the production one by default). */
  registry?: CommandRegistry;
  /** True for a reader who may not see Anson's memory (a Viewer): the text of a memory proposal
   * (its input, preview, edits, final input and Anson's reason, which may quote it) is left out,
   * so the proposal list is no way round the Members-and-Owners rule of the memory list. */
  hideMemoryText?: boolean;
}

/** A proposal about Anson memory without the note's text, for a reader who may not see memory. */
export function withoutMemoryText(view: ProposalView): ProposalView {
  if (!view.commandName.startsWith('memory.')) return view;
  return {
    ...view,
    input: {},
    preview: [],
    reason: '',
    decision: null,
    finalInput: view.finalInput === null ? null : {},
  };
}

/**
 * Runs `fn` in one read-only REPEATABLE READ transaction, so every statement of it sees the same
 * committed state: the list and its conflicts (an item row and its events) cannot disagree when a
 * command commits in between.
 */
export async function withSnapshot<T>(pool: Pool, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  const onError = (): void => {
    broken = true;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const out = await fn({
      async query<R extends QueryResultRow>(text: string, values: readonly unknown[] = []) {
        return (await client.query<R>(text, [...values])).rows;
      },
    });
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw e;
  } finally {
    client.off('error', onError);
    client.release(broken);
  }
}

/**
 * The board's proposals, oldest first (the order a batch accepts them in). A pending proposal
 * whose item version differs from its `base_version` carries `conflict`: the proposal's fields
 * that changed since `base_event_id`, with the proposed value, the current value and who changed it.
 */
export async function listProposals(
  db: Queryable,
  boardId: string,
  options: ProposalListOptions,
): Promise<ProposalView[]> {
  const rows = await db.query<ProposalSqlRow & { item_key: string | null }>(
    `SELECT ${PROPOSAL_COLUMNS}, i.key AS item_key
       FROM proposals p
       LEFT JOIN items i ON i.board_id = p.board_id AND i.id = p.item_id
      WHERE p.board_id = $1 AND ($2::text IS NULL OR p.status = $2)
      ORDER BY p.created_at, p.id
      LIMIT $3`,
    [boardId, options.status ?? null, options.limit],
  );
  const registry = options.registry ?? commandRegistry;
  // A reader who may not see memory also gets no reason that quotes a note (P3-30).
  const quotable =
    options.hideMemoryText === true
      ? await loadQuotableNotes(db, { id: boardId, role: 'viewer' })
      : [];
  const out: ProposalView[] = [];
  for (const r of rows) {
    const p = toProposalRow(r);
    const conflict =
      p.status === 'pending' && p.itemId !== null
        ? await computeConflict(db, boardId, {
            ...p,
            itemId: p.itemId,
            changeValues: changeValuesOf(registry.get(p.commandName)?.changeKeys ?? null, p.input),
          })
        : null;
    const view: ProposalView = {
      id: p.id,
      proposedBy: p.proposedBy,
      commandName: p.commandName,
      input: p.input,
      actionTypes: p.actionTypes,
      decidingActionType: p.decidingActionType,
      itemId: p.itemId,
      itemKey: r.item_key,
      baseVersion: p.baseVersion,
      status: p.status,
      summary: p.summary,
      reason: p.reason,
      preview: p.preview,
      trigger: { type: p.triggerType, ref: p.triggerRef },
      runId: p.runId,
      decidedBy: p.decidedBy,
      decidedAt: p.decidedAt?.toISOString() ?? null,
      decision: p.decision,
      finalInput: p.finalInput,
      resultEventIds: p.resultEventIds,
      createdAt: p.createdAt.toISOString(),
      conflict,
    };
    if (options.hideMemoryText === true) {
      const hidden = withoutMemoryText(view);
      out.push(reasonQuotesNote(hidden.reason, quotable) ? { ...hidden, reason: '' } : hidden);
    } else {
      out.push(view);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Batch (design 8.3, REQ-AUTO-08)
// ---------------------------------------------------------------------------------------------

/** What the caller supplies for a batch: the signed-in person and the call's plumbing. */
export interface BatchCall {
  pool: Pool;
  clock: Clock;
  requestId: string;
  boardKey: string;
  userId: string;
  instanceRole: 'admin' | 'user';
  logError?: CommandContext['logError'];
  /** The registry to run against (tests); the production one by default. */
  registry?: Parameters<typeof executeCommand>[3];
}

export type BatchStatus = 'accepted' | 'rejected' | 'conflict' | 'failure';

/** The outcome of one proposal of a batch. `error` is the command's error (code and message
 * only). A proposal that conflicts, or fails, stays pending and does not stop the others. */
export interface BatchResult {
  proposalId: string;
  status: BatchStatus;
  eventIds?: number[];
  error?: { code: ErrorCode; message: string };
}

async function runBatch(
  call: BatchCall,
  commandName: string,
  proposalIds: readonly string[],
  extra: Record<string, unknown>,
  success: BatchStatus,
): Promise<Result<BatchResult[]>> {
  const db = poolQueryable(call.pool);
  const board = await loadBoardContext(db, call.boardKey, {
    kind: 'user',
    userId: call.userId,
    isAdmin: call.instanceRole === 'admin',
  });
  if (!board.ok) return board;
  const found = await db.query<{ id: string }>(
    `SELECT id FROM proposals WHERE board_id = $1 AND id = ANY($2::uuid[]) ORDER BY created_at, id`,
    [board.value.id, [...proposalIds]],
  );
  const known = new Set(found.map((r) => r.id));
  // Creation order for the proposals of this board; an id that is not one of them (or belongs to
  // another board) is reported last, as not found, in the order it was given.
  const order = [...found.map((r) => r.id), ...proposalIds.filter((id) => !known.has(id))];
  const actor: Actor = { type: 'user', userId: call.userId, instanceRole: call.instanceRole };
  const results: BatchResult[] = [];
  for (const proposalId of order) {
    if (!known.has(proposalId)) {
      results.push({
        proposalId,
        status: 'failure',
        error: { code: 'not_found', message: 'Proposal not found.' },
      });
      continue;
    }
    // One command, one transaction, per proposal: a failure rolls back that proposal only.
    const ran = await executeCommand(
      commandName,
      { proposalId, ...extra },
      {
        actor,
        boardKey: call.boardKey,
        clock: call.clock,
        requestId: call.requestId,
        pool: call.pool,
        ...(call.logError === undefined ? {} : { logError: call.logError }),
      },
      ...(call.registry === undefined ? [] : [call.registry]),
    );
    if (ran.ok) {
      results.push({
        proposalId,
        status: success,
        ...(ran.value.status === 'applied' ? { eventIds: ran.value.eventIds } : {}),
      });
    } else {
      results.push({
        proposalId,
        status: ran.error.code === 'version_conflict' ? 'conflict' : 'failure',
        error: { code: ran.error.code, message: ran.error.message },
      });
    }
  }
  return ok(results);
}

/** Accepts the proposals one by one in creation order, each in its own transaction. */
export function acceptBatch(
  call: BatchCall,
  proposalIds: readonly string[],
): Promise<Result<BatchResult[]>> {
  return runBatch(call, 'proposal.accept', proposalIds, {}, 'accepted');
}

/** Rejects the proposals one by one in creation order, each in its own transaction, all with the
 * same optional reason. */
export function rejectBatch(
  call: BatchCall,
  proposalIds: readonly string[],
  reason?: string,
): Promise<Result<BatchResult[]>> {
  return runBatch(
    call,
    'proposal.reject',
    proposalIds,
    reason === undefined ? {} : { reason },
    'rejected',
  );
}

// ---------------------------------------------------------------------------------------------
// Expiry sweep (the housekeeping job, design 11)
// ---------------------------------------------------------------------------------------------

export interface ExpirySweep {
  pool: Pool;
  clock: Clock;
  requestId: string;
  job?: string;
  logError?: CommandContext['logError'];
  registry?: Parameters<typeof executeCommand>[3];
  /** At most this many proposals per run (default 500). */
  limit?: number;
}

/**
 * Expires every pending proposal that is 14 days old or older, on boards that are not archived,
 * through `proposal.expire` as the system actor (one transaction each). Returns how many were
 * expired and how many could not be (those are tried again at the next run).
 */
export async function expireStaleProposals(
  sweep: ExpirySweep,
): Promise<{ expired: number; failed: number }> {
  const cutoff = new Date(sweep.clock.now().getTime() - PROPOSAL_EXPIRY_DAYS * 86_400_000);
  const stale = await poolQueryable(sweep.pool).query<{ id: string; key: string }>(
    `SELECT p.id, b.key
       FROM proposals p JOIN boards b ON b.id = p.board_id
      WHERE p.status = 'pending' AND p.created_at <= $1 AND b.archived_at IS NULL
      ORDER BY p.created_at, p.id
      LIMIT $2`,
    [cutoff, sweep.limit ?? 500],
  );
  let expired = 0;
  let failed = 0;
  for (const row of stale) {
    const ran = await executeCommand(
      'proposal.expire',
      { proposalId: row.id },
      {
        actor: { type: 'system', job: sweep.job ?? 'housekeeping' },
        boardKey: row.key,
        clock: sweep.clock,
        requestId: sweep.requestId,
        pool: sweep.pool,
        ...(sweep.logError === undefined ? {} : { logError: sweep.logError }),
      },
      ...(sweep.registry === undefined ? [] : [sweep.registry]),
    );
    if (ran.ok) expired += 1;
    else failed += 1;
  }
  return { expired, failed };
}
