import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ANSON_USER_ID } from '../../shared/anson.js';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { listBoards, poolQueryable } from '../commands/context.js';
import { respondToCommand } from './commands.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { currentSprint, listBoardMembers } from '../domain/queries.js';
import type { CurrentSprint } from '../domain/queries.js';
import { boardFor } from './read-support.js';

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

const sprintBody = (s: CurrentSprint) => ({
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
                sprint_start_dow, stale_days, created_at, version
           FROM boards WHERE id = $1`,
        [board.id],
      ),
      db.query<ColumnRow>(
        `SELECT id::text AS id, name, status_group, wip_limit, rank, version
           FROM columns WHERE board_id = $1 AND archived_at IS NULL ORDER BY rank, columns.id`,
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
    return { ...(await listBoardMembers(db, board.id)), nextCursor: null };
  });
}
