import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ITEM_TYPES, PRIORITIES, Label } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { decodeCursor, encodeCursor, filterHash } from '../domain/cursor.js';
import { parseItemKey } from '../domain/keys.js';
import {
  eventCursorShape,
  findItemId,
  getItemDetail,
  itemCursorShape,
  listEvents,
  listItems,
} from '../domain/queries.js';
import { MAX_QUERY_LENGTH, planSearch } from '../domain/search.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  boardFor,
  boolParam,
  csvParam,
  cursorParam,
  itemKeyText,
  limitParam,
  parseQuery,
} from './read-support.js';

const uuid = z.uuid();

const listQuery = z.strictObject({
  q: z.string().max(MAX_QUERY_LENGTH).optional(),
  type: csvParam(z.enum(ITEM_TYPES), 5).optional(),
  priority: csvParam(z.enum(PRIORITIES), 5).optional(),
  assignee: z.union([z.literal('none'), z.literal('me'), uuid]).optional(),
  label: csvParam(Label, 10).optional(),
  sprint: z.union([z.literal('none'), z.literal('active'), uuid]).optional(),
  column: csvParam(uuid, 10).optional(),
  epic: itemKeyText.pipe(z.string().regex(/^[A-Z][A-Z0-9]{1,5}-[1-9][0-9]*$/)).optional(),
  blocked: boolParam.optional(),
  archived: z.enum(['true', 'false', '1', '0', 'only']).optional(),
  limit: limitParam(MAX_PAGE, DEFAULT_PAGE),
  cursor: cursorParam,
});

const historyQuery = z.strictObject({
  limit: limitParam(100, 50),
  cursor: cursorParam,
});

const notFound = (what: string) => commandError('not_found', `${what} not found.`);

/**
 * Item reads (design 5.2): the filtered and searchable list, one item, and its history. All of them
 * sit behind `boardFor` (a non-member gets the 404 of a missing board). An item key that is not
 * on this board, however it is spelled, is a plain 404.
 */
export function registerItemRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/items', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const q = parseQuery(request, reply, listQuery);
    if (q === undefined) return reply;
    const session = request.session;
    const assignee =
      q.assignee === 'me' ? (session === null ? undefined : session.user.id) : q.assignee;
    const archived =
      q.archived === 'only'
        ? 'only'
        : q.archived === 'true' || q.archived === '1'
          ? 'true'
          : 'false';
    // The cursor is tied to the filters and the search text it was made under.
    const scope = {
      kind: 'items',
      boardId: board.id,
      filter: filterHash({
        q: (q.q ?? '').trim(),
        type: q.type,
        priority: q.priority,
        assignee,
        label: q.label,
        sprint: q.sprint,
        column: q.column,
        epic: q.epic,
        blocked: q.blocked,
        archived,
      }),
    } as const;
    let after;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, itemCursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      after = decoded.value;
    }
    const result = await listItems(
      db,
      board,
      {
        search: planSearch(q.q ?? '', board.key),
        ...(q.type && { types: q.type }),
        ...(q.priority && { priorities: q.priority }),
        ...(assignee !== undefined && { assignee }),
        ...(q.label && { labels: q.label }),
        ...(q.sprint !== undefined && { sprint: q.sprint }),
        ...(q.column && { columns: q.column }),
        ...(q.epic !== undefined && { epicKey: q.epic }),
        ...(q.blocked !== undefined && { blocked: q.blocked }),
        archived,
      },
      { limit: q.limit, ...(after && { after }) },
      { role: board.role },
    );
    return {
      items: result.items,
      nextCursor: result.next === null ? null : encodeCursor(scope, result.next),
    };
  });

  /** The item a URL names, on this board: undefined after a 404 reply. */
  const itemOf = async (
    request: Parameters<typeof boardFor>[0],
    reply: Parameters<typeof boardFor>[1],
    boardId: string,
    boardKey: string,
  ): Promise<{ key: string } | undefined> => {
    const key = paramOf(request, 'itemKey').toUpperCase();
    const parsed = parseItemKey(key);
    if (parsed === null || parsed.boardKey !== boardKey) {
      void sendCommandError(request, reply, notFound('Item'));
      return undefined;
    }
    const id = await findItemId(db, boardId, key);
    if (id === undefined) {
      void sendCommandError(request, reply, notFound('Item'));
      return undefined;
    }
    return { key };
  };

  app.get('/api/boards/:key/items/:itemKey', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const item = await itemOf(request, reply, board.id, board.key);
    if (item === undefined) return reply;
    const detail = await getItemDetail(db, board.id, item.key, { role: board.role });
    if (detail === undefined) return sendCommandError(request, reply, notFound('Item'));
    return { item: detail };
  });

  app.get('/api/boards/:key/items/:itemKey/history', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const key = paramOf(request, 'itemKey').toUpperCase();
    const parsed = parseItemKey(key);
    const itemId =
      parsed === null || parsed.boardKey !== board.key
        ? undefined
        : await findItemId(db, board.id, key);
    if (itemId === undefined) return sendCommandError(request, reply, notFound('Item'));
    const q = parseQuery(request, reply, historyQuery);
    if (q === undefined) return reply;
    const scope = { kind: 'history', boardId: board.id, entityId: itemId } as const;
    let before;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, eventCursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      before = decoded.value;
    }
    const result = await listEvents(
      db,
      board,
      { itemId },
      { limit: q.limit, ...(before && { before }) },
      true,
    );
    return {
      items: result.items,
      nextCursor: result.next === null ? null : encodeCursor(scope, result.next),
    };
  });
}
