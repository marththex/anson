/**
 * What the prompt blocks are built from (design 7.5): the board facts of block 3, the team notes of
 * block 4 and the volatile facts of block 5, read in one read-only REPEATABLE READ transaction so
 * they describe one committed state. Read only; nothing here writes. The memory text comes only from
 * `listMemory` (REQ-TOOL-09#4), and only for a reader who may read memory (`canReadMemory`).
 */
import { z } from 'zod';
import { withSnapshot } from '../commands/proposal-service.js';
import type { Queryable } from '../commands/context.js';
import { effectiveRole } from '../commands/permissions.js';
import type { BoardRoleName } from '../commands/types.js';
import type { Pool } from '../db/pool.js';
import { canReadMemory, listMemory } from '../domain/memory.js';
import type { MemoryEntryView } from '../domain/memory.js';

export interface ColumnFact {
  name: string;
  statusGroup: string;
  wipLimit: number | null;
}

export interface BoardFacts {
  key: string;
  name: string;
  timezone: string;
  /** ISO weekdays, 1 (Monday) to 7 (Sunday), ascending. */
  workingDays: number[];
  sprintLengthDays: number;
  sprintStartDow: number;
  autonomyMode: string;
  columns: ColumnFact[];
  /** Action types at `ask` and at `never`, sorted. */
  askFirst: string[];
  never: string[];
}

export interface SprintFacts {
  number: number;
  name: string;
  goal: string;
  startDate: string;
  endDate: string;
  /** Items in the sprint by status group (archived ones left out). */
  itemsByGroup: Record<string, number>;
  blocked: number;
  pointsDone: number;
  pointsTotal: number;
}

export interface SprintSnapshot {
  active: SprintFacts | null;
  plannedCount: number;
}

export interface Rejection {
  id: string;
  reason: string;
}

/** A section of the active style guide (design 14). The table arrives in a later phase. */
export interface StyleSection {
  name: string;
  text: string;
}

export interface ContextData {
  board: BoardFacts;
  sprint: SprintSnapshot;
  pendingProposals: number;
  /** The last 10 rejection reasons, newest first (a rejection with no reason is left out). */
  rejections: Rejection[];
  /** The board's active notes, `created_at` then `id`; empty when the reader may not read memory. */
  memory: MemoryEntryView[];
  /** False when the notes were withheld because the person asking may not read memory. */
  memoryAllowed: boolean;
  /** True when the thread's user turns are other people's words (the board channel, or a thread
   * that could not be found): the builder wraps them in `<untrusted>` whatever the trigger. */
  channel: boolean;
  style: StyleSection[];
}

export const MAX_REJECTIONS = 10;

/** Loads the style guide sections of a board; none until the style guide exists (design 14). */
export type StyleGuideLoader = (db: Queryable, boardId: string) => Promise<StyleSection[]>;

const boardRow = z.object({
  key: z.string(),
  name: z.string(),
  timezone: z.string(),
  working_days: z.array(z.number()),
  sprint_length_days: z.number(),
  sprint_start_dow: z.number(),
  autonomy_mode: z.string(),
});

interface ColumnRow {
  name: string;
  status_group: string;
  wip_limit: number | null;
}
interface LevelRow {
  action_type: string;
  level: string;
}
interface SprintRow {
  id: string;
  number: number;
  name: string;
  goal: string;
  start_date: string;
  end_date: string;
}
interface CountRow {
  status_group: string;
  n: number;
  points: number;
  blocked: number;
}
interface RejectionRow {
  id: string;
  reason: string | null;
}
interface ThreadRow {
  channel: boolean;
  member_role: BoardRoleName | null;
  is_admin: boolean;
}

interface Thread {
  /** Other people's messages (the board channel, or a thread that cannot be found). */
  channel: boolean;
  /** Whether the person whose thread this is may read Anson's memory. */
  mayReadMemory: boolean;
}

/** The board channel, and a run with no thread at all: notes allowed, user turns are data. */
const CHANNEL_THREAD: Thread = { channel: true, mayReadMemory: true };

/**
 * Who the thread belongs to. No thread (null) is a run for the board itself and follows the same
 * rule as the board channel (one rule, `CHANNEL_THREAD`): it reads memory, and any user turn it
 * carries is another person's message. The board channel (no owner) may read memory and holds other
 * people's messages. A thread that is not found, or whose owner may not read memory (a Viewer, a
 * removed member), fails closed: no notes, and its user turns are treated as other people's.
 */
async function loadThread(
  db: Queryable,
  boardId: string,
  conversationId: string | null,
): Promise<Thread> {
  if (conversationId === null) return CHANNEL_THREAD;
  const rows = await db.query<ThreadRow>(
    `SELECT c.user_id IS NULL AS channel, m.role AS member_role,
            COALESCE(u.role = 'admin', false) AS is_admin
       FROM anson_conversations c
       LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN board_members m
              ON m.board_id = c.board_id AND m.user_id = c.user_id AND m.removed_at IS NULL
      WHERE c.board_id = $1 AND c.id = $2`,
    [boardId, conversationId],
  );
  const row = rows[0];
  if (row === undefined) return { channel: true, mayReadMemory: false };
  if (row.channel) return CHANNEL_THREAD;
  const role = effectiveRole(row.member_role, row.is_admin);
  return { channel: false, mayReadMemory: role !== null && canReadMemory(role) };
}

