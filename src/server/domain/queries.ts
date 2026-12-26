/**
 * The read side of items, history, sprints and the event feed (design 5.2, REQ-ITM-09/10/11,
 * REQ-SPR-*, REQ-CMD-10). Plain SQL over a `Queryable`; every user-supplied value is a bound
 * parameter, every query is scoped by `board_id`, and nothing here writes.
 *
 * Two rules every reader follows (design 3.2, decisions P2-09): an archived sprint counts as "no
 * sprint" (it is joined with `archived_at IS NULL`), and an item is blocked by the one rule of
 * `rules.isBlocked` (the SQL form of it, `BLOCKED_SQL`, is checked against the function by tests).
 */
import { z } from 'zod';
import { DEFAULT_FOCUS_FACTOR } from '../../shared/commands/sprints.js';
import type { Queryable } from '../commands/context.js';
import type { BoardRoleName } from '../commands/types.js';
import { MEMORY_EVENT_SQL, canReadMemory, loadQuotableNotes, reasonQuotesNote } from './memory.js';
import {
  ESTIMABLE_TYPES,
  countWorkingDays,
  countsAsCompleted,
  isBlocked,
  isCommitted,
  isOverWipLimit,
  memberCapacity,
  teamCapacityTotal,
} from './rules.js';
import type { IncomingBlocker } from './rules.js';
import type { SearchPlan } from './search.js';
import { undoneSql } from './undone.js';
import { staleCutoff } from './working-time.js';

type StatusGroup = 'todo' | 'in_progress' | 'review' | 'done' | 'parking_lot';

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

/** REQ-ITM-09#1 in SQL: a non-empty blocked reason, or an open incoming `blocks` link from an item
 * that is not archived and not in a Done-group column. Alias `i` is the item. */
export const BLOCKED_SQL = `(
  btrim(coalesce(i.blocked_reason, ''), E' \\t\\r\\n') <> ''
  OR EXISTS (
    SELECT 1
      FROM item_links bl
      JOIN items bi ON bi.board_id = bl.board_id AND bi.id = bl.from_item_id
      JOIN columns bc ON bc.board_id = bi.board_id AND bc.id = bi.column_id
     WHERE bl.board_id = i.board_id AND bl.to_item_id = i.id AND bl.type = 'blocks'
       AND bl.removed_at IS NULL AND bi.archived_at IS NULL AND bc.status_group <> 'done'
  )
)`;

const ITEM_COLUMNS = `
  i.id::text AS id, i.key, i.number, i.type, i.title, i.points::float8 AS points, i.priority,
  i.labels, i.rank, i.column_id::text AS column_id, c.name AS column_name,
  c.status_group, sp.id::text AS sprint_id, i.parent_id::text AS parent_id,
  p.key AS parent_key, p.title AS parent_title, p.type AS parent_type,
  i.assignee_id::text AS assignee_id, au.username AS assignee_username,
  au.display_name AS assignee_name, au.kind AS assignee_kind,
  i.blocked_reason, ${BLOCKED_SQL} AS blocked, i.done_at,
  i.archived_at IS NOT NULL AS archived, i.created_at, i.updated_at, i.version,
  jsonb_array_length(i.criteria)::int AS criteria_total,
  (SELECT count(*)::int FROM jsonb_array_elements(i.criteria) ce WHERE ce->>'done' = 'true')
    AS criteria_done`;

const ITEM_FROM = `
  items i
  JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
  LEFT JOIN sprints sp ON sp.board_id = i.board_id AND sp.id = i.sprint_id AND sp.archived_at IS NULL
  LEFT JOIN items p ON p.board_id = i.board_id AND p.id = i.parent_id
  LEFT JOIN users au ON au.id = i.assignee_id`;

/** The Anson marker's columns (P3-36): the item's `last_anson_event_id` event, joined once (alias
 * `ae`, never per row), with the undo state the server's own `undo.event` rules use. `superseded`:
 * a later state change of the item (an `item.*` event: edits, moves, ranks, archive, undo; not a
 * comment) by someone other than Anson; `superseded_person` when one of them is a person's. */
const MARK_COLUMNS = `,
  ae.id::text AS mark_id, ae.type AS mark_type, ae.reason AS mark_reason,
  ae.trigger_type AS mark_trigger_type, ae.trigger_ref AS mark_trigger_ref,
  ae.occurred_at AS mark_at, ae.undoable AS mark_undoable,
  ${undoneSql('ae')} AS mark_undone,
  EXISTS (SELECT 1 FROM events le
           WHERE le.board_id = i.board_id AND le.item_id = i.id AND le.id > ae.id
             AND le.type LIKE 'item.%' AND le.actor_type <> 'anson') AS mark_superseded,
  EXISTS (SELECT 1 FROM events le
           WHERE le.board_id = i.board_id AND le.item_id = i.id AND le.id > ae.id
             AND le.type LIKE 'item.%' AND le.actor_type = 'user') AS mark_superseded_person`;

const MARK_JOIN = `
  LEFT JOIN events ae ON ae.board_id = i.board_id AND ae.id = i.last_anson_event_id`;

interface MarkRow {
  mark_id: string | null;
  mark_type: string | null;
  mark_reason: string | null;
  mark_trigger_type: string | null;
  mark_trigger_ref: string | null;
  mark_at: Date | null;
  mark_undoable: boolean | null;
  mark_undone: boolean | null;
  mark_superseded: boolean | null;
  mark_superseded_person: boolean | null;
}

/** What the Anson marker shows (REQ-CHAT-08): the item's last Anson event. */
export interface AnsonMark {
  eventId: number;
  kind: 'created' | 'changed';
  /** Anson's one-line reason; null when it quotes a note this reader may not read. */
  reason: string | null;
  trigger: { type: string; ref: string | null } | null;
  occurredAt: string;
  /** A later undo reversed the change: the item no longer shows Anson's state. */
  undone: boolean;
  /** The item's state changed after Anson's change (by a person or the system). */
  superseded: boolean;
  /** At least one of those later changes was made by a person. */
  supersededByPerson: boolean;
  /** The event may be undone now (a member still has to be the reader): undoable, not undone, not
   * superseded. `undo.event` stays the authority and may still refuse. */
  undoable: boolean;
}

