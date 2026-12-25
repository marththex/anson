/**
 * The read tools of Anson (design 7.4, 7.8; REQ-TOOL-02, REQ-TOOL-05): `board_overview`,
 * `search_items`, `get_item`, `get_item_history`, `list_sprints`, `get_sprint`, `list_members`,
 * `list_proposals` and `get_style_guide`.
 *
 * - **One query layer.** Every tool reads through the functions the REST reads use
 *   (`domain/queries.ts`, `commands/proposal-service.ts`), and who may read is decided in one place,
 *   `loadBoardContext`, for the person whose thread the run answers (`ToolContext.readerId`; a run
 *   of the board itself reads as the system does). Their role then drives the memory rule: a reader
 *   who may not read Anson memory (`canReadMemory`) gets no memory text and no memory reason, as on
 *   the REST routes (`withoutMemoryText`, `mapEvent`).
 * - **The run's board.** No tool takes a board; every key, id and name is looked up with
 *   `board_id = ctx.boardId`, so another board's key or id finds no row and is `not_found`.
 * - **Compact and wrapped.** Rows are precomputed (`compact.ts`); every text a person wrote leaves
 *   as `UserText` with its source and cut to a fixed length, so `shapeResult` wraps it and a result
 *   is bounded by what the handler chose to show, not by what was stored. Lists are cut by SQL
 *   (`limit + 1` rows, to know that more exist) and a cut result says so with a hint.
 *
 * Nothing here writes, and nothing logs: arguments and results are never written to a log.
 */
import type { CommandError } from '../../../shared/errors.js';
import { err, ok } from '../../../shared/result.js';
import type { Result } from '../../../shared/result.js';
import { loadBoardContext, poolQueryable } from '../../commands/context.js';
import type { Queryable } from '../../commands/context.js';
import { listProposals, withSnapshot } from '../../commands/proposal-service.js';
import type { BoardContext } from '../../commands/types.js';
import { canReadMemory } from '../../domain/memory.js';
import {
  boardOverview,
  findItemId,
  getItemDetail,
  getSprintDetail,
  listBoardMembers,
  listEvents,
  listItems,
  listSprints,
} from '../../domain/queries.js';
import type { ItemSummary } from '../../domain/queries.js';
import { planSearch } from '../../domain/search.js';
import type { ToolContext, ToolOutcome } from '../run-types.js';
import { NARROW_HINT } from '../context-fit.js';
import type { ToolArgs, ToolName } from './catalog.js';
import { compactRow, compactValue, CUT, isCut, text, textOrNull } from './compact.js';
import type { CompactItemRow } from './compact.js';
import { MAX_ROWS, systemText } from './exec.js';
import type { ToolHandler } from './index.js';
import { BoardLookup, fail } from './write-common.js';

// ---------------------------------------------------------------------------------------------
// Who reads
// ---------------------------------------------------------------------------------------------

export interface Reader {
  db: Queryable;
  board: BoardContext;
  /** The reader may read Anson memory (a Member or an Owner; the system, for a board's own run). */
  mayReadMemory: boolean;
}

const FORBIDDEN = fail(
  'forbidden',
  'The person this run answers can no longer read this board. Do not retry.',
);

/**
 * The reader of this run, checked by `loadBoardContext` (the one place membership is read): the
 * person whose thread it is, or the system for a run of the board's own channel. A person who is
 * gone, inactive or no longer a member cannot read; the board id must be the run's.
 */
async function readerOf(ctx: ToolContext): Promise<Result<Reader, ToolOutcome>> {
  const db = poolQueryable(ctx.pool);
  let board: Result<BoardContext, CommandError>;
  if (ctx.readerId === null) {
    // Only a run of the board itself may read as the system; a request without a reader fails closed.
    if (ctx.triggerType === 'request') return err(FORBIDDEN);
    board = await loadBoardContext(db, ctx.boardKey, { kind: 'system' });
  } else {
    const users = await db.query<{ is_admin: boolean }>(
      `SELECT role = 'admin' AS is_admin FROM users WHERE id = $1 AND is_active AND kind = 'human'`,
      [ctx.readerId],
    );
    const user = users[0];
    if (user === undefined) return err(FORBIDDEN);
    board = await loadBoardContext(db, ctx.boardKey, {
      kind: 'user',
      userId: ctx.readerId,
      isAdmin: user.is_admin,
    });
  }
  if (!board.ok) return err(FORBIDDEN);
  if (board.value.id !== ctx.boardId) return err(FORBIDDEN);
  return ok({ db, board: board.value, mayReadMemory: canReadMemory(board.value.role) });
}

