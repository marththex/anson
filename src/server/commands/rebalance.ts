import { rankRebalanceInput } from '../../shared/commands/undo.js';
import {
  RANK_MAX_LENGTH,
  compareRanked,
  needsRebalance,
  rankBetween,
  rebalanceKeys,
} from '../../shared/rank.js';
import { ok } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { defineCommand } from './define.js';
import type { RankAnchor } from './snap.js';
import type { NewEvent } from './types.js';

/**
 * Item ranks are one board-wide order (design 3.4): `ORDER BY rank, id` over every item of the
 * board, archived ones included. This module places one item in that order and renumbers the board
 * when it has to. It is shared by `item.create`, `item.move`, `item.rank` and `rank.rebalance`.
 */

/** Where a rank goes: last in the board, or next to one item. */
export type RankTarget = { kind: 'end' } | { kind: 'after' | 'before'; itemId: string };

interface Neighbour {
  id: string;
  rank: string;
}

/** The item being placed, when it already exists (`item.move`, `item.rank`). It is left out of
 * the neighbour search, and a move that leaves it where it is changes nothing. */
export interface Mover {
  id: string;
  rank: string;
}

export interface PlacedRank {
  rank: string;
  /** Where the mover was before, by neighbour (null when there is no mover). Read before any
   * rebalance, so it names real items even though the keys change. */
  from: RankAnchor | null;
  /** Where the mover now is, by neighbour (null only in an empty board). */
  to: RankAnchor | null;
  /** How many items were renumbered first (0 when the neighbours had room). */
  rebalanced: number;
}

/** `board.ranksRebalanced`: one event with a count only (design 3.4, 4.3). */
export const ranksRebalancedEvent = (boardId: string, count: number): NewEvent => ({
  entityType: 'board',
  entityId: boardId,
  type: 'board.ranksRebalanced',
  undoable: false,
  payload: { extra: { count } },
});

/**
 * Gives every item of the board (archived ones too) an even 4-character rank in the order it has
 * now (`rank`, then `id`), in the caller's transaction. Only `rank` is written: the relative order
 * does not change, so no item version moves and `updated_at` stays (a stale editor must not get a
 * `version_conflict` because of a renumbering). Returns the number of items renumbered.
 */
export async function rebalanceBoard(tx: Tx, boardId: string): Promise<number> {
  const rows = await tx.query<Neighbour>(
    'SELECT id, rank FROM items WHERE board_id = $1 ORDER BY id FOR NO KEY UPDATE',
    [boardId],
  );
  rows.sort(compareRanked);
  const keys = rebalanceKeys(rows.length);
  if (rows.length > 0) {
    await tx.query(
      `UPDATE items i SET rank = v.rank
         FROM unnest($2::uuid[], $3::text[]) AS v(id, rank)
        WHERE i.board_id = $1 AND i.id = v.id`,
      [boardId, rows.map((r) => r.id), keys],
    );
  }
  return rows.length;
}

/** The neighbours of the slot, read from the database now. The anchor's rank is read here, so a
 * rebalance between two calls never leaves a stale key. Neighbours are locked `FOR NO KEY UPDATE`
 * (the strongest lock that still lets foreign-key checks of other writers through). */
async function findNeighbours(
  tx: Tx,
  boardId: string,
  target: RankTarget,
  mover: Mover | null,
): Promise<{ prev: Neighbour | null; next: Neighbour | null }> {
  const skip = mover?.id ?? null;
  const first = async (sql: string, params: unknown[]): Promise<Neighbour | null> =>
    (await tx.query<Neighbour>(sql, params))[0] ?? null;
  if (target.kind === 'end') {
    const prev = await first(
      `SELECT id, rank FROM items WHERE board_id = $1 AND ($2::uuid IS NULL OR id <> $2)
        ORDER BY rank DESC, id DESC LIMIT 1 FOR NO KEY UPDATE`,
      [boardId, skip],
    );
    return { prev, next: null };
  }
  const anchor = await first(
    'SELECT id, rank FROM items WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE',
    [boardId, target.itemId],
  );
  if (anchor === null) throw new Error('rank anchor is not an item of this board');
  if (target.kind === 'after') {
    const next = await first(
      `SELECT id, rank FROM items
        WHERE board_id = $1 AND ($4::uuid IS NULL OR id <> $4)
          AND (rank, id) > ($2::text COLLATE "C", $3::uuid)
        ORDER BY rank, id LIMIT 1 FOR NO KEY UPDATE`,
      [boardId, anchor.rank, anchor.id, skip],
    );
    return { prev: anchor, next };
  }
  const prev = await first(
    `SELECT id, rank FROM items
      WHERE board_id = $1 AND ($4::uuid IS NULL OR id <> $4)
        AND (rank, id) < ($2::text COLLATE "C", $3::uuid)
      ORDER BY rank DESC, id DESC LIMIT 1 FOR NO KEY UPDATE`,
    [boardId, anchor.rank, anchor.id, skip],
  );
  return { prev, next: anchor };
}