/** Who reads the marker, so a reason that quotes a note is left out for a reader of no memory. */
export interface MarkReader {
  role: BoardRoleName;
}

function mapMark(r: MarkRow, quotable: readonly string[]): AnsonMark | null {
  if (r.mark_id === null || r.mark_at === null) return null;
  const undone = r.mark_undone === true;
  const superseded = r.mark_superseded === true;
  return {
    eventId: Number(r.mark_id),
    kind: r.mark_type === 'item.created' ? 'created' : 'changed',
    reason: reasonQuotesNote(r.mark_reason, quotable) ? null : r.mark_reason,
    trigger:
      r.mark_trigger_type === null ? null : { type: r.mark_trigger_type, ref: r.mark_trigger_ref },
    occurredAt: r.mark_at.toISOString(),
    undone,
    superseded,
    supersededByPerson: superseded && r.mark_superseded_person === true,
    undoable: r.mark_undoable === true && !undone && !superseded,
  };
}

async function marksOf(
  db: Queryable,
  board: { id: string },
  reader: MarkReader,
  rows: readonly MarkRow[],
): Promise<(AnsonMark | null)[]> {
  const quotable = rows.some((r) => r.mark_reason !== null)
    ? await loadQuotableNotes(db, { id: board.id, role: reader.role })
    : [];
  return rows.map((r) => mapMark(r, quotable));
}

interface ItemRow {
  id: string;
  key: string;
  number: number;
  type: string;
  title: string;
  points: number | null;
  priority: string;
  labels: string[];
  rank: string;
  column_id: string;
  column_name: string;
  status_group: StatusGroup;
  sprint_id: string | null;
  parent_id: string | null;
  parent_key: string | null;
  parent_title: string | null;
  parent_type: string | null;
  assignee_id: string | null;
  assignee_username: string | null;
  assignee_name: string | null;
  assignee_kind: string | null;
  blocked_reason: string | null;
  blocked: boolean;
  done_at: Date | null;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
  version: number;
  criteria_total: number;
  criteria_done: number;
}

export interface ItemSummary {
  id: string;
  key: string;
  number: number;
  type: string;
  title: string;
  points: number | null;
  priority: string;
  labels: string[];
  rank: string;
  columnId: string;
  columnName: string;
  statusGroup: StatusGroup;
  /** The sprint the item is in; null for the backlog and for an archived sprint. */
  sprintId: string | null;
  parent: { id: string; key: string; title: string; type: string } | null;
  assignee: { id: string; username: string; displayName: string; kind: string } | null;
  blocked: boolean;
  blockedReason: string | null;
  doneAt: string | null;
  archived: boolean;
  criteria: { done: number; total: number };
  createdAt: string;
  updatedAt: string;
  version: number;
  /** Set only where a reader asked for it (the items API): the Anson marker's data. */
  ansonMark?: AnsonMark | null;
}

function mapItem(r: ItemRow): ItemSummary {
  return {
    id: r.id,
    key: r.key,
    number: r.number,
    type: r.type,
    title: r.title,
    points: r.points,
    priority: r.priority,
    labels: r.labels,
    rank: r.rank,
    columnId: r.column_id,
    columnName: r.column_name,
    statusGroup: r.status_group,
    sprintId: r.sprint_id,
    parent:
      r.parent_id === null
        ? null
        : {
            id: r.parent_id,
            key: r.parent_key ?? '',
            title: r.parent_title ?? '',
            type: r.parent_type ?? '',
          },
    assignee:
      r.assignee_id === null
        ? null
        : {
            id: r.assignee_id,
            username: r.assignee_username ?? '',
            displayName: r.assignee_name ?? '',
            kind: r.assignee_kind ?? 'human',
          },
    blocked: r.blocked,
    blockedReason: r.blocked_reason,
    doneAt: iso(r.done_at),
    archived: r.archived,
    criteria: { done: r.criteria_done, total: r.criteria_total },
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    version: r.version,
  };
}

export interface ItemFilters {
  search: SearchPlan;
  types?: string[];
  priorities?: string[];
  /** A user id, or `none` for unassigned. */
  assignee?: string;
  /** Every label listed must be on the item. */
  labels?: string[];
  /** A sprint id, `none` (backlog, or an archived sprint) or `active`. */
  sprint?: string;
  columns?: string[];
  /** The key of an epic: its children. An unknown key matches nothing. */
  epicKey?: string;
  blocked?: boolean;
  /** `false` hides archived items (default), `true` shows both, `only` shows just archived ones. */
  archived: 'false' | 'true' | 'only';
}

/** The keyset position of the last item sent: sort bucket, sort text, id. */
export const itemCursorShape = z.strictObject({
  b: z.number().int().min(0).max(2),
  o: z
    .string()
    .max(80)
    .regex(/^[0-9A-Za-z]*$/),
  i: z.uuid(),
});
export type ItemCursor = z.infer<typeof itemCursorShape>;

/**
 * `GET .../items`: filters AND together, order is the backlog order (rank, then id). For a key
 * search the order is "exact key first, then prefix keys by item number" (`ANS-12` leads, `ANS-120`
 * follows), then the full-text matches by `ts_rank` (best first), then item number.
 */