type Body<N extends ToolName> = (
  args: ToolArgs<N>,
  reader: Reader,
  ctx: ToolContext,
) => Promise<ToolOutcome>;

/** A read handler: the run is alive and its reader may read the board, then `body`. */
export function reading<N extends ToolName>(body: Body<N>): ToolHandler<N> {
  return async (args, ctx) => {
    if (ctx.signal.aborted) return fail('cancelled', 'The run was cancelled.');
    const reader = await readerOf(ctx);
    if (!reader.ok) return reader.error;
    return body(args, reader.value, ctx);
  };
}

const notFound = (message: string, extra: Record<string, unknown> = {}): ToolOutcome =>
  fail('not_found', message, extra);

/** A result; `cut` adds the flag and the hint that tell the model to narrow the query. */
const TEXT_CUT_HINT =
  'Fields ending in Cut or with cut: true are shortened. Ask the user to open the item for the full text, or narrow the query.';

function result(
  value: Record<string, unknown>,
  cut = false,
  hint: string = NARROW_HINT,
): ToolOutcome {
  return {
    value: cut ? { ...value, truncated: true, hint: systemText(hint) } : value,
    summary: cut ? 'truncated' : 'ok',
  };
}

/** The first `max` entries of a list, and whether there were more. */
function firstOf<T>(list: readonly T[], max: number): { rows: T[]; more: boolean } {
  return { rows: list.slice(0, max), more: list.length > max };
}

/** The rows a call may return: its `limit`, at most `MAX_ROWS`. */
const rowsFor = (limit: number | undefined, fallback: number): number =>
  Math.min(limit ?? fallback, MAX_ROWS);

async function sprintNumbers(
  db: Queryable,
  boardId: string,
  ids: readonly (string | null)[],
): Promise<Map<string, number>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await db.query<{ id: string; number: number }>(
    'SELECT id::text AS id, number FROM sprints WHERE board_id = $1 AND id = ANY($2::uuid[])',
    [boardId, wanted],
  );
  return new Map(rows.map((r) => [r.id, r.number]));
}

async function compactRows(
  db: Queryable,
  boardId: string,
  items: readonly ItemSummary[],
): Promise<CompactItemRow[]> {
  const numbers = await sprintNumbers(
    db,
    boardId,
    items.map((i) => i.sprintId),
  );
  return items.map((i) => compactRow(i, numbers));
}

// ---------------------------------------------------------------------------------------------
// board_overview, search_items
// ---------------------------------------------------------------------------------------------

const boardOverviewTool: ToolHandler<'board_overview'> = reading<'board_overview'>(
  async (_args, { db, board }, ctx) => {
    const o = await boardOverview(db, board.id, ctx.clock.now());
    const listCut =
      o.blocked.count > o.blocked.keys.length ||
      o.unestimated.count > o.unestimated.keys.length ||
      o.stale.count > o.stale.keys.length;
    const n = o.sprint?.number;
    return result(
      {
        sprint:
          o.sprint === null
            ? null
            : {
                id: o.sprint.id,
                number: o.sprint.number,
                name: text(`sprint:${n}:name`, o.sprint.name, CUT.name),
                goal: text(`sprint:${n}:goal`, o.sprint.goal, CUT.goal),
                startDate: o.sprint.startDate,
                endDate: o.sprint.endDate,
                itemCount: o.sprint.itemCount,
                points: o.sprint.points,
              },
        counts: o.counts,
        blocked: { count: o.blocked.count, itemKeys: o.blocked.keys },
        wipBreaches: o.wipBreaches.slice(0, MAX_ROWS).map((c) => ({
          column: text(`column:${c.columnId}:name`, c.name, CUT.name),
          group: c.statusGroup,
          limit: c.limit,
          count: c.count,
        })),
        unestimated: { count: o.unestimated.count, itemKeys: o.unestimated.keys },
        stale: { count: o.stale.count, itemKeys: o.stale.keys },
        pendingProposals: o.pendingProposals,
      },
      listCut,
    );
  },
);

const BACKLOG_WORDS: ReadonlySet<string> = new Set(['backlog']);
const ACTIVE_WORDS: ReadonlySet<string> = new Set(['current', 'active']);

