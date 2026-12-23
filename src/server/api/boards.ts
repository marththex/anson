import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ANSON_USER_ID } from '../../shared/anson.js';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { listBoards, loadBoardContext, poolQueryable } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import type { BoardContext } from '../commands/types.js';
import { respondToCommand } from './commands.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';

const listQuery = z.object({ all: z.enum(['0', '1']).optional() });
const envelope = z.strictObject({ input: z.unknown() });

interface BoardRow {
  id: string;
  key: string;
  name: string;
  timezone: string;
  working_days: number[];
  sprint_length_days: number;
  sprint_start_dow: number;
  autonomy_mode: string;
  stale_days: number;
  created_at: Date;
  version: number;
}

interface ColumnRow {
  id: string;
  name: string;
  status_group: string;
  wip_limit: number | null;
  rank: string;
  version: number;
}

interface SprintRow {
  id: string;
  number: number;
  name: string;
  goal: string;
  state: string;
  start_date: string;
  end_date: string;
  started_at: Date | null;
  committed_points: number | null;
  committed_item_count: number | null;
  version: number;
}

interface MemberRow {
  user_id: string;
  username: string;
  display_name: string;
  kind: 'human' | 'anson';
  is_active: boolean;
  role: string;
  joined_at: Date;
}

interface CapacityRow {
  user_id: string;
  days_off: number;
  focus_factor: number;
}

/** The signed-in user and, for a board route, the board they may see (404 otherwise). */
async function boardFor(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Queryable,
): Promise<BoardContext | undefined> {
  noStore(reply);
  const session = request.session;
  if (session === null) {
    void sendCommandError(request, reply, commandError('unauthenticated', 'Sign in to continue.'));
    return undefined;
  }
  const board = await loadBoardContext(db, paramOf(request, 'key'), {
    kind: 'user',
    userId: session.user.id,
    isAdmin: session.user.role === 'admin',
  });
  if (!board.ok) {
    void sendCommandError(request, reply, board.error);
    return undefined;
  }
  return board.value;
}

/** The sprint a board is working on: the active one, else the next planned one. */
async function currentSprint(db: Queryable, boardId: string): Promise<SprintRow | undefined> {
  const rows = await db.query<SprintRow>(
    `SELECT id::text AS id, number, name, goal, state,
            to_char(start_date, 'YYYY-MM-DD') AS start_date,
            to_char(end_date, 'YYYY-MM-DD') AS end_date,
            started_at, committed_points::float8 AS committed_points, committed_item_count, version
       FROM sprints
      WHERE board_id = $1 AND archived_at IS NULL AND state IN ('active', 'planned')
      ORDER BY (state = 'active') DESC, start_date, number
      LIMIT 1`,
    [boardId],
  );
  return rows[0];
}

const sprintBody = (s: SprintRow) => ({
  id: s.id,
  number: s.number,
  name: s.name,
  goal: s.goal,
  state: s.state,
  startDate: s.start_date,
  endDate: s.end_date,
  startedAt: s.started_at === null ? null : s.started_at.toISOString(),
  committedPoints: s.committed_points,
  committedItemCount: s.committed_item_count,
  version: s.version,
});

/**
 * Board routes (design 5.2): the switcher list, board creation (`board.create` through the
 * pipeline), one board with its columns, and its members. Every route needs a session (the
 * global hook); a board that the caller cannot see answers 404 exactly like a missing one, because
 * all of them read membership through `loadBoardContext`.
 */
export function registerBoardRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const query = listQuery.safeParse(request.query);
    if (!query.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(query.error),
        }),
      );
    }
    const all = query.data.all === '1';
    const isAdmin = session.user.role === 'admin';
    // `?all=1` lists boards the caller is not in: an Admin feature, refused for everyone else.
    if (all && !isAdmin) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an administrator can list every board.'),
      );
    }
    const boards = await listBoards(db, { userId: session.user.id, isAdmin }, { all });
    return { items: boards, nextCursor: null };
  });

  app.post('/api/boards', async (request, reply) => {
    const body = envelope.safeParse(request.body ?? {});
    if (!body.success) {
      noStore(reply);
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    return respondToCommand(request, reply, auth, {
      name: 'board.create',
      boardKey: '',
      rawInput: body.data.input,
      okStatus: 201,
    });
  });

  app.get('/api/boards/:key', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const [rows, columns, sprint] = await Promise.all([
      db.query<BoardRow>(
        `SELECT id::text AS id, key, name, timezone, working_days, sprint_length_days,
                sprint_start_dow, autonomy_mode, stale_days, created_at, version
           FROM boards WHERE id = $1`,
        [board.id],
      ),
      db.query<ColumnRow>(
        `SELECT id::text AS id, name, status_group, wip_limit, rank, version
           FROM columns WHERE board_id = $1 AND archived_at IS NULL ORDER BY rank, id`,
        [board.id],
      ),
      currentSprint(db, board.id),
    ]);
    const row = rows[0];
    if (row === undefined) {
      return sendCommandError(request, reply, commandError('not_found', 'Board not found.'));
    }
    return {
      board: {
        id: row.id,
        key: row.key,
        name: row.name,
        timezone: row.timezone,
        workingDays: row.working_days,
        sprintLengthDays: row.sprint_length_days,
        sprintStartDow: row.sprint_start_dow,
        autonomyMode: row.autonomy_mode,
        staleDays: row.stale_days,
        archived: board.archived,
        createdAt: row.created_at.toISOString(),
        version: row.version,
      },
      columns: columns.map((c) => ({
        id: c.id,
        name: c.name,
        statusGroup: c.status_group,
        wipLimit: c.wip_limit,
        rank: c.rank,
        version: c.version,
      })),
      role: board.role,
      membershipRole: board.membershipRole,
      sprint: sprint === undefined ? null : sprintBody(sprint),
      anson: { userId: ANSON_USER_ID, paused: board.ansonPaused },
    };
  });

  app.get('/api/boards/:key/members', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const sprint = await currentSprint(db, board.id);
    const [members, capacity] = await Promise.all([
      db.query<MemberRow>(
        `SELECT u.id::text AS user_id, u.username, u.display_name, u.kind, u.is_active, m.role,
                m.created_at AS joined_at
           FROM board_members m JOIN users u ON u.id = m.user_id
          WHERE m.board_id = $1 AND m.removed_at IS NULL
          ORDER BY (u.kind = 'anson'), lower(u.display_name), u.id`,
        [board.id],
      ),
      sprint === undefined
        ? Promise.resolve<CapacityRow[]>([])
        : db.query<CapacityRow>(
            `SELECT user_id::text AS user_id, days_off::float8 AS days_off,
                    focus_factor::float8 AS focus_factor
               FROM sprint_capacity WHERE board_id = $1 AND sprint_id = $2`,
            [board.id, sprint.id],
          ),
    ]);
    const byUser = new Map(capacity.map((c) => [c.user_id, c]));
    return {
      items: members.map((m) => {
        const cap = byUser.get(m.user_id);
        return {
          userId: m.user_id,
          username: m.username,
          displayName: m.display_name,
          kind: m.kind,
          isActive: m.is_active,
          role: m.role,
          joinedAt: m.joined_at.toISOString(),
          capacity:
            cap === undefined ? null : { daysOff: cap.days_off, focusFactor: cap.focus_factor },
        };
      }),
      sprint:
        sprint === undefined
          ? null
          : { id: sprint.id, number: sprint.number, name: sprint.name, state: sprint.state },
      nextCursor: null,
    };
  });
}