/** True when the mover already sits strictly between the two neighbours in `(rank, id)` order. */
function alreadyBetween(mover: Mover, prev: Neighbour | null, next: Neighbour | null): boolean {
  return (
    (prev === null || compareRanked(prev, mover) < 0) &&
    (next === null || compareRanked(mover, next) < 0)
  );
}

/** Where the mover sits now: after its predecessor in `(rank, id)` order, or before its
 * successor when it is first. Archived items count, as everywhere in the board order. */
export async function currentAnchor(
  tx: Tx,
  boardId: string,
  mover: Mover,
): Promise<RankAnchor | null> {
  const prev = await tx.query<{ id: string }>(
    `SELECT id FROM items WHERE board_id = $1 AND (rank, id) < ($2::text COLLATE "C", $3::uuid)
      ORDER BY rank DESC, id DESC LIMIT 1`,
    [boardId, mover.rank, mover.id],
  );
  if (prev[0] !== undefined) return { afterItemId: prev[0].id };
  const next = await tx.query<{ id: string }>(
    `SELECT id FROM items WHERE board_id = $1 AND (rank, id) > ($2::text COLLATE "C", $3::uuid)
      ORDER BY rank, id LIMIT 1`,
    [boardId, mover.rank, mover.id],
  );
  return next[0] === undefined ? null : { beforeItemId: next[0].id };
}

/**
 * One new rank for a slot of the board's order, in the caller's transaction, or `null` when the
 * mover is already in that slot. It never fails on its own data:
 *
 * - the two neighbours hold the same key (only manual edits can make that), or the new key would be
 *   longer than 64 characters: the whole board is renumbered first (`rebalanceBoard`), then the
 *   neighbours are read again and the key is computed from the fresh ones. `rebalanced` says how
 *   many items that touched; the caller adds `ranksRebalancedEvent` when it is above 0.
 * - otherwise exactly one key is computed and nothing else is written.
 *
 * The caller holds the board lock and has locked the mover and the anchor (`loadItems`).
 */
export async function placeRank(
  tx: Tx,
  boardId: string,
  target: RankTarget,
  mover: Mover | null,
): Promise<PlacedRank | null> {
  let rebalanced = 0;
  let from: RankAnchor | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { prev, next } = await findNeighbours(tx, boardId, target, mover);
    if (attempt === 0 && mover !== null && alreadyBetween(mover, prev, next)) return null;
    if (attempt === 0 && mover !== null) from = await currentAnchor(tx, boardId, mover);
    const tied = prev !== null && next !== null && prev.rank === next.rank;
    if (!tied) {
      const rank = rankBetween(prev?.rank ?? null, next?.rank ?? null);
      if (!needsRebalance([rank])) {
        const to: RankAnchor | null =
          prev !== null
            ? { afterItemId: prev.id }
            : next !== null
              ? { beforeItemId: next.id }
              : null;
        return { rank, from, to, rebalanced };
      }
    }
    if (attempt === 1) throw new Error('rank rebalance did not make room');
    rebalanced = await rebalanceBoard(tx, boardId);
  }
  throw new Error('unreachable');
}

/**
 * `rank.rebalance` (system actor only, `systemMode: 'only'`, never callable by a user or Anson):
 * when any item rank of the board is longer than 64 characters, renumbers the whole board in this
 * transaction and writes one `board.ranksRebalanced` event holding the count. Otherwise it succeeds
 * with `{count: 0}` and writes nothing, so the housekeeping job can run it on every board. Ties are
 * not a trigger here: a move next to a tie rebalances by itself.
 */
export const rankRebalance = defineCommand({
  name: 'rank.rebalance',
  input: rankRebalanceInput,
  minRole: 'owner',
  systemMode: 'only',
  versionOf: null,
  async load(tx, ctx) {
    const rows = await tx.query<{ needed: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM items WHERE board_id = $1 AND char_length(rank) > $2) AS needed`,
      [ctx.board.id, RANK_MAX_LENGTH],
    );
    return ok(rows[0]?.needed === true);
  },
  async run(tx, ctx, _input, needed) {
    if (!needed) return ok({ value: { count: 0 }, events: [] });
    const count = await rebalanceBoard(tx, ctx.board.id);
    return ok({ value: { count }, events: [ranksRebalancedEvent(ctx.board.id, count)] });
  },
});