const searchItems: ToolHandler<'search_items'> = reading<'search_items'>(
  async (args, { db, board }, ctx) => {
    const lookup = new BoardLookup(ctx);
    let assignee: string | undefined;
    if (args.assignee !== undefined) {
      const found = await lookup.member(args.assignee);
      if (!found.ok) return found.error;
      assignee = found.value;
    }
    let sprint: string | undefined;
    if (args.sprint !== undefined) {
      const word = args.sprint.toLowerCase();
      if (BACKLOG_WORDS.has(word)) sprint = 'none';
      else if (ACTIVE_WORDS.has(word)) sprint = 'active';
      else {
        const found = await lookup.sprint(args.sprint);
        if (!found.ok) return found.error;
        sprint = found.value;
      }
    }
    if (args.epic !== undefined) {
      const found = await lookup.item(args.epic);
      if (!found.ok) return found.error;
    }
    let columns: string[] | undefined;
    if (args.group !== undefined) {
      const rows = await db.query<{ id: string }>(
        `SELECT id::text AS id FROM columns
          WHERE board_id = $1 AND archived_at IS NULL AND status_group = $2`,
        [board.id, args.group],
      );
      columns = rows.map((r) => r.id);
    }
    const limit = rowsFor(args.limit, MAX_ROWS);
    const found = await listItems(
      db,
      board,
      {
        search: planSearch(args.query ?? '', board.key),
        archived: 'false',
        ...(args.type === undefined ? {} : { types: [args.type] }),
        ...(args.label === undefined ? {} : { labels: [args.label] }),
        ...(args.epic === undefined ? {} : { epicKey: args.epic }),
        ...(assignee === undefined ? {} : { assignee }),
        ...(sprint === undefined ? {} : { sprint }),
        ...(columns === undefined ? {} : { columns }),
      },
      { limit },
    );
    const rows = await compactRows(db, board.id, found.items);
    return result({ rows, count: rows.length }, found.next !== null);
  },
);

// ---------------------------------------------------------------------------------------------
// get_item, get_item_history
// ---------------------------------------------------------------------------------------------

const MAX_CRITERIA = 20;
const MAX_LINKS = 10;
const MAX_COMMENTS = 10;
const MAX_CHANGES = 6;

const getItem: ToolHandler<'get_item'> = reading<'get_item'>(async (args, { db, board }) => {
  const item = await getItemDetail(db, board.id, args.key);
  if (item === undefined) {
    return notFound('No item with that key exists on this board.', { key: args.key });
  }
  const at = `item:${item.key}`;
  const criteria = firstOf(item.criteria.items, MAX_CRITERIA);
  const links = firstOf(item.links, MAX_LINKS);
  // The newest comments, oldest first; the query returns at most 50.
  const comments = item.comments.slice(-MAX_COMMENTS);
  const textCut =
    isCut(item.description, CUT.description) ||
    comments.some((c) => c.body !== null && isCut(c.body, CUT.comment));
  const cut = textCut || criteria.more || links.more || item.commentCount > comments.length;
  return result(
    {
      key: item.key,
      title: text(`${at}:title`, item.title, CUT.title),
      archived: item.archived,
      type: item.type,
      group: item.statusGroup,
      priority: item.priority,
      points: item.points,
      column: text(`column:${item.columnId}:name`, item.columnName, CUT.name),
      assignee:
        item.assignee === null ? null : text(`${at}:assignee`, item.assignee.displayName, CUT.name),
      sprint:
        item.sprint === null
          ? null
          : {
              number: item.sprint.number,
              state: item.sprint.state,
              name: text(`sprint:${item.sprint.number}:name`, item.sprint.name, CUT.name),
            },
      parent:
        item.parent === null
          ? null
          : {
              key: item.parent.key,
              type: item.parent.type,
              title: text(`item:${item.parent.key}:title`, item.parent.title, CUT.title),
            },
      labels: item.labels.slice(0, 10).map((l) => text(`${at}:label`, l, 30)),
      blocked: item.blocked,
      blockedReason: textOrNull(`${at}:blockedReason`, item.blockedReason, CUT.reason),
      description: text(`${at}:description`, item.description, CUT.description),
      ...(isCut(item.description, CUT.description) ? { descriptionCut: true } : {}),
      criteria: {
        done: item.criteria.done,
        total: item.criteria.total,
        items: criteria.rows.map((c, i) => ({
          text: text(`${at}:criterion:${i + 1}`, c.text, CUT.criterion),
          done: c.done,
        })),
      },
      links: links.rows.map((l) => ({
        type: l.type,
        direction: l.direction,
        key: l.item.key,
        itemType: l.item.type,
        group: l.item.statusGroup,
        archived: l.item.archived,
        title: text(`item:${l.item.key}:title`, l.item.title, CUT.title),
      })),
      linkCount: item.links.length,
      comments: comments.map((c) => ({
        id: c.id,
        author: text(`comment:${c.id}:author`, c.author.displayName, CUT.name),
        authorKind: c.author.kind,
        createdAt: c.createdAt,
        archived: c.archived,
        body: c.body === null ? null : text(`comment:${c.id}:body`, c.body, CUT.comment),
        ...(c.body !== null && isCut(c.body, CUT.comment) ? { cut: true } : {}),
      })),
      commentCount: item.commentCount,
      childCount: item.childCount,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      version: item.version,
    },
    cut,
    textCut ? TEXT_CUT_HINT : NARROW_HINT,
  );
});