export async function listItems(
  db: Queryable,
  board: { id: string },
  filters: ItemFilters,
  page: { limit: number; after?: ItemCursor },
  marks?: MarkReader,
): Promise<{ items: ItemSummary[]; next: ItemCursor | null }> {
  const params: unknown[] = [board.id];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  const where: string[] = ['i.board_id = $1'];

  if (filters.archived === 'false') where.push('i.archived_at IS NULL');
  else if (filters.archived === 'only') where.push('i.archived_at IS NOT NULL');
  if (filters.types) where.push(`i.type = ANY(${bind(filters.types)}::text[])`);
  if (filters.priorities) where.push(`i.priority = ANY(${bind(filters.priorities)}::text[])`);
  if (filters.assignee !== undefined) {
    where.push(
      filters.assignee === 'none'
        ? 'i.assignee_id IS NULL'
        : `i.assignee_id = ${bind(filters.assignee)}::uuid`,
    );
  }
  if (filters.labels) where.push(`i.labels @> ${bind(filters.labels)}::text[]`);
  if (filters.sprint !== undefined) {
    if (filters.sprint === 'none') where.push('sp.id IS NULL');
    else if (filters.sprint === 'active') where.push("sp.state = 'active'");
    else where.push(`sp.id = ${bind(filters.sprint)}::uuid`);
  }
  if (filters.columns) where.push(`i.column_id = ANY(${bind(filters.columns)}::uuid[])`);
  if (filters.epicKey !== undefined) {
    where.push(
      `i.parent_id = (SELECT e.id FROM items e WHERE e.board_id = i.board_id AND e.key = ${bind(filters.epicKey)})`,
    );
  }
  if (filters.blocked !== undefined) {
    where.push(filters.blocked ? BLOCKED_SQL : `NOT ${BLOCKED_SQL}`);
  }

  let bucket = '0';
  let ord = 'i.rank';
  const search = filters.search;
  if (search.kind === 'nothing') where.push('FALSE');
  else if (search.kind === 'text') {
    where.push(`i.search @@ to_tsquery('english', ${bind(search.tsquery)})`);
  } else if (search.kind === 'key') {
    const like = `lower(i.key) LIKE ${bind(search.prefix)}`;
    // Keys first (exact, then prefix), then the full-text matches of the same text.
    const tsquery = search.tsquery === null ? null : bind(search.tsquery);
    where.push(
      tsquery === null ? like : `(${like} OR i.search @@ to_tsquery('english', ${tsquery}))`,
    );
    bucket = `(CASE WHEN lower(i.key) = ${bind(search.exact)}::text THEN 0 WHEN ${like} THEN 1 ELSE 2 END)`;
    ord = "lpad(i.number::text, 10, '0')";
    if (tsquery !== null) {
      // The full-text bucket goes by relevance (best first), then item number. The position is a
      // fixed-width digit string (a larger rank gives a smaller number), so the keyset text
      // comparison below is stable: the same row always has the same position.
      ord = `(CASE WHEN ${bucket} < 2 THEN lpad(i.number::text, 10, '0')
          ELSE lpad(greatest(0, 1000000000 - round(ts_rank(i.search, to_tsquery('english', ${tsquery})) * 1000000)::bigint)::text, 10, '0')
               || lpad(i.number::text, 10, '0') END)`;
    }
  }

  if (page.after !== undefined) {
    where.push(
      `(${bucket}, ${ord}, i.id) > (${bind(page.after.b)}::int, ${bind(page.after.o)}::text, ${bind(page.after.i)}::uuid)`,
    );
  }
  const limit = bind(page.limit + 1);
  const rows = await db.query<ItemRow & MarkRow & { sort_bucket: number; sort_ord: string }>(
    `SELECT ${ITEM_COLUMNS}${marks ? MARK_COLUMNS : ''}, ${bucket} AS sort_bucket, ${ord} AS sort_ord
       FROM ${ITEM_FROM}${marks ? MARK_JOIN : ''}
      WHERE ${where.join(' AND ')}
      ORDER BY sort_bucket, sort_ord, i.id
      LIMIT ${limit}`,
    params,
  );
  const more = rows.length > page.limit;
  const shown = more ? rows.slice(0, page.limit) : rows;
  const last = shown.at(-1);
  const found = marks ? await marksOf(db, board, marks, shown) : undefined;
  return {
    items: shown.map((r, n) => {
      const item = mapItem(r);
      return found === undefined ? item : { ...item, ansonMark: found[n] ?? null };
    }),
    next: more && last !== undefined ? { b: last.sort_bucket, o: last.sort_ord, i: last.id } : null,
  };
}

/** The id and key of an item of this board by key (case already folded), or undefined. */
export async function findItemId(
  db: Queryable,
  boardId: string,
  key: string,
): Promise<string | undefined> {
  const rows = await db.query<{ id: string }>(
    'SELECT id::text AS id FROM items WHERE board_id = $1 AND key = $2',
    [boardId, key],
  );
  return rows[0]?.id;
}

/** The type and title of a live (not archived) item of the board by its key, for a prompt that quotes it. */
export async function findLiveItemBrief(
  db: Queryable,
  boardId: string,
  key: string,
): Promise<{ type: string; title: string } | undefined> {
  const rows = await db.query<{ type: string; title: string }>(
    'SELECT type, title FROM items WHERE board_id = $1 AND key = $2 AND archived_at IS NULL',
    [boardId, key],
  );
  return rows[0];
}

export const LINK_LABELS = {
  blocks: { outgoing: 'blocks', incoming: 'is blocked by' },
  relates: { outgoing: 'relates to', incoming: 'relates to' },
  duplicates: { outgoing: 'duplicates', incoming: 'is duplicated by' },
} as const;

interface LinkRow {
  id: string;
  type: keyof typeof LINK_LABELS;
  outgoing: boolean;
  other_id: string;
  other_key: string;
  other_title: string;
  other_type: string;
  other_group: StatusGroup;
  other_archived: boolean;
  created_at: Date;
}

interface CommentRow {
  id: string;
  author_id: string;
  author_name: string;
  author_kind: string;
  body: string;
  created_at: Date;
  edited_at: Date | null;
  archived_at: Date | null;
  version: number;
  archived_by: string | null;
  archived_by_name: string | null;
}

export const RECENT_COMMENTS = 50;

export interface ItemDetail extends ItemSummary {
  description: string;
  criteria: { done: number; total: number; items: { id: string; text: string; done: boolean }[] };
  createdBy: { id: string; displayName: string } | null;
  sprint: { id: string; number: number; name: string; state: string } | null;
  childCount: number;
  links: {
    id: string;
    type: string;
    direction: 'outgoing' | 'incoming';
    /** The label from this item's side: "blocks" or "is blocked by". */
    label: string;
    item: {
      id: string;
      key: string;
      title: string;
      type: string;
      statusGroup: StatusGroup;
      archived: boolean;
    };
  }[];
  comments: {
    id: string;
    author: { id: string; displayName: string; kind: string };
    /** Null once the comment is archived: it shows as "removed" (its text stays in the history). */
    body: string | null;
    createdAt: string;
    editedAt: string | null;
    archived: boolean;
    archivedAt: string | null;
    archivedBy: { id: string; displayName: string } | null;
    version: number;
  }[];
  commentCount: number;
}