/** Points have one decimal; the float sums of the groups are rounded back to it. */
export function roundPoints(points: number): number {
  return Math.round(points * 10) / 10;
}

async function loadSprint(db: Queryable, boardId: string): Promise<SprintSnapshot> {
  const sprints = await db.query<SprintRow>(
    `SELECT id::text AS id, number, name, goal,
            to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date
       FROM sprints
      WHERE board_id = $1 AND state = 'active' AND archived_at IS NULL`,
    [boardId],
  );
  const planned = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM sprints
      WHERE board_id = $1 AND state = 'planned' AND archived_at IS NULL`,
    [boardId],
  );
  const plannedCount = planned[0]?.n ?? 0;
  const sprint = sprints[0];
  if (sprint === undefined) return { active: null, plannedCount };
  const counts = await db.query<CountRow>(
    `SELECT c.status_group, count(*)::int AS n, coalesce(sum(i.points), 0)::float8 AS points,
            count(*) FILTER (WHERE btrim(coalesce(i.blocked_reason, ''), E' \\t\\r\\n') <> '')::int AS blocked
       FROM items i
       JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
      WHERE i.board_id = $1 AND i.sprint_id = $2 AND i.archived_at IS NULL
      GROUP BY c.status_group`,
    [boardId, sprint.id],
  );
  const itemsByGroup: Record<string, number> = {};
  let blocked = 0;
  let pointsDone = 0;
  let pointsTotal = 0;
  for (const row of counts) {
    itemsByGroup[row.status_group] = row.n;
    blocked += row.blocked;
    pointsTotal += row.points;
    if (row.status_group === 'done') pointsDone += row.points;
  }
  return {
    active: {
      number: sprint.number,
      name: sprint.name,
      goal: sprint.goal,
      startDate: sprint.start_date,
      endDate: sprint.end_date,
      itemsByGroup,
      blocked,
      pointsDone: roundPoints(pointsDone),
      pointsTotal: roundPoints(pointsTotal),
    },
    plannedCount,
  };
}

export interface LoadOptions {
  boardId: string;
  conversationId: string | null;
  styleGuide?: StyleGuideLoader;
}

/** Reads everything the prompt blocks need, in one consistent snapshot. Throws only for a bug or a
 * database failure; a board that is gone is a bug of the caller (the run row names it). */
export async function loadContextData(pool: Pool, options: LoadOptions): Promise<ContextData> {
  const { boardId } = options;
  return withSnapshot(pool, async (db) => {
    const boards = await db.query(
      `SELECT key, name, timezone, working_days::int[] AS working_days, sprint_length_days,
              sprint_start_dow::int AS sprint_start_dow, autonomy_mode
         FROM boards WHERE id = $1`,
      [boardId],
    );
    const thread = await loadThread(db, boardId, options.conversationId);
    const memoryAllowed = thread.mayReadMemory;
    const parsed = boardRow.parse(boards[0]);
    const columns = await db.query<ColumnRow>(
      `SELECT name, status_group, wip_limit FROM columns
        WHERE board_id = $1 AND archived_at IS NULL ORDER BY rank, id`,
      [boardId],
    );
    const levels = await db.query<LevelRow>(
      `SELECT action_type, level FROM autonomy_settings
        WHERE board_id = $1 AND level IN ('ask', 'never') ORDER BY action_type`,
      [boardId],
    );
    const sprint = await loadSprint(db, boardId);
    const pending = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM proposals WHERE board_id = $1 AND status = 'pending'`,
      [boardId],
    );
    const rejected = await db.query<RejectionRow>(
      `SELECT id::text AS id, decision->>'rejectReason' AS reason FROM proposals
        WHERE board_id = $1 AND status = 'rejected'
          AND btrim(coalesce(decision->>'rejectReason', '')) <> ''
          AND ($3::boolean OR command_name NOT LIKE 'memory.%')
        ORDER BY decided_at DESC, id DESC LIMIT $2`,
      [boardId, MAX_REJECTIONS, memoryAllowed],
    );
    const memory = memoryAllowed ? (await listMemory(db, boardId)).items : [];
    const style = options.styleGuide === undefined ? [] : await options.styleGuide(db, boardId);
    return {
      board: {
        key: parsed.key,
        name: parsed.name,
        timezone: parsed.timezone,
        workingDays: [...parsed.working_days].sort((a, b) => a - b),
        sprintLengthDays: parsed.sprint_length_days,
        sprintStartDow: parsed.sprint_start_dow,
        autonomyMode: parsed.autonomy_mode,
        columns: columns.map((c) => ({
          name: c.name,
          statusGroup: c.status_group,
          wipLimit: c.wip_limit,
        })),
        askFirst: levels.filter((l) => l.level === 'ask').map((l) => l.action_type),
        never: levels.filter((l) => l.level === 'never').map((l) => l.action_type),
      },
      sprint,
      pendingProposals: pending[0]?.n ?? 0,
      rejections: rejected.flatMap((r) =>
        r.reason === null ? [] : [{ id: r.id, reason: r.reason }],
      ),
      memory,
      memoryAllowed,
      channel: thread.channel,
      style,
    };
  });
}