/** A field name written by the system (a command input key) is plain text; anything else is data. */
const PLAIN_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const getItemHistory: ToolHandler<'get_item_history'> = reading<'get_item_history'>(
  async (args, { db, board }) => {
    const itemId = await findItemId(db, board.id, args.key);
    if (itemId === undefined) {
      return notFound('No item with that key exists on this board.', { key: args.key });
    }
    const limit = Math.min(args.limit ?? 15, 30);
    // `board.role` decides whether the reason of a memory event is shown (`mapEvent`).
    const events = await listEvents(db, board, { itemId }, { limit }, true);
    const rows = events.items.map((e) => {
      const source = `event:${e.id}`;
      const changes = (e.changes ?? []).slice(0, MAX_CHANGES);
      return {
        id: e.id,
        at: e.occurredAt,
        type: e.type,
        actor: {
          type: e.actor.type,
          name: textOrNull(`${source}:actor`, e.actor.displayName, CUT.name),
        },
        reason: textOrNull(`${source}:reason`, e.reason, CUT.reason),
        undone: e.undone,
        changes: changes.map((c) => ({
          field: PLAIN_FIELD.test(c.field)
            ? systemText(c.field)
            : text(`${source}:field`, c.field, 40),
          before: compactValue(`${source}:${c.field}:before`, c.before),
          after: compactValue(`${source}:${c.field}:after`, c.after),
        })),
        changeCount: e.changedFields.length,
      };
    });
    const cut =
      events.next !== null || events.items.some((e) => (e.changes ?? []).length > MAX_CHANGES);
    return result({ key: args.key, rows }, cut);
  },
);

// ---------------------------------------------------------------------------------------------
// list_sprints, get_sprint
// ---------------------------------------------------------------------------------------------

const listSprintsTool: ToolHandler<'list_sprints'> = reading<'list_sprints'>(
  async (args, { db, board }) => {
    const found = await listSprints(
      db,
      board,
      args.state === undefined ? {} : { states: [args.state] },
      { limit: rowsFor(args.limit, 10) },
    );
    const rows = found.items.map((s) => ({
      id: s.id,
      number: s.number,
      name: text(`sprint:${s.number}:name`, s.name, CUT.name),
      goal: text(`sprint:${s.number}:goal`, s.goal, CUT.goal),
      ...(isCut(s.goal, CUT.goal) ? { goalCut: true } : {}),
      state: s.state,
      startDate: s.startDate,
      endDate: s.endDate,
      itemCount: s.itemCount,
      points: s.points,
      committedPoints: s.committedPoints,
      completedPoints: s.completedPoints,
      version: s.version,
    }));
    return result({ rows, count: rows.length }, found.next !== null);
  },
);