/** One item with its criteria, links in both directions, recent comments and the blocked flag. */
export async function getItemDetail(
  db: Queryable,
  boardId: string,
  key: string,
  marks?: MarkReader,
): Promise<ItemDetail | undefined> {
  const rows = await db.query<
    ItemRow &
      MarkRow & {
        description: string;
        criteria: unknown;
        created_by: string | null;
        created_by_name: string | null;
        sprint_number: number | null;
        sprint_name: string | null;
        sprint_state: string | null;
        child_count: number;
      }
  >(
    `SELECT ${ITEM_COLUMNS}, i.description, i.criteria, cb.id::text AS created_by,
            cb.display_name AS created_by_name, sp.number AS sprint_number, sp.name AS sprint_name,
            sp.state AS sprint_state,
            (SELECT count(*)::int FROM items ch WHERE ch.board_id = i.board_id AND ch.parent_id = i.id)
              AS child_count${marks ? MARK_COLUMNS : ''}
       FROM ${ITEM_FROM}${marks ? MARK_JOIN : ''}
       LEFT JOIN users cb ON cb.id = i.created_by
      WHERE i.board_id = $1 AND i.key = $2`,
    [boardId, key],
  );
  const row = rows[0];
  if (row === undefined) return undefined;

  const [links, comments, counted] = await Promise.all([
    db.query<LinkRow>(
      `SELECT l.id::text AS id, l.type, (l.from_item_id = $2) AS outgoing,
              o.id::text AS other_id, o.key AS other_key, o.title AS other_title,
              o.type AS other_type, oc.status_group AS other_group,
              o.archived_at IS NOT NULL AS other_archived, l.created_at
         FROM item_links l
         JOIN items o ON o.board_id = l.board_id
                     AND o.id = CASE WHEN l.from_item_id = $2 THEN l.to_item_id ELSE l.from_item_id END
         JOIN columns oc ON oc.board_id = o.board_id AND oc.id = o.column_id
        WHERE l.board_id = $1 AND l.removed_at IS NULL AND (l.from_item_id = $2 OR l.to_item_id = $2)
        ORDER BY l.created_at, l.id`,
      [boardId, row.id],
    ),
    db.query<CommentRow>(
      `SELECT cm.id::text AS id, cm.author_id::text AS author_id, au.display_name AS author_name,
              au.kind AS author_kind, cm.body, cm.created_at, cm.edited_at, cm.archived_at,
              cm.version, ab.actor_id::text AS archived_by, abu.display_name AS archived_by_name
         FROM comments cm
         JOIN users au ON au.id = cm.author_id
         LEFT JOIN LATERAL (
           SELECT e.actor_id FROM events e
            WHERE e.board_id = cm.board_id AND e.item_id = cm.item_id AND e.entity_id = cm.id
              AND e.type = 'comment.archived'
            ORDER BY e.id DESC LIMIT 1
         ) ab ON cm.archived_at IS NOT NULL
         LEFT JOIN users abu ON abu.id = ab.actor_id
        WHERE cm.board_id = $1 AND cm.item_id = $2
        ORDER BY cm.created_at DESC, cm.id DESC
        LIMIT ${RECENT_COMMENTS}`,
      [boardId, row.id],
    ),
    db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM comments WHERE board_id = $1 AND item_id = $2',
      [boardId, row.id],
    ),
  ]);

  // The blocked flag comes from the one domain rule; SQL (`BLOCKED_SQL`) is its list-side twin.
  const blockers: IncomingBlocker[] = links
    .filter((l) => l.type === 'blocks' && !l.outgoing)
    .map((l) => ({ statusGroup: l.other_group, archived: l.other_archived }));
  const blocked = isBlocked(row.blocked_reason, blockers);

  const summary = mapItem({ ...row, blocked });
  if (marks) {
    summary.ansonMark = (await marksOf(db, { id: boardId }, marks, [row]))[0] ?? null;
  }
  const criteriaItems = z
    .array(z.strictObject({ id: z.string(), text: z.string(), done: z.boolean() }))
    .catch([])
    .parse(row.criteria);
  return {
    ...summary,
    description: row.description,
    criteria: { ...summary.criteria, items: criteriaItems },
    createdBy:
      row.created_by === null
        ? null
        : { id: row.created_by, displayName: row.created_by_name ?? '' },
    sprint:
      row.sprint_id === null
        ? null
        : {
            id: row.sprint_id,
            number: row.sprint_number ?? 0,
            name: row.sprint_name ?? '',
            state: row.sprint_state ?? '',
          },
    childCount: row.child_count,
    links: links.map((l) => ({
      id: l.id,
      type: l.type,
      direction: l.outgoing ? 'outgoing' : 'incoming',
      label: LINK_LABELS[l.type][l.outgoing ? 'outgoing' : 'incoming'],
      item: {
        id: l.other_id,
        key: l.other_key,
        title: l.other_title,
        type: l.other_type,
        statusGroup: l.other_group,
        archived: l.other_archived,
      },
    })),
    comments: comments
      .map((c) => ({
        id: c.id,
        author: { id: c.author_id, displayName: c.author_name, kind: c.author_kind },
        body: c.archived_at === null ? c.body : null,
        createdAt: c.created_at.toISOString(),
        editedAt: iso(c.edited_at),
        archived: c.archived_at !== null,
        archivedAt: iso(c.archived_at),
        archivedBy:
          c.archived_by === null
            ? null
            : { id: c.archived_by, displayName: c.archived_by_name ?? '' },
        version: c.version,
      }))
      .reverse(),
    commentCount: counted[0]?.n ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Events: item history and the board feed
// ---------------------------------------------------------------------------------------------

export interface EventRow {
  id: string;
  occurred_at: Date;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  item_key: string | null;
  sprint_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
  actor_name: string | null;
  approved_by: string | null;
  trigger_type: string | null;
  trigger_ref: string | null;
  reason: string | null;
  run_id: string | null;
  command_id: string;
  undo_of: string | null;
  undoable: boolean;
  undone: boolean;
  changed_fields: string[];
  /** The event is about Anson memory (see `MEMORY_EVENT_SQL`). */
  memory_related: boolean;
  payload: unknown;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface EventEntry {
  id: number;
  occurredAt: string;
  type: string;
  entityType: string;
  entityId: string | null;
  itemId: string | null;
  itemKey: string | null;
  sprintId: string | null;
  entityVersion: number | null;
  actor: { type: string; id: string | null; displayName: string | null };
  approvedBy: string | null;
  trigger: { type: string; ref: string | null } | null;
  /** Anson's one-line reason (null for people). */
  reason: string | null;
  runId: string | null;
  commandId: string;
  /** The event this one reverses. */
  undoOf: number | null;
  undoable: boolean;
  /** Whether a later event already reversed this one. */
  undone: boolean;
  changedFields: string[];
  /** Before and after of each changed field, full text included (history only). */
  changes?: FieldChange[];
  extra?: unknown;
}

export const EVENT_SELECT = `
  e.id::text AS id, e.occurred_at, e.type, e.entity_type, e.entity_id::text AS entity_id,
  e.item_id::text AS item_id, it.key AS item_key, e.sprint_id::text AS sprint_id,
  e.entity_version, e.actor_type, e.actor_id::text AS actor_id, au.display_name AS actor_name,
  e.approved_by::text AS approved_by, e.trigger_type, e.trigger_ref, e.reason,
  e.run_id::text AS run_id, e.command_id::text AS command_id, e.undo_of::text AS undo_of,
  e.undoable,
  ${MEMORY_EVENT_SQL('e')} AS memory_related,
  ${undoneSql('e')} AS undone,
  ARRAY(
    SELECT k FROM jsonb_object_keys(
      CASE WHEN jsonb_typeof(e.payload->'before') = 'object' THEN e.payload->'before' ELSE '{}'::jsonb END
      || CASE WHEN jsonb_typeof(e.payload->'after') = 'object' THEN e.payload->'after' ELSE '{}'::jsonb END
    ) k ORDER BY k
  ) AS changed_fields`;

/** The joins an event row needs for its item key and actor name (the alias of events is `e`). */
export const EVENT_JOINS = `
  LEFT JOIN items it ON it.board_id = e.board_id AND it.id = e.item_id
  LEFT JOIN users au ON au.id = e.actor_id`;

const EVENT_FROM = `events e${EVENT_JOINS}`;

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The one place an event row becomes an API entry. `canSeeMemory` is whether the reader may read
 * Anson memory (`canReadMemory`): when not, the `reason` of an event about memory is left out,
 * because Anson's one-line reason may quote the note. Every read path that returns events (the
 * board feed, the item history, the activity feed) maps through here, so none can forget it. For
 * such a reader `quotable` (`loadQuotableNotes`) holds the board's notes: the reason of any other
 * event that quotes one is left out too (P3-30, design 4.4).
 */
export function mapEvent(
  r: EventRow,
  withChanges: boolean,
  canSeeMemory: boolean,
  quotable: readonly string[] = [],
): EventEntry {
  const entry: EventEntry = {
    id: Number(r.id),
    occurredAt: r.occurred_at.toISOString(),
    type: r.type,
    entityType: r.entity_type,
    entityId: r.entity_id,
    itemId: r.item_id,
    itemKey: r.item_key,
    sprintId: r.sprint_id,
    entityVersion: r.entity_version,
    actor: { type: r.actor_type, id: r.actor_id, displayName: r.actor_name },
    approvedBy: r.approved_by,
    trigger: r.trigger_type === null ? null : { type: r.trigger_type, ref: r.trigger_ref },
    reason:
      (r.memory_related && !canSeeMemory) || reasonQuotesNote(r.reason, quotable) ? null : r.reason,
    runId: r.run_id,
    commandId: r.command_id,
    undoOf: r.undo_of === null ? null : Number(r.undo_of),
    undoable: r.undoable,
    undone: r.undone,
    changedFields: r.changed_fields,
  };
  if (withChanges) {
    const payload = objectOf(r.payload);
    const before = objectOf(payload.before);
    const after = objectOf(payload.after);
    entry.changes = r.changed_fields.map((field) => ({
      field,
      before: before[field] ?? null,
      after: after[field] ?? null,
    }));
    if (payload.extra !== undefined) entry.extra = payload.extra;
  }
  return entry;
}

export const eventCursorShape = z.strictObject({
  id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
export type EventCursor = z.infer<typeof eventCursorShape>;

export interface EventFilters {
  /** Only events after this id (exclusive). */
  after?: number;
  /** An actor type (`user`, `anson`, `system`) or a user id. */
  actor?: string;
  itemId?: string;
  types?: string[];
}

const ACTOR_TYPES = new Set(['user', 'anson', 'system']);

/** Events of a board, newest first (`id` descending): `after` is a lower bound, the cursor an upper
 * bound, so a client that polls with `after=<last id seen>` gets what is new, newest first. With
 * `withChanges` each event carries the before and after of its fields (the item history); without,
 * only the names of the fields (the feed stays small however long a description edit was). */
export async function listEvents(
  db: Queryable,
  board: { id: string; role: BoardRoleName },
  filters: EventFilters,
  page: { limit: number; before?: EventCursor },
  withChanges: boolean,
): Promise<{ items: EventEntry[]; next: EventCursor | null }> {
  const params: unknown[] = [board.id];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  const where: string[] = ['e.board_id = $1'];
  if (filters.after !== undefined) where.push(`e.id > ${bind(filters.after)}::bigint`);
  if (page.before !== undefined) where.push(`e.id < ${bind(page.before.id)}::bigint`);
  if (filters.actor !== undefined) {
    where.push(
      ACTOR_TYPES.has(filters.actor)
        ? `e.actor_type = ${bind(filters.actor)}`
        : `e.actor_id = ${bind(filters.actor)}::uuid`,
    );
  }
  if (filters.itemId !== undefined) where.push(`e.item_id = ${bind(filters.itemId)}::uuid`);
  if (filters.types) where.push(`e.type = ANY(${bind(filters.types)}::text[])`);
  const limit = bind(page.limit + 1);
  const rows = await db.query<EventRow>(
    `SELECT ${EVENT_SELECT}${withChanges ? ', e.payload' : ', NULL::jsonb AS payload'}
       FROM ${EVENT_FROM}
      WHERE ${where.join(' AND ')}
      ORDER BY e.id DESC
      LIMIT ${limit}`,
    params,
  );
  const more = rows.length > page.limit;
  const shown = more ? rows.slice(0, page.limit) : rows;
  const last = shown.at(-1);
  const quotable = shown.some((r) => r.reason !== null) ? await loadQuotableNotes(db, board) : [];
  return {
    items: shown.map((r) => mapEvent(r, withChanges, canReadMemory(board.role), quotable)),
    next: more && last !== undefined ? { id: Number(last.id) } : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Sprints
// ---------------------------------------------------------------------------------------------

interface SprintRow {
  id: string;
  number: number;
  name: string;
  goal: string;
  state: 'planned' | 'active' | 'completed';
  start_date: string;
  end_date: string;
  started_at: Date | null;
  completed_at: Date | null;
  committed_points: number | null;
  committed_item_count: number | null;
  completed_points: number | null;
  completed_item_count: number | null;
  notes: string;
  start_no: number;
  version: number;
}

const SPRINT_COLUMNS = `
  s.id::text AS id, s.number, s.name, s.goal, s.state,
  to_char(s.start_date, 'YYYY-MM-DD') AS start_date, to_char(s.end_date, 'YYYY-MM-DD') AS end_date,
  s.started_at, s.completed_at, s.committed_points::float8 AS committed_points,
  s.committed_item_count, s.completed_points::float8 AS completed_points,
  s.completed_item_count, s.notes, s.start_no, s.version`;

export interface SprintSummary {
  id: string;
  number: number;
  name: string;
  goal: string;
  state: string;
  startDate: string;
  endDate: string;
  startedAt: string | null;
  completedAt: string | null;
  committedPoints: number | null;
  committedItemCount: number | null;
  completedPoints: number | null;
  completedItemCount: number | null;
  version: number;
}

function mapSprint(s: SprintRow): SprintSummary {
  return {
    id: s.id,
    number: s.number,
    name: s.name,
    goal: s.goal,
    state: s.state,
    startDate: s.start_date,
    endDate: s.end_date,
    startedAt: iso(s.started_at),
    completedAt: iso(s.completed_at),
    committedPoints: s.committed_points,
    committedItemCount: s.committed_item_count,
    completedPoints: s.completed_points,
    completedItemCount: s.completed_item_count,
    version: s.version,
  };
}

/** A real calendar date `YYYY-MM-DD` in years 1000 to 9999, so the `::date` cast cannot throw. */
export function isRealDate(value: string): boolean {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1000) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export const sprintCursorShape = z.strictObject({
  d: z.string().refine(isRealDate, { message: 'must be a real date' }),
  n: z.number().int().min(1).max(2_000_000_000),
});
export type SprintCursor = z.infer<typeof sprintCursorShape>;

/** Sprints of a board, newest first (start date, then number). Archived sprints are not listed. */
export async function listSprints(
  db: Queryable,
  board: { id: string },
  filters: { states?: string[] },
  page: { limit: number; after?: SprintCursor },
): Promise<{
  items: (SprintSummary & { itemCount: number; points: number })[];
  next: SprintCursor | null;
}> {
  const params: unknown[] = [board.id];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  const where = ['s.board_id = $1', 's.archived_at IS NULL'];
  if (filters.states) where.push(`s.state = ANY(${bind(filters.states)}::text[])`);
  if (page.after !== undefined) {
    where.push(
      `(s.start_date, s.number) < (${bind(page.after.d)}::date, ${bind(page.after.n)}::int)`,
    );
  }
  const limit = bind(page.limit + 1);
  const rows = await db.query<SprintRow & { item_count: number; points: number }>(
    `SELECT ${SPRINT_COLUMNS},
            (SELECT count(*)::int FROM items i
              WHERE i.board_id = s.board_id AND i.sprint_id = s.id AND i.archived_at IS NULL)
              AS item_count,
            (SELECT COALESCE(sum(i.points), 0)::float8 FROM items i
              WHERE i.board_id = s.board_id AND i.sprint_id = s.id AND i.archived_at IS NULL)
              AS points
       FROM sprints s
      WHERE ${where.join(' AND ')}
      ORDER BY s.start_date DESC, s.number DESC
      LIMIT ${limit}`,
    params,
  );
  const more = rows.length > page.limit;
  const shown = more ? rows.slice(0, page.limit) : rows;
  const last = shown.at(-1);
  return {
    items: shown.map((r) => ({ ...mapSprint(r), itemCount: r.item_count, points: r.points })),
    next: more && last !== undefined ? { d: last.start_date, n: last.number } : null,
  };
}

export interface SprintItem extends ItemSummary {
  /** In the commitment set of the current start (a started sprint), or what `sprint.start` would
   * commit now (a planned one): not Parking Lot, not already Done. */
  committed: boolean;
  /** A Done-group item that counts as completed (`countsAsCompleted`); false for a planned sprint. */
  completed: boolean;
}

export interface SprintDetail extends SprintSummary {
  notes: string;
  startNo: number;
  items: SprintItem[];
  commitments: {
    startNo: number;
    /** True for a planned sprint: what starting it now would commit, not stored rows. */
    projected: boolean;
    itemCount: number;
    points: number;
    items: {
      itemId: string;
      key: string;
      title: string;
      points: number | null;
      archived: boolean;
    }[];
  };
  totals: {
    itemCount: number;
    points: number;
    unestimated: number;
    completed: { itemCount: number; points: number; source: 'live' | 'stored' };
  };
  capacity: {
    workingDays: number;
    members: {
      userId: string;
      username: string;
      displayName: string;
      role: string;
      daysOff: number;
      focusFactor: number;
      availableDays: number;
      capacityDays: number;
    }[];
    team: { availableDays: number; capacityDays: number };
  };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** One sprint with its items, commitments and capacity; undefined when it is not on this board or is
 * archived. */
export async function getSprintDetail(
  db: Queryable,
  boardId: string,
  sprintId: string,
): Promise<SprintDetail | undefined> {
  const found = await db.query<SprintRow>(
    `SELECT ${SPRINT_COLUMNS} FROM sprints s
      WHERE s.board_id = $1 AND s.id = $2 AND s.archived_at IS NULL`,
    [boardId, sprintId],
  );
  const sprint = found[0];
  if (sprint === undefined) return undefined;
  const started = sprint.state !== 'planned';

  const [items, commitmentRows, board, people] = await Promise.all([
    db.query<ItemRow>(
      `SELECT ${ITEM_COLUMNS}
         FROM ${ITEM_FROM}
        WHERE i.board_id = $1 AND sp.id = $2 AND i.archived_at IS NULL
        ORDER BY i.rank, i.id`,
      [boardId, sprintId],
    ),
    started
      ? db.query<{
          item_id: string;
          key: string;
          title: string;
          points: number | null;
          archived: boolean;
        }>(
          `SELECT sc.item_id::text AS item_id, i.key, i.title, sc.points::float8 AS points,
                  i.archived_at IS NOT NULL AS archived
             FROM sprint_commitments sc
             JOIN items i ON i.board_id = sc.board_id AND i.id = sc.item_id
            WHERE sc.board_id = $1 AND sc.sprint_id = $2 AND sc.start_no = $3
            ORDER BY i.number`,
          [boardId, sprintId, sprint.start_no],
        )
      : Promise.resolve([]),
    db.query<{ working_days: number[] }>('SELECT working_days FROM boards WHERE id = $1', [
      boardId,
    ]),
    // The same people as `sprintCapacitySummary` (commands/sprint-planning.ts): active human Owners
    // and Members; a person with no row has the defaults.
    db.query<{
      user_id: string;
      username: string;
      display_name: string;
      role: string;
      days_off: number;
      focus_factor: number;
    }>(
      `SELECT u.id::text AS user_id, u.username, u.display_name, bm.role,
              COALESCE(c.days_off, 0)::float8 AS days_off,
              COALESCE(c.focus_factor, ${DEFAULT_FOCUS_FACTOR})::float8 AS focus_factor
         FROM board_members bm
         JOIN users u ON u.id = bm.user_id AND u.is_active AND u.kind = 'human'
         LEFT JOIN sprint_capacity c
           ON c.board_id = bm.board_id AND c.sprint_id = $2 AND c.user_id = bm.user_id
        WHERE bm.board_id = $1 AND bm.removed_at IS NULL AND bm.role IN ('owner', 'member')
        ORDER BY lower(u.display_name), u.id`,
      [boardId, sprintId],
    ),
  ]);

  const committedIds = new Set(commitmentRows.map((c) => c.item_id));
  const startedAt = sprint.started_at;
  const doneAts = new Map(items.map((r) => [r.id, r.done_at]));
  const sprintItems: SprintItem[] = items.map((r) => {
    const committed = started ? committedIds.has(r.id) : isCommitted(r.status_group);
    const completed =
      started &&
      startedAt !== null &&
      r.status_group === 'done' &&
      countsAsCompleted({ committed, doneAt: doneAts.get(r.id) ?? null }, startedAt);
    return { ...mapItem(r), committed, completed };
  });

  const pointsOf = (items: readonly { points: number | null }[]): number =>
    round1(items.reduce((sum, i) => sum + (i.points ?? 0), 0));
  const completedItems = sprintItems.filter((i) => i.completed);
  const projected = sprintItems.filter((i) => i.committed);
  const commitmentItems = started
    ? commitmentRows.map((c) => ({
        itemId: c.item_id,
        key: c.key,
        title: c.title,
        points: c.points,
        archived: c.archived,
      }))
    : projected.map((i) => ({
        itemId: i.id,
        key: i.key,
        title: i.title,
        points: i.points,
        archived: false,
      }));

  const workingDays = countWorkingDays(
    { startDate: sprint.start_date, endDate: sprint.end_date },
    board[0]?.working_days ?? [],
  );
  const members = people.map((p) => {
    const cap = memberCapacity(workingDays, { daysOff: p.days_off, focusFactor: p.focus_factor });
    return {
      userId: p.user_id,
      username: p.username,
      displayName: p.display_name,
      role: p.role,
      daysOff: cap.daysOff,
      focusFactor: cap.focusFactor,
      availableDays: cap.availableDays,
      capacityDays: cap.capacityDays,
    };
  });
  const stored = sprint.state === 'completed';

  return {
    ...mapSprint(sprint),
    notes: sprint.notes,
    startNo: sprint.start_no,
    items: sprintItems,
    commitments: {
      startNo: started ? sprint.start_no : 0,
      projected: !started,
      itemCount: commitmentItems.length,
      points: pointsOf(commitmentItems),
      items: commitmentItems,
    },
    totals: {
      itemCount: sprintItems.length,
      points: pointsOf(sprintItems),
      unestimated: sprintItems.filter((i) => i.points === null).length,
      completed: stored
        ? {
            itemCount: sprint.completed_item_count ?? 0,
            points: sprint.completed_points ?? 0,
            source: 'stored',
          }
        : { itemCount: completedItems.length, points: pointsOf(completedItems), source: 'live' },
    },
    capacity: {
      workingDays,
      members,
      team: teamCapacityTotal(
        workingDays,
        people.map((p) => ({ daysOff: p.days_off, focusFactor: p.focus_factor })),
      ),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The current sprint and the members
// ---------------------------------------------------------------------------------------------

export interface CurrentSprint {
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

/** The sprint a board is working on: the active one, else the next planned one. */
export async function currentSprint(
  db: Queryable,
  boardId: string,
): Promise<CurrentSprint | undefined> {
  const rows = await db.query<CurrentSprint>(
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

export interface MemberEntry {
  userId: string;
  username: string;
  displayName: string;
  kind: 'human' | 'anson';
  isActive: boolean;
  role: string;
  joinedAt: string;
  /** Days off and focus factor for the current sprint, when one was set. */
  capacity: { daysOff: number; focusFactor: number } | null;
}

/** The live members of a board with their capacity for the current sprint (`GET .../members`); `limit` caps the rows. */
export async function listBoardMembers(
  db: Queryable,
  boardId: string,
  limit: number | null = null,
): Promise<{
  items: MemberEntry[];
  sprint: { id: string; number: number; name: string; state: string } | null;
}> {
  const sprint = await currentSprint(db, boardId);
  const [members, capacity] = await Promise.all([
    db.query<{
      user_id: string;
      username: string;
      display_name: string;
      kind: 'human' | 'anson';
      is_active: boolean;
      role: string;
      joined_at: Date;
    }>(
      `SELECT u.id::text AS user_id, u.username, u.display_name, u.kind, u.is_active, m.role,
              m.created_at AS joined_at
         FROM board_members m JOIN users u ON u.id = m.user_id
        WHERE m.board_id = $1 AND m.removed_at IS NULL
        ORDER BY (u.kind = 'anson'), lower(u.display_name), u.id
        LIMIT $2::int`,
      [boardId, limit],
    ),
    sprint === undefined
      ? Promise.resolve<{ user_id: string; days_off: number; focus_factor: number }[]>([])
      : db.query<{ user_id: string; days_off: number; focus_factor: number }>(
          `SELECT user_id::text AS user_id, days_off::float8 AS days_off,
                  focus_factor::float8 AS focus_factor
             FROM sprint_capacity WHERE board_id = $1 AND sprint_id = $2`,
          [boardId, sprint.id],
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
  };
}

// ---------------------------------------------------------------------------------------------
// The board overview (the `board_overview` tool of Anson)
// ---------------------------------------------------------------------------------------------

/** The most item keys the overview lists in one group. */
export const OVERVIEW_KEYS = 25;

export interface BoardOverview {
  sprint: {
    id: string;
    number: number;
    name: string;
    goal: string;
    startDate: string;
    endDate: string;
    itemCount: number;
    points: number;
  } | null;
  /** Live items by status group (not archived). */
  counts: Record<StatusGroup, number>;
  blocked: { count: number; keys: string[] };
  wipBreaches: {
    columnId: string;
    name: string;
    statusGroup: StatusGroup;
    limit: number;
    count: number;
  }[];
  /** Committed items (in the active sprint) of an estimable type, not done, with no points. */
  unestimated: { count: number; keys: string[] };
  /** Work in progress or in review whose last event is older than the cutoff. */
  stale: { count: number; keys: string[] };
  pendingProposals: number;
}

export { staleCutoff };

/** Counts and key lists of one board for a first look; every list is cut by SQL to `OVERVIEW_KEYS`. */
export async function boardOverview(
  db: Queryable,
  boardId: string,
  now: Date,
): Promise<BoardOverview> {
  const board = await db.query<{ stale_days: number; working_days: number[]; timezone: string }>(
    'SELECT stale_days, working_days::int[] AS working_days, timezone FROM boards WHERE id = $1',
    [boardId],
  );
  const cutoff = staleCutoff(
    now,
    board[0]?.stale_days ?? 3,
    board[0]?.working_days ?? [],
    board[0]?.timezone ?? 'UTC',
  );
  const [sprint, counts, blocked, wip, unestimated, stale, pending] = await Promise.all([
    listSprints(
      { query: (t, v) => db.query(t, v) },
      { id: boardId },
      { states: ['active'] },
      { limit: 1 },
    ),
    db.query<{ status_group: StatusGroup; n: number }>(
      `SELECT c.status_group, count(*)::int AS n
         FROM items i JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
        WHERE i.board_id = $1 AND i.archived_at IS NULL GROUP BY c.status_group`,
      [boardId],
    ),
    db.query<{ key: string; n: number }>(
      `SELECT i.key, count(*) OVER ()::int AS n
         FROM items i JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
        WHERE i.board_id = $1 AND i.archived_at IS NULL AND c.status_group <> 'done' AND ${BLOCKED_SQL}
        ORDER BY i.number LIMIT ${OVERVIEW_KEYS}`,
      [boardId],
    ),
    db.query<{ id: string; name: string; status_group: StatusGroup; wip_limit: number; n: number }>(
      `SELECT c.id::text AS id, c.name, c.status_group, c.wip_limit,
              (SELECT count(*)::int FROM items i
                WHERE i.board_id = c.board_id AND i.column_id = c.id AND i.archived_at IS NULL) AS n
         FROM columns c
        WHERE c.board_id = $1 AND c.archived_at IS NULL AND c.wip_limit IS NOT NULL
        ORDER BY c.rank, c.id`,
      [boardId],
    ),
    db.query<{ key: string; n: number }>(
      `SELECT i.key, count(*) OVER ()::int AS n
         FROM items i JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
        JOIN sprints sp ON sp.board_id = i.board_id AND sp.id = i.sprint_id
        WHERE i.board_id = $1 AND i.archived_at IS NULL AND i.points IS NULL
          AND sp.state = 'active' AND sp.archived_at IS NULL AND i.type = ANY($2::text[])
          AND c.status_group IN ('todo', 'in_progress', 'review')
        ORDER BY i.number LIMIT ${OVERVIEW_KEYS}`,
      [boardId, [...ESTIMABLE_TYPES]],
    ),
    db.query<{ key: string; n: number }>(
      `SELECT i.key, count(*) OVER ()::int AS n
         FROM items i JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
        WHERE i.board_id = $1 AND i.archived_at IS NULL AND c.status_group IN ('in_progress', 'review')
          AND COALESCE((SELECT max(e.occurred_at) FROM events e
                         WHERE e.board_id = i.board_id AND e.item_id = i.id), i.created_at) < $2
        ORDER BY i.number LIMIT ${OVERVIEW_KEYS}`,
      [boardId, cutoff],
    ),
    db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM proposals WHERE board_id = $1 AND status = 'pending'`,
      [boardId],
    ),
  ]);
  const byGroup: Record<StatusGroup, number> = {
    todo: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    parking_lot: 0,
  };
  for (const row of counts) byGroup[row.status_group] = row.n;
  const active = sprint.items[0];
  const listed = (rows: { key: string; n: number }[]) => ({
    count: rows[0]?.n ?? 0,
    keys: rows.map((r) => r.key),
  });
  return {
    sprint:
      active === undefined
        ? null
        : {
            id: active.id,
            number: active.number,
            name: active.name,
            goal: active.goal,
            startDate: active.startDate,
            endDate: active.endDate,
            itemCount: active.itemCount,
            points: active.points,
          },
    counts: byGroup,
    blocked: listed(blocked),
    wipBreaches: wip
      .filter((c) => isOverWipLimit(c.n, c.wip_limit, 0))
      .map((c) => ({
        columnId: c.id,
        name: c.name,
        statusGroup: c.status_group,
        limit: c.wip_limit,
        count: c.n,
      })),
    unestimated: listed(unestimated),
    stale: listed(stale),
    pendingProposals: pending[0]?.n ?? 0,
  };
}
