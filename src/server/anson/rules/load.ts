/** Reads the state the pure rules need (read only; nothing here decides anything). */
import type { Queryable } from '../../commands/context.js';
import { withSnapshot } from '../../commands/proposal-service.js';
import type { Pool } from '../../db/pool.js';
import type { IncomingBlocker } from '../../domain/rules.js';
import type { ItemTypeName, StatusGroupName } from '../../../shared/index.js';
import type { RuleBoard, RuleState } from './types.js';

interface ItemRow {
  id: string;
  type: ItemTypeName;
  column_id: string;
  points: number | null;
  blocked_reason: string | null;
  sprint_id: string | null;
  created_at: Date;
}

/** One `REPEATABLE READ READ ONLY` snapshot on a single connection (the client runs the queries one
 * after the other), no locks: items and their events cannot disagree when a command commits in
 * between. */
export async function loadRuleState(pool: Pool, boardId: string): Promise<RuleState | null> {
  return withSnapshot(pool, (db) => readRuleState(db, boardId));
}

async function readRuleState(db: Queryable, boardId: string): Promise<RuleState | null> {
  const boards = await db.query<{
    timezone: string;
    working_days: number[];
    stale_days: number;
  }>('SELECT timezone, working_days::int[] AS working_days, stale_days FROM boards WHERE id = $1', [
    boardId,
  ]);
  const b = boards[0];
  if (b === undefined) return null;
  const board: RuleBoard = {
    timeZone: b.timezone,
    workingDays: b.working_days,
    staleDays: b.stale_days,
  };
  const columns = await db.query<{
    id: string;
    status_group: StatusGroupName;
    wip_limit: number | null;
    archived: boolean;
  }>(
    `SELECT id::text AS id, status_group, wip_limit, archived_at IS NOT NULL AS archived
       FROM columns WHERE board_id = $1 ORDER BY rank, id`,
    [boardId],
  );
  const items = await db.query<ItemRow>(
    `SELECT id::text AS id, type, column_id::text AS column_id, points::float8 AS points,
            blocked_reason, sprint_id::text AS sprint_id, created_at
       FROM items WHERE board_id = $1 AND archived_at IS NULL ORDER BY number`,
    [boardId],
  );
  const events = await db.query<{ item_id: string; at: Date }>(
    `SELECT item_id::text AS item_id, max(occurred_at) AS at
       FROM events WHERE board_id = $1 AND item_id IS NOT NULL GROUP BY item_id`,
    [boardId],
  );
  const sprints = await db.query<{
    id: string;
    state: 'planned' | 'active' | 'completed';
    s: string;
    e: string;
  }>(
    `SELECT id::text AS id, state, to_char(start_date, 'YYYY-MM-DD') AS s,
            to_char(end_date, 'YYYY-MM-DD') AS e
       FROM sprints WHERE board_id = $1 AND archived_at IS NULL AND state <> 'completed'`,
    [boardId],
  );
  const blockers = await db.query<{ to_id: string; status_group: StatusGroupName }>(
    `SELECT bl.to_item_id::text AS to_id, bc.status_group
       FROM item_links bl
       JOIN items bi ON bi.board_id = bl.board_id AND bi.id = bl.from_item_id
       JOIN columns bc ON bc.board_id = bi.board_id AND bc.id = bi.column_id
      WHERE bl.board_id = $1 AND bl.type = 'blocks' AND bl.removed_at IS NULL
        AND bi.archived_at IS NULL`,
    [boardId],
  );
  const byItem = new Map<string, IncomingBlocker[]>();
  for (const r of blockers) {
    const list = byItem.get(r.to_id) ?? [];
    list.push({ statusGroup: r.status_group });
    byItem.set(r.to_id, list);
  }
  return {
    board,
    columns: columns.map((c) => ({
      id: c.id,
      statusGroup: c.status_group,
      wipLimit: c.wip_limit,
      archived: c.archived,
    })),
    items: items.map((i) => ({
      id: i.id,
      type: i.type,
      columnId: i.column_id,
      points: i.points,
      blockedReason: i.blocked_reason,
      blockers: byItem.get(i.id) ?? [],
      sprintId: i.sprint_id,
      archived: false,
      createdAt: i.created_at,
    })),
    events: events.map((e) => ({ itemId: e.item_id, at: e.at })),
    sprints: sprints.map((s) => ({ id: s.id, state: s.state, startDate: s.s, endDate: s.e })),
  };
}