const getSprint: ToolHandler<'get_sprint'> = reading<'get_sprint'>(async (args, { db, board }) => {
  let id = args.id;
  if (id === 'current') {
    const active = await listSprints(db, board, { states: ['active'] }, { limit: 1 });
    const first = active.items[0];
    if (first === undefined) return notFound('There is no active sprint on this board.');
    id = first.id;
  }
  const sprint = await getSprintDetail(db, board.id, id);
  if (sprint === undefined) return notFound('No sprint with that id exists on this board.');
  const n = sprint.number;
  const items = firstOf(sprint.items, MAX_ROWS);
  const members = firstOf(sprint.capacity.members, MAX_ROWS);
  const rows = items.rows.map((i) => ({
    ...compactRow(i, new Map([[sprint.id, n]])),
    committed: i.committed,
    completed: i.completed,
  }));
  return result(
    {
      id: sprint.id,
      number: n,
      name: text(`sprint:${n}:name`, sprint.name, CUT.name),
      goal: text(`sprint:${n}:goal`, sprint.goal, CUT.goal),
      ...(isCut(sprint.goal, CUT.goal) ? { goalCut: true } : {}),
      notes: text(`sprint:${n}:notes`, sprint.notes, CUT.notes),
      ...(isCut(sprint.notes, CUT.notes) ? { notesCut: true } : {}),
      state: sprint.state,
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      startedAt: sprint.startedAt,
      completedAt: sprint.completedAt,
      version: sprint.version,
      commitments: {
        projected: sprint.commitments.projected,
        itemCount: sprint.commitments.itemCount,
        points: sprint.commitments.points,
      },
      totals: sprint.totals,
      items: rows,
      capacity: {
        workingDays: sprint.capacity.workingDays,
        team: sprint.capacity.team,
        members: members.rows.map((m) => ({
          name: text(`member:${m.userId}:name`, m.displayName, CUT.name),
          role: m.role,
          daysOff: m.daysOff,
          focusFactor: m.focusFactor,
          availableDays: m.availableDays,
          capacityDays: m.capacityDays,
        })),
      },
    },
    items.more || members.more,
  );
});

// ---------------------------------------------------------------------------------------------
// list_members, list_proposals, get_style_guide
// ---------------------------------------------------------------------------------------------

const listMembers: ToolHandler<'list_members'> = reading<'list_members'>(
  async (_args, { db, board }) => {
    const found = await listBoardMembers(db, board.id, MAX_ROWS + 1);
    const members = firstOf(found.items, MAX_ROWS);
    const sprint = found.sprint;
    return result(
      {
        sprint:
          sprint === null
            ? null
            : {
                id: sprint.id,
                number: sprint.number,
                state: sprint.state,
                name: text(`sprint:${sprint.number}:name`, sprint.name, CUT.name),
              },
        rows: members.rows.map((m) => ({
          name: text(`member:${m.userId}:name`, m.displayName, CUT.name),
          username: text(`member:${m.userId}:username`, m.username, CUT.name),
          kind: m.kind,
          role: m.role,
          isActive: m.isActive,
          capacity: m.capacity,
        })),
      },
      members.more,
    );
  },
);

const MAX_PREVIEW = 3;

const listProposalsTool: ToolHandler<'list_proposals'> = reading<'list_proposals'>(
  async (args, { board, mayReadMemory }, ctx) => {
    // The same list as the REST route, in one snapshot; a reader who may not read Anson memory gets
    // no memory text (`withoutMemoryText`).
    const found = await withSnapshot(ctx.pool, (snapshot) =>
      listProposals(snapshot, board.id, {
        status: args.status ?? 'pending',
        limit: MAX_ROWS + 1,
        hideMemoryText: !mayReadMemory,
      }),
    );
    const proposals = firstOf(found, MAX_ROWS);
    return result(
      {
        status: args.status ?? 'pending',
        rows: proposals.rows.map((p) => {
          const source = `proposal:${p.id}`;
          return {
            id: p.id,
            status: p.status,
            kind: p.commandName,
            itemKey: p.itemKey,
            summary: text(`${source}:summary`, p.summary, CUT.reason),
            reason: p.reason === '' ? null : text(`${source}:reason`, p.reason, CUT.reason),
            preview: p.preview.slice(0, MAX_PREVIEW).map((c) => ({
              field: PLAIN_FIELD.test(c.field)
                ? systemText(c.field)
                : text(`${source}:field`, c.field, 40),
              from: compactValue(`${source}:${c.field}:from`, c.from),
              to: compactValue(`${source}:${c.field}:to`, c.to),
            })),
            conflict: p.conflict !== null,
            createdAt: p.createdAt,
          };
        }),
      },
      proposals.more,
    );
  },
);

/** The style guide is Phase 6's: until then there is none. */
const getStyleGuide: ToolHandler<'get_style_guide'> = reading<'get_style_guide'>(() =>
  Promise.resolve(
    result({
      styleGuide: systemText('none'),
      message: systemText('This board has no style guide yet.'),
    }),
  ),
);

/** The handlers of this file, by tool name (`find_similar_stories` and `get_retro` have none yet). */
export const READ_HANDLERS = {
  board_overview: boardOverviewTool,
  search_items: searchItems,
  get_item: getItem,
  get_item_history: getItemHistory,
  list_sprints: listSprintsTool,
  get_sprint: getSprint,
  list_members: listMembers,
  list_proposals: listProposalsTool,
  get_style_guide: getStyleGuide,
} as const;
