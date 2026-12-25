import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { QueryResultRow } from 'pg';
import { applyCommand } from '../../src/server/commands/apply';
import { defineCommand } from '../../src/server/commands/define';
import { itemAssign } from '../../src/server/commands/items';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry, createRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { INTERNAL_UNDO_COMMANDS } from '../../src/server/commands/undo-commands';
import { ok } from '../../src/shared/result';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';
import { listen } from '../support/listen';

const U = {
  admin: '17000000-0000-4000-8000-000000000001',
  owner: '17000000-0000-4000-8000-000000000002',
  member: '17000000-0000-4000-8000-000000000003',
  member2: '17000000-0000-4000-8000-000000000004',
  viewer: '17000000-0000-4000-8000-000000000005',
  stranger: '17000000-0000-4000-8000-000000000006',
};
const RUN_ID = '57000000-0000-4000-8000-000000000001';
const START = new Date('2027-01-05T10:00:00.000Z');
const S1 = { startDate: '2027-01-04', endDate: '2027-01-15' };
const S2 = { startDate: '2027-01-18', endDate: '2027-01-29' };

let db: TestDb;
let clock: FakeClock;
let boardCounter = 0;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const admin = user(U.admin, 'admin');
const owner = user(U.owner);
const member = user(U.member);
const member2 = user(U.member2);
const ansonActor = (runId = RUN_ID): Actor => ({
  type: 'anson',
  runId,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Doing what was asked',
});
const system: Actor = { type: 'system', job: 'housekeeping' };

async function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock,
    requestId: 'req-undo',
    pool: db.app,
  };
  return executeCommand(name, input, ctx, commandRegistry);
}

async function rows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await db.owner.query<T>(sql, values)).rows;
}
async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  return ((await rows<{ v: T }>(sql, values))[0] as { v: T }).v;
}

interface EventRow {
  id: string;
  type: string;
  entity_id: string | null;
  item_id: string | null;
  sprint_id: string | null;
  actor_type: string;
  actor_id: string | null;
  trigger_type: string | null;
  run_id: string | null;
  undoable: boolean;
  undo_of: string | null;
  command_id: string;
  payload: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    snap?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  };
}
const EVENT_COLUMNS = `id::text as id, type, entity_id, item_id, sprint_id, actor_type, actor_id,
  trigger_type, run_id, undoable, undo_of::text as undo_of, command_id, payload`;

interface Team {
  key: string;
  id: string;
  columns: Record<string, string>;
}

async function addMember(boardId: string, userId: string, role: string) {
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)
     on conflict (board_id, user_id) do update set role = excluded.role, removed_at = null`,
    [boardId, userId, role, U.owner],
  );
}

async function team(): Promise<Team> {
  const key = `UD${++boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Board ${key}`,
      key,
      ...DEFAULT_BOARD_SETTINGS,
      timezone: 'Europe/Berlin',
      columns: [...DEFAULT_BOARD_COLUMNS],
    },
    owner,
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  await ansonMayDoAnything(db, id);
  await addMember(id, U.member, 'member');
  await addMember(id, U.member2, 'member');
  await addMember(id, U.viewer, 'viewer');
  const cols = await rows<{ id: string; name: string }>(
    'select id, name from columns where board_id = $1',
    [id],
  );
  return { key, id, columns: Object.fromEntries(cols.map((c) => [c.name, c.id])) };
}

async function must<T = Record<string, unknown>>(
  name: string,
  input: unknown,
  t: Team,
  actor: Actor = member,
): Promise<T> {
  const res = await exec(name, input, actor, t.key);
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`${name}: ${res.ok ? 'proposed' : `${res.error.code} ${res.error.message}`}`);
  }
  return res.value.value as T;
}

/** A failed command: its code, message and field messages. */
async function fails(name: string, input: unknown, actor: Actor, t: Team) {
  const res = await exec(name, input, actor, t.key);
  if (res.ok) throw new Error(`${name}: expected an error`);
  return res.error;
}

interface Undone {
  eventId: number;
  skippedFields: string[];
}
const undo = (t: Team, eventId: string | number, actor: Actor = member) =>
  must<Undone>('undo.event', { eventId: Number(eventId) }, t, actor);
const undoFails = (t: Team, eventId: string | number, actor: Actor = member) =>
  fails('undo.event', { eventId: Number(eventId) }, actor, t);

const eventsOfType = (t: Team, type: string, entityId?: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select ${EVENT_COLUMNS} from events
      where board_id = $1 and type = $2 and ($3::uuid is null or entity_id = $3)
      order by events.id`,
    [t.id, type, entityId ?? null],
  );
/** The newest event of a type (of one entity). */
async function latest(t: Team, type: string, entityId?: string): Promise<EventRow> {
  const all = await eventsOfType(t, type, entityId);
  const last = all[all.length - 1];
  if (last === undefined) throw new Error(`no ${type} event`);
  return last;
}
const eventsAfter = (t: Team, afterId: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select ${EVENT_COLUMNS} from events where board_id = $1 and id > $2 order by events.id`,
    [t.id, afterId],
  );
const lastEventId = (t: Team): Promise<string> =>
  scalar<string>('select coalesce(max(id), 0)::text as v from events where board_id = $1', [t.id]);

interface ItemOptions {
  type?: string;
  title?: string;
  points?: number;
  column?: string;
  sprintId?: string | null;
  parentId?: string;
  assigneeId?: string;
  criteria?: { text: string; done?: boolean }[];
  labels?: string[];
  description?: string;
  priority?: string;
}
async function mkItem(t: Team, o: ItemOptions = {}, actor: Actor = member): Promise<string> {
  const { column, sprintId, ...rest } = o;
  const v = await must<{ itemId: string }>(
    'item.create',
    {
      type: 'story',
      title: 'Story',
      ...rest,
      ...(sprintId === undefined || sprintId === null ? {} : { sprintId }),
      ...(column === undefined ? {} : { columnId: t.columns[column] }),
    },
    t,
    actor,
  );
  return v.itemId;
}

interface ItemRow {
  title: string;
  description: string;
  criteria: { id: string; text: string; done: boolean }[];
  points: string | null;
  priority: string;
  labels: string[];
  parent_id: string | null;
  blocked_reason: string | null;
  assignee_id: string | null;
  sprint_id: string | null;
  column_id: string;
  rank: string;
  version: number;
  archived_at: Date | null;
  done_at: Date | null;
}
const itemRow = (id: string): Promise<ItemRow> =>
  rows<ItemRow>(
    `select title, description, criteria, points::text, priority, labels, parent_id,
            blocked_reason, assignee_id, sprint_id, column_id, rank, version, archived_at, done_at
       from items where id = $1`,
    [id],
  ).then((r) => r[0] as ItemRow);
const version = async (id: string) => (await itemRow(id)).version;

/** Item ids of the board in rank order. */
const boardOrder = (t: Team): Promise<string[]> =>
  rows<{ id: string }>('select id from items where board_id = $1 order by rank, id', [t.id]).then(
    (r) => r.map((x) => x.id),
  );

interface SprintRow {
  state: string;
  start_date: string;
  end_date: string;
  name: string;
  goal: string;
  started_at: Date | null;
  completed_at: Date | null;
  committed_points: string | null;
  committed_item_count: number | null;
  completed_points: string | null;
  completed_item_count: number | null;
  start_no: number;
  archived_at: Date | null;
  version: number;
}
const sprintRow = (id: string): Promise<SprintRow> =>
  rows<SprintRow>(
    `select state, start_date::text, end_date::text, name, goal, started_at, completed_at,
            committed_points::text, committed_item_count, completed_points::text,
            completed_item_count, start_no, archived_at, version
       from sprints where id = $1`,
    [id],
  ).then((r) => r[0] as SprintRow);

const mkSprint = (t: Team, range = S1) =>
  must<{ sprintId: string; version: number }>('sprint.create', range, t);

const commitments = (sprintId: string) =>
  rows<{ item_id: string; start_no: number }>(
    'select item_id, start_no from sprint_commitments where sprint_id = $1 order by start_no, item_id',
    [sprintId],
  );

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user') =>
    db.owner.query(`insert into users (id, username, display_name, role) values ($1, $2, $2, $3)`, [
      id,
      name,
      role,
    ]);
  await insertUser(U.admin, 'ud-admin', 'admin');
  await insertUser(U.owner, 'ud-owner', 'user');
  await insertUser(U.member, 'ud-member', 'user');
  await insertUser(U.member2, 'ud-member2', 'user');
  await insertUser(U.viewer, 'ud-viewer', 'user');
  await insertUser(U.stranger, 'ud-stranger', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

// ---------------------------------------------------------------------------------------------

describe('registry and permissions', () => {
  it('registers undo.event and undo.run for members, closed to Anson; internal inverses are not registered', async () => {
    for (const name of ['undo.event', 'undo.run']) {
      expect(commandRegistry.get(name)).toMatchObject({
        minRole: 'member',
        ansonAllowed: false,
        systemMode: 'never',
        versioned: false,
      });
    }
    for (const def of INTERNAL_UNDO_COMMANDS) {
      expect(commandRegistry.get(def.name)).toBeUndefined();
      expect(def).toMatchObject({ ansonAllowed: false, systemMode: 'never', proposable: false });
    }
    // Nothing outside an undo can reach one, whoever asks.
    const t = await team();
    const res = await exec('undo.commentArchive', { commentId: randomUUID() }, owner, t.key);
    expect(res.ok ? 'ok' : res.error.code).toBe('internal');
  });

  it('lets members and Admins undo; refuses Viewers, strangers, Anson and the system', async () => {
    const t = await team();
    const a = await mkItem(t);
    const created = await latest(t, 'item.created', a);
    const input = { eventId: Number(created.id) };
    expect((await fails('undo.event', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await fails('undo.event', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await fails('undo.event', input, ansonActor(), t)).code).toBe('forbidden');
    expect((await fails('undo.event', input, system, t)).code).toBe('forbidden');
    expect((await fails('undo.run', { runId: RUN_ID }, user(U.viewer), t)).code).toBe('forbidden');
    expect((await fails('undo.run', { runId: RUN_ID }, ansonActor(), t)).code).toBe('forbidden');
    // Another member undoes someone else's change; so does an Admin who is no member.
    expect((await undo(t, created.id, member2)).eventId).toBe(Number(created.id));
    const b = await mkItem(t);
    expect((await undo(t, (await latest(t, 'item.created', b)).id, admin)).eventId).toBeGreaterThan(
      0,
    );
  });

  it('validates the input and reports unknown events and other boards as not_found', async () => {
    const t = await team();
    const other = await team();
    expect((await fails('undo.event', { eventId: 0 }, member, t)).code).toBe('validation_failed');
    expect((await fails('undo.event', { eventId: 1, x: 1 }, member, t)).code).toBe(
      'validation_failed',
    );
    expect((await fails('undo.run', { runId: 'nope' }, member, t)).code).toBe('validation_failed');
    expect((await undoFails(t, 999_999_999)).code).toBe('not_found');
    const foreign = await mkItem(other);
    const foreignEvent = await latest(other, 'item.created', foreign);
    expect((await undoFails(t, foreignEvent.id)).code).toBe('not_found');
    expect((await itemRow(foreign)).archived_at).toBeNull();
  });

  it('refuses events that are flagged not undoable', async () => {
    const t = await team();
    const boardCreated = await rows<{ id: string }>(
      `select id::text from events where board_id = $1 and type = 'board.created'`,
      [t.id],
    );
    const e = await undoFails(t, boardCreated[0]?.id ?? '0');
    expect(e).toMatchObject({ code: 'undo_conflict' });
    expect(e.message).toMatch(/cannot be undone/);
  });
});

describe('undo events', () => {
  it('writes the inverse as new events with undo_of, the actor of the undo and the pipeline rules', async () => {
    const t = await team();
    const a = await mkItem(t);
    const created = await latest(t, 'item.created', a);
    const before = await lastEventId(t);
    const out = await undo(t, created.id, member2);
    expect(out).toEqual({ eventId: Number(created.id), skippedFields: [] });
    expect((await itemRow(a)).archived_at).not.toBeNull();
    const written = await eventsAfter(t, before);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      type: 'item.archived',
      entity_id: a,
      actor_type: 'user',
      actor_id: U.member2,
      trigger_type: 'manual',
      undoable: true,
      undo_of: created.id,
    });
    // The original event is untouched (append-only) and the undo shares one command id.
    expect((await latest(t, 'item.created', a)).id).toBe(created.id);
  });

  it('sends one anson_board notification per undo event, on commit', async () => {
    const t = await team();
    const a = await mkItem(t);
    const created = await latest(t, 'item.created', a);
    const listener = await listen(db, 'anson_board');
    try {
      const before = await lastEventId(t);
      await undo(t, created.id);
      const written = await eventsAfter(t, before);
      expect(written).toHaveLength(1);
      const got = (await listener.waitFor(1)) as {
        boardId: string;
        eventId: number;
        type: string;
      }[];
      const mine = got.filter((m) => m.boardId === t.id && m.eventId > Number(before));
      expect(mine.map((m) => String(m.eventId))).toEqual(written.map((e) => e.id));
      expect(mine[0]).toMatchObject({ type: 'item.archived' });
      // A refused undo sends nothing.
      const count = (await listener.settle()).length;
      await undoFails(t, created.id);
      expect((await listener.settle()).length).toBe(count);
    } finally {
      await listener.stop();
    }
  });

  it('refuses a second undo, and allows undo of an undo, which restores the first change', async () => {
    const t = await team();
    const a = await mkItem(t);
    const created = await latest(t, 'item.created', a);
    await undo(t, created.id);
    const again = await undoFails(t, created.id);
    expect(again).toMatchObject({ code: 'undo_conflict' });
    expect(again.message).toMatch(/already/);

    const archived = await latest(t, 'item.archived', a);
    expect(archived.undo_of).toBe(created.id);
    await undo(t, archived.id); // undoes the undo
    expect((await itemRow(a)).archived_at).toBeNull();
    const unarchived = await latest(t, 'item.unarchived', a);
    expect(unarchived.undo_of).toBe(archived.id);
    // With the undo undone, the original change can be undone once more.
    await undo(t, created.id);
    expect((await itemRow(a)).archived_at).not.toBeNull();
    // ...but not the undo that was undone and is again undone: its own undo is alive.
    expect((await undoFails(t, created.id)).code).toBe('undo_conflict');
  });
});

describe('item.updated', () => {
  it('restores every field of one edit, criteria with their old ids', async () => {
    const t = await team();
    const epic1 = await mkItem(t, { type: 'epic', title: 'E1' });
    const epic2 = await mkItem(t, { type: 'epic', title: 'E2' });
    const a = await mkItem(t, {
      title: 'A',
      description: 'first',
      criteria: [{ text: 'c1', done: true }, { text: 'c2' }],
      points: 3,
      priority: 'low',
      labels: ['x'],
      parentId: epic1,
    });
    const original = await itemRow(a);
    await must(
      'item.update',
      {
        itemId: a,
        expectedVersion: 1,
        changes: {
          title: 'B',
          description: 'second',
          criteria: [{ id: original.criteria[1]?.id, text: 'c2' }, { text: 'c3' }],
          points: 5,
          priority: 'high',
          labels: ['y', 'z'],
          parentId: epic2,
          blockedReason: 'waiting',
        },
      },
      t,
    );
    const changed = await itemRow(a);
    expect(changed.criteria.map((c) => c.text)).toEqual(['c2', 'c3']);
    const ev = await latest(t, 'item.updated', a);
    const out = await undo(t, ev.id);
    expect(out.skippedFields).toEqual([]);
    const restored = await itemRow(a);
    expect(restored).toMatchObject({
      title: 'A',
      description: 'first',
      points: '3.0',
      priority: 'low',
      labels: ['x'],
      parent_id: epic1,
      blocked_reason: null,
    });
    // The removed criterion is back with its old id and its ticked state, in the old order.
    expect(restored.criteria).toEqual(original.criteria);
    expect(restored.version).toBe(changed.version + 1);
    const undoEvent = await latest(t, 'item.updated', a);
    expect(undoEvent.undo_of).toBe(ev.id);
    expect(undoEvent.payload.before).toMatchObject({ title: 'B', points: 5 });
    expect(undoEvent.payload.after).toMatchObject({ title: 'A', points: 3 });
  });

  it('skips a field that changed again, lists it, and refuses when nothing is left', async () => {
    const t = await team();
    const a = await mkItem(t, { title: 'A', points: 3 });
    await must(
      'item.update',
      { itemId: a, expectedVersion: 1, changes: { title: 'B', points: 5 } },
      t,
    );
    const first = await latest(t, 'item.updated', a);
    await must('item.update', { itemId: a, expectedVersion: 2, changes: { title: 'C' } }, t);
    const out = await undo(t, first.id);
    expect(out.skippedFields).toEqual(['title']);
    expect(await itemRow(a)).toMatchObject({ title: 'C', points: '3.0' });

    const b = await mkItem(t, { title: 'A' });
    await must('item.update', { itemId: b, expectedVersion: 1, changes: { title: 'B' } }, t);
    const only = await latest(t, 'item.updated', b);
    await must('item.update', { itemId: b, expectedVersion: 2, changes: { title: 'C' } }, t);
    const refused = await undoFails(t, only.id);
    expect(refused.code).toBe('undo_conflict');
    expect(await itemRow(b)).toMatchObject({ title: 'C', version: 3 });
  });

  it('replays through the rules: an archived parent is an undo conflict, not internal', async () => {
    const t = await team();
    const epic = await mkItem(t, { type: 'epic' });
    const a = await mkItem(t, { parentId: epic });
    await must('item.update', { itemId: a, expectedVersion: 1, changes: { parentId: null } }, t);
    const ev = await latest(t, 'item.updated', a);
    await must('item.archive', { itemId: epic, expectedVersion: 1 }, t);
    const e = await undoFails(t, ev.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/archived item cannot be a parent/);
    expect((await itemRow(a)).parent_id).toBeNull();
  });

  it('refuses to undo an edit of an archived item', async () => {
    const t = await team();
    const a = await mkItem(t, { title: 'A' });
    await must('item.update', { itemId: a, expectedVersion: 1, changes: { title: 'B' } }, t);
    const ev = await latest(t, 'item.updated', a);
    await must('item.archive', { itemId: a, expectedVersion: 2 }, t);
    expect((await undoFails(t, ev.id)).code).toBe('undo_conflict');
  });
});

describe('item.criterionToggled and item.assigned', () => {
  it('unticks a criterion; refuses when it changed again or was removed', async () => {
    const t = await team();
    const a = await mkItem(t, { criteria: [{ text: 'c1' }, { text: 'c2' }] });
    const [c1, c2] = (await itemRow(a)).criteria;
    await must(
      'item.toggleCriterion',
      { itemId: a, expectedVersion: 1, criterionId: c1?.id, done: true },
      t,
    );
    await undo(t, (await latest(t, 'item.criterionToggled', a)).id);
    expect((await itemRow(a)).criteria[0]?.done).toBe(false);

    await must(
      'item.toggleCriterion',
      { itemId: a, expectedVersion: 3, criterionId: c1?.id, done: true },
      t,
    );
    const ticked = await latest(t, 'item.criterionToggled', a);
    await must(
      'item.toggleCriterion',
      { itemId: a, expectedVersion: 4, criterionId: c1?.id, done: false },
      t,
    );
    expect((await undoFails(t, ticked.id)).code).toBe('undo_conflict');

    await must(
      'item.toggleCriterion',
      { itemId: a, expectedVersion: 5, criterionId: c2?.id, done: true },
      t,
    );
    const second = await latest(t, 'item.criterionToggled', a);
    await must(
      'item.update',
      { itemId: a, expectedVersion: 6, changes: { criteria: [{ id: c1?.id, text: 'c1' }] } },
      t,
    );
    const gone = await undoFails(t, second.id);
    expect(gone).toMatchObject({ code: 'undo_conflict' });
    expect(gone.message).toMatch(/removed/);
  });

  it('puts the earlier assignee back, also after an unassign, and refuses when changed again', async () => {
    const t = await team();
    const a = await mkItem(t);
    await must('item.assign', { itemId: a, expectedVersion: 1, assigneeId: U.member }, t);
    await undo(t, (await latest(t, 'item.assigned', a)).id);
    expect((await itemRow(a)).assignee_id).toBeNull();

    await must('item.assign', { itemId: a, expectedVersion: 3, assigneeId: U.member }, t);
    await must('item.assign', { itemId: a, expectedVersion: 4, assigneeId: null }, t);
    const unassigned = await latest(t, 'item.assigned', a);
    expect(unassigned.payload.after).toEqual({ assigneeId: null });
    await undo(t, unassigned.id); // the undo of "to null" assigns the person again
    expect((await itemRow(a)).assignee_id).toBe(U.member);

    await must('item.assign', { itemId: a, expectedVersion: 6, assigneeId: U.member2 }, t);
    const handedOver = await latest(t, 'item.assigned', a);
    await must('item.assign', { itemId: a, expectedVersion: 7, assigneeId: U.owner }, t);
    expect((await undoFails(t, handedOver.id)).code).toBe('undo_conflict');
  });

  it.each([
    ['became a Viewer', (b: string) => addMember(b, U.member2, 'viewer')],
    [
      'left the board',
      (b: string) =>
        db.owner
          .query(
            'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
            [b, U.member2],
          )
          .then(() => undefined),
    ],
  ])('reports an assignee who %s as an undo conflict with a plain reason', async (_n, change) => {
    const t = await team();
    await addMember(t.id, U.member2, 'member');
    const a = await mkItem(t, { assigneeId: U.member2 });
    await must('item.assign', { itemId: a, expectedVersion: 1, assigneeId: null }, t);
    const unassigned = await latest(t, 'item.assigned', a);
    await change(t.id);
    const e = await undoFails(t, unassigned.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/assigneeId must be an active member of this board/);
    expect((await itemRow(a)).assignee_id).toBeNull();
    await addMember(t.id, U.member2, 'member');
  });

  it('reports a deactivated assignee as an undo conflict', async () => {
    const t = await team();
    const gone = '17000000-0000-4000-8000-0000000000f1';
    await db.owner.query(
      `insert into users (id, username, display_name, role) values ($1, 'ud-gone', 'ud-gone', 'user')`,
      [gone],
    );
    await addMember(t.id, gone, 'member');
    const a = await mkItem(t, { assigneeId: gone });
    await must('item.assign', { itemId: a, expectedVersion: 1, assigneeId: null }, t);
    const ev = await latest(t, 'item.assigned', a);
    await db.owner.query('update users set is_active = false where id = $1', [gone]);
    expect((await undoFails(t, ev.id)).code).toBe('undo_conflict');
  });
});

describe('item.moved and item.ranked', () => {
  it('moves back to the old column (no rank change), and refuses once it moved again', async () => {
    const t = await team();
    const a = await mkItem(t);
    await must(
      'item.move',
      { itemId: a, expectedVersion: 1, columnId: t.columns['In Progress'] },
      t,
    );
    const first = await latest(t, 'item.moved', a);
    await undo(t, first.id);
    expect((await itemRow(a)).column_id).toBe(t.columns['To Do']);

    await must('item.move', { itemId: a, expectedVersion: 3, columnId: t.columns.Review }, t);
    const toReview = await latest(t, 'item.moved', a);
    await must('item.move', { itemId: a, expectedVersion: 4, columnId: t.columns.Done }, t);
    const e = await undoFails(t, toReview.id);
    expect(e).toMatchObject({ code: 'undo_conflict' });
    expect((await itemRow(a)).column_id).toBe(t.columns.Done);
  });

  it('restores the column and the place by neighbour, also after a rebalance renumbered the keys', async () => {
    const t = await team();
    const a = await mkItem(t, { title: 'A' });
    const b = await mkItem(t, { title: 'B' });
    const c = await mkItem(t, { title: 'C' });
    const original = await boardOrder(t);
    expect(original).toEqual([a, b, c]);
    await must(
      'item.move',
      {
        itemId: c,
        expectedVersion: 1,
        columnId: t.columns['In Progress'],
        position: { afterItemId: a },
      },
      t,
    );
    expect(await boardOrder(t)).toEqual([a, c, b]);
    const moved = await latest(t, 'item.moved', c);
    // A key past 64 characters is the housekeeping job's cue: the whole board is renumbered.
    const rank = (await itemRow(c)).rank;
    await db.owner.query('update items set rank = $2 where id = $1', [
      c,
      `${rank}${'1'.repeat(70)}`,
    ]);
    expect((await must<{ count: number }>('rank.rebalance', {}, t, system)).count).toBe(3);
    expect((await itemRow(c)).rank).toHaveLength(4);
    expect(await boardOrder(t)).toEqual([a, c, b]);

    const out = await undo(t, moved.id);
    expect(out.skippedFields).toEqual([]);
    expect(await boardOrder(t)).toEqual(original);
    expect((await itemRow(c)).column_id).toBe(t.columns['To Do']);
  });

  it('restores only the column when the place changed again, and lists the skipped part', async () => {
    const t = await team();
    const a = await mkItem(t, { title: 'A' });
    const b = await mkItem(t, { title: 'B' });
    const c = await mkItem(t, { title: 'C' });
    await must(
      'item.move',
      {
        itemId: c,
        expectedVersion: 1,
        columnId: t.columns['In Progress'],
        position: { afterItemId: a },
      },
      t,
    );
    const moved = await latest(t, 'item.moved', c);
    await must('item.rank', { itemId: c, expectedVersion: 2, position: { afterItemId: b } }, t);
    expect(await boardOrder(t)).toEqual([a, b, c]);
    const out = await undo(t, moved.id);
    expect(out.skippedFields).toEqual(['rank']);
    expect((await itemRow(c)).column_id).toBe(t.columns['To Do']);
    expect(await boardOrder(t)).toEqual([a, b, c]);
  });

  it('puts a ranked item back next to its old neighbour, and refuses when it moved again', async () => {
    const t = await team();
    const a = await mkItem(t, { title: 'A' });
    const b = await mkItem(t, { title: 'B' });
    const c = await mkItem(t, { title: 'C' });
    await must('item.rank', { itemId: a, expectedVersion: 1, position: { afterItemId: c } }, t);
    expect(await boardOrder(t)).toEqual([b, c, a]);
    const ranked = await latest(t, 'item.ranked', a);
    await undo(t, ranked.id); // A was first: its old place is named by its successor
    expect(await boardOrder(t)).toEqual([a, b, c]);

    await must('item.rank', { itemId: c, expectedVersion: 1, position: { beforeItemId: a } }, t);
    const second = await latest(t, 'item.ranked', c);
    await must('item.rank', { itemId: c, expectedVersion: 2, position: { afterItemId: b } }, t);
    expect((await undoFails(t, second.id)).code).toBe('undo_conflict');
  });

  it('reports an archived column as an undo conflict', async () => {
    const t = await team();
    const q = await must<{ columnId: string }>(
      'column.create',
      { name: 'Queue', statusGroup: 'in_progress', position: 5 },
      t,
      owner,
    );
    const a = await mkItem(t);
    await must('item.move', { itemId: a, expectedVersion: 1, columnId: q.columnId }, t);
    await must('item.move', { itemId: a, expectedVersion: 2, columnId: t.columns.Review }, t);
    // The second move left the queue: its "before" is the queue.
    const second = await latest(t, 'item.moved', a);
    expect(second.payload.before).toMatchObject({ columnId: q.columnId });
    await must(
      'column.archive',
      { columnId: q.columnId, expectedVersion: 1, moveItemsTo: t.columns['In Progress'] },
      t,
      owner,
    );
    const e = await undoFails(t, second.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/Column not found/);
  });
});

describe('item.sprintSet', () => {
  it('sets the old sprint, refuses after another change, and reports a completed or archived sprint', async () => {
    const t = await team();
    const s1 = await mkSprint(t, S1);
    const s2 = await mkSprint(t, S2);
    const a = await mkItem(t);
    await must('item.setSprint', { itemId: a, expectedVersion: 1, sprintId: s1.sprintId }, t);
    await undo(t, (await latest(t, 'item.sprintSet', a)).id);
    expect((await itemRow(a)).sprint_id).toBeNull();

    await must('item.setSprint', { itemId: a, expectedVersion: 3, sprintId: s1.sprintId }, t);
    const intoS1 = await latest(t, 'item.sprintSet', a);
    await must('item.setSprint', { itemId: a, expectedVersion: 4, sprintId: s2.sprintId }, t);
    expect((await undoFails(t, intoS1.id)).code).toBe('undo_conflict');

    // Out of S2 and back to the backlog; S2 is then completed by hand: the old sprint is frozen.
    const b = await mkItem(t);
    await must('item.setSprint', { itemId: b, expectedVersion: 1, sprintId: s2.sprintId }, t);
    await must('item.setSprint', { itemId: b, expectedVersion: 2, sprintId: null }, t);
    const out = await latest(t, 'item.sprintSet', b);
    await db.owner.query(
      `update sprints set state = 'completed', started_at = now(), completed_at = now(), start_no = 1
        where id = $1`,
      [s2.sprintId],
    );
    const e = await undoFails(t, out.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/completed sprint/i);

    // An archived sprint is gone as far as items are concerned.
    const c = await mkItem(t);
    await must('item.setSprint', { itemId: c, expectedVersion: 1, sprintId: s1.sprintId }, t);
    await must('item.setSprint', { itemId: c, expectedVersion: 2, sprintId: null }, t);
    const left = await latest(t, 'item.sprintSet', c);
    await db.owner.query('update sprints set archived_at = now() where id = $1', [s1.sprintId]);
    expect((await undoFails(t, left.id)).code).toBe('undo_conflict');
  });
});

describe('item.archived and item.unarchived', () => {
  it('unarchives an item with the children that went with it, and a child on its own', async () => {
    const t = await team();
    const epic = await mkItem(t, { type: 'epic' });
    const s1 = await mkItem(t, { parentId: epic });
    const s2 = await mkItem(t, { parentId: epic });
    await must('item.archive', { itemId: epic, expectedVersion: 1, archiveChildren: true }, t);
    const archivedEvent = await latest(t, 'item.archived', epic);
    expect(archivedEvent.payload.extra).toMatchObject({ childCount: 2 });
    // A child's own event brings back only the child, even while its parent is archived.
    await undo(t, (await latest(t, 'item.archived', s1)).id);
    expect((await itemRow(s1)).archived_at).toBeNull();
    expect((await itemRow(epic)).archived_at).not.toBeNull();
    // The parent's event brings back the parent and the child still archived with it.
    await undo(t, archivedEvent.id);
    for (const id of [epic, s1, s2]) expect((await itemRow(id)).archived_at).toBeNull();
  });

  it('archives again after an unarchive, with its children, and refuses other active children', async () => {
    const t = await team();
    const epic = await mkItem(t, { type: 'epic' });
    const s1 = await mkItem(t, { parentId: epic });
    await must('item.archive', { itemId: epic, expectedVersion: 1, archiveChildren: true }, t);
    await must('item.unarchive', { itemId: epic, expectedVersion: 2, archiveChildren: true }, t);
    const back = await latest(t, 'item.unarchived', epic);
    await undo(t, back.id);
    expect((await itemRow(epic)).archived_at).not.toBeNull();
    expect((await itemRow(s1)).archived_at).not.toBeNull();

    // A child that is active on its own blocks the undo of an unarchive that did not bring it.
    await must('item.unarchive', { itemId: epic, expectedVersion: await version(epic) }, t);
    const alone = await latest(t, 'item.unarchived', epic);
    await must('item.unarchive', { itemId: s1, expectedVersion: await version(s1) }, t);
    const e = await undoFails(t, alone.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/child items/);
  });

  it('archives an item that item.create made, unless it has children now', async () => {
    const t = await team();
    const epic = await mkItem(t, { type: 'epic' });
    const created = await latest(t, 'item.created', epic);
    await mkItem(t, { parentId: epic });
    const e = await undoFails(t, created.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/child items/);
    expect((await itemRow(epic)).archived_at).toBeNull();
  });
});

describe('item.linked and item.unlinked', () => {
  it('removes a link, links the pair again for an unlink, and undoes the undo', async () => {
    const t = await team();
    const a = await mkItem(t);
    const b = await mkItem(t);
    await must('item.link', { fromItemId: a, toItemId: b, type: 'blocks' }, t);
    const linked = await latest(t, 'item.linked', a);
    await undo(t, linked.id);
    const open = () =>
      scalar<number>(
        'select count(*)::int as v from item_links where board_id = $1 and removed_at is null',
        [t.id],
      );
    expect(await open()).toBe(0);
    const unlinked = await latest(t, 'item.unlinked', a);
    expect(unlinked.undo_of).toBe(linked.id);
    await undo(t, unlinked.id); // undo of the undo: the link is back (a new row)
    expect(await open()).toBe(1);
    const relinked = await latest(t, 'item.linked', a);
    expect(relinked.undo_of).toBe(unlinked.id);
    expect(relinked.payload.after).toMatchObject({ fromItemId: a, toItemId: b, type: 'blocks' });
  });

  it('refuses to relink when an end item was archived since, with a plain reason', async () => {
    const t = await team();
    const a = await mkItem(t);
    const b = await mkItem(t);
    const link = await must<{ linkId: string }>(
      'item.link',
      { fromItemId: a, toItemId: b, type: 'relates' },
      t,
    );
    await must('item.unlink', { linkId: link.linkId }, t);
    const unlinked = await latest(t, 'item.unlinked', a);
    await must('item.archive', { itemId: b, expectedVersion: 1 }, t);
    const e = await undoFails(t, unlinked.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/archived item cannot be linked/);
    const count = await scalar<number>(
      'select count(*)::int as v from item_links where removed_at is null and board_id = $1',
      [t.id],
    );
    expect(count).toBe(0);
  });

  it('refuses when the pair is linked again or the link is gone already', async () => {
    const t = await team();
    const a = await mkItem(t);
    const b = await mkItem(t);
    const link = await must<{ linkId: string }>(
      'item.link',
      { fromItemId: a, toItemId: b, type: 'relates' },
      t,
    );
    const linked = await latest(t, 'item.linked', a);
    await must('item.unlink', { linkId: link.linkId }, t);
    const unlinked = await latest(t, 'item.unlinked', a);
    expect((await undoFails(t, linked.id)).message).toMatch(/removed already/);
    await must('item.link', { fromItemId: b, toItemId: a, type: 'relates' }, t);
    expect((await undoFails(t, unlinked.id)).code).toBe('undo_conflict');
  });
});

describe('comments', () => {
  const comment = (t: Team, itemId: string, actor: Actor = member, body = 'first') =>
    must<{ commentId: string }>('comment.add', { itemId, body }, t, actor);
  const commentRow = (id: string) =>
    rows<{ body: string; archived_at: Date | null; version: number; edited_at: Date | null }>(
      'select body, archived_at, version, edited_at from comments where id = $1',
      [id],
    ).then(
      (r) =>
        r[0] as { body: string; archived_at: Date | null; version: number; edited_at: Date | null },
    );

  it('archives an added comment; only its author, an Owner or (for Anson) any member may', async () => {
    const t = await team();
    const a = await mkItem(t);
    const c = await comment(t, a);
    const added = await latest(t, 'comment.added', c.commentId);
    const stranger = await undoFails(t, added.id, member2);
    expect(stranger.code).toBe('undo_conflict');
    expect(stranger.message).toMatch(/author or an Owner/);
    expect((await commentRow(c.commentId)).archived_at).toBeNull();
    await undo(t, added.id, owner);
    expect((await commentRow(c.commentId)).archived_at).not.toBeNull();
    const archived = await latest(t, 'comment.archived', c.commentId);
    expect(archived).toMatchObject({ undo_of: added.id, undoable: true, item_id: a });

    // An Anson comment is undone by any member.
    const ai = await comment(t, a, ansonActor(), 'from Anson');
    const ansonAdded = await latest(t, 'comment.added', ai.commentId);
    await undo(t, ansonAdded.id, member2);
    expect((await commentRow(ai.commentId)).archived_at).not.toBeNull();
  });

  it('restores an archived comment through an internal unarchive, and the undo of that archives it', async () => {
    const t = await team();
    const a = await mkItem(t);
    const c = await comment(t, a);
    await must('comment.archive', { commentId: c.commentId, expectedVersion: 1 }, t);
    const archived = await latest(t, 'comment.archived', c.commentId);
    expect((await undoFails(t, archived.id, member2)).code).toBe('undo_conflict');
    await undo(t, archived.id);
    expect((await commentRow(c.commentId)).archived_at).toBeNull();
    const restored = await latest(t, 'comment.unarchived', c.commentId);
    expect(restored).toMatchObject({ undo_of: archived.id, undoable: true });
    expect(restored.payload).toMatchObject({
      before: { archived: true },
      after: { archived: false },
    });
    await undo(t, restored.id);
    expect((await commentRow(c.commentId)).archived_at).not.toBeNull();
    // The public registry has no way to unarchive a comment.
    expect(commandRegistry.get('comment.unarchive')).toBeUndefined();
  });

  it('puts the earlier text back, not limited to the author when an Owner or Admin undoes it', async () => {
    const t = await team();
    const a = await mkItem(t);
    const c = await comment(t, a, member, 'first');
    await must('comment.edit', { commentId: c.commentId, expectedVersion: 1, body: 'second' }, t);
    const edited = await latest(t, 'comment.edited', c.commentId);
    // Another member is not allowed; the Owner is, and so is an Admin who is no member.
    expect((await undoFails(t, edited.id, member2)).code).toBe('undo_conflict');
    await undo(t, edited.id, owner);
    expect((await commentRow(c.commentId)).body).toBe('first');
    const reverted = await latest(t, 'comment.edited', c.commentId);
    expect(reverted).toMatchObject({ undo_of: edited.id, actor_id: U.owner });
    expect(reverted.payload).toMatchObject({
      before: { body: 'second' },
      after: { body: 'first' },
    });
    // Undo of that undo puts the second text back; then the author edits again.
    await undo(t, reverted.id, admin);
    expect((await commentRow(c.commentId)).body).toBe('second');
    await must('comment.edit', { commentId: c.commentId, expectedVersion: 4, body: 'third' }, t);
    const e = await undoFails(t, edited.id, member);
    expect(e.code).toBe('undo_conflict');
  });

  it('refuses an edit undo when the text changed again, or the comment was removed', async () => {
    const t = await team();
    const a = await mkItem(t);
    const c = await comment(t, a);
    await must('comment.edit', { commentId: c.commentId, expectedVersion: 1, body: 'two' }, t);
    const edited = await latest(t, 'comment.edited', c.commentId);
    await must('comment.edit', { commentId: c.commentId, expectedVersion: 2, body: 'three' }, t);
    expect((await undoFails(t, edited.id)).message).toMatch(/edited again/);
    await must('comment.archive', { commentId: c.commentId, expectedVersion: 3 }, t);
    const latestEdit = await latest(t, 'comment.edited', c.commentId);
    expect((await undoFails(t, latestEdit.id)).message).toMatch(/removed/);
  });
});

describe('sprints: created, updated, capacity', () => {
  it('archives a planned sprint after taking its items out, and undoes the archive', async () => {
    const t = await team();
    const s = await mkSprint(t, S1);
    const a = await mkItem(t, { sprintId: s.sprintId });
    const b = await mkItem(t, { sprintId: s.sprintId });
    const created = await latest(t, 'sprint.created', s.sprintId);
    const before = await lastEventId(t);
    await undo(t, created.id);
    expect((await sprintRow(s.sprintId)).archived_at).not.toBeNull();
    for (const id of [a, b]) expect((await itemRow(id)).sprint_id).toBeNull();
    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.type)).toEqual([
      'item.sprintSet',
      'item.sprintSet',
      'sprint.archived',
    ]);
    expect(written.every((e) => e.undo_of === created.id)).toBe(true);

    // The undo of the archive brings the sprint back (its items stay out).
    const archived = written[2] as EventRow;
    await undo(t, archived.id);
    expect((await sprintRow(s.sprintId)).archived_at).toBeNull();
    expect((await latest(t, 'sprint.unarchived', s.sprintId)).undo_of).toBe(archived.id);
  });

  it('refuses to restore an archived sprint whose dates are taken, and to archive a started one', async () => {
    const t = await team();
    const s = await mkSprint(t, S1);
    await undo(t, (await latest(t, 'sprint.created', s.sprintId)).id);
    const archived = await latest(t, 'sprint.archived', s.sprintId);
    await mkSprint(t, S1); // the dates are free again
    const e = await undoFails(t, archived.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/overlap/);

    const started = await mkSprint(t, S2);
    await mkItem(t, { sprintId: started.sprintId });
    const createdEvent = await latest(t, 'sprint.created', started.sprintId);
    await must('sprint.start', { sprintId: started.sprintId, expectedVersion: started.version }, t);
    expect((await undoFails(t, createdEvent.id)).message).toMatch(/started/);
  });

  it('restores the fields of a sprint edit that still hold, with the overlap check for dates', async () => {
    const t = await team();
    const s = await mkSprint(t, S1);
    await must(
      'sprint.update',
      { sprintId: s.sprintId, expectedVersion: 1, name: 'Renamed', goal: 'Ship it' },
      t,
    );
    const first = await latest(t, 'sprint.updated', s.sprintId);
    await must('sprint.update', { sprintId: s.sprintId, expectedVersion: 2, goal: 'Other' }, t);
    const out = await undo(t, first.id);
    expect(out.skippedFields).toEqual(['goal']);
    expect(await sprintRow(s.sprintId)).toMatchObject({ name: 'Sprint 1', goal: 'Other' });

    // Dates: moving back onto a range another sprint took is an undo conflict.
    const moved = await mkSprint(t, S2);
    await must(
      'sprint.update',
      {
        sprintId: moved.sprintId,
        expectedVersion: 1,
        startDate: '2027-02-01',
        endDate: '2027-02-12',
      },
      t,
    );
    const dates = await latest(t, 'sprint.updated', moved.sprintId);
    await mkSprint(t, S2);
    const e = await undoFails(t, dates.id);
    expect(e.code).toBe('undo_conflict');
    expect((await sprintRow(moved.sprintId)).start_date).toBe('2027-02-01');
  });

  it('restores capacity without re-validating daysOff; a created row goes back to 0 and 0.8', async () => {
    const t = await team();
    const s = await mkSprint(t, S1); // ten working days
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 8, focusFactor: 0.5 },
      t,
    );
    const created = await latest(t, 'sprint.capacitySet', s.sprintId);
    expect(created.payload.extra).toMatchObject({ created: true });
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 2, focusFactor: 0.9 },
      t,
    );
    const second = await latest(t, 'sprint.capacitySet', s.sprintId);
    // The sprint shrinks to three working days: 8 days off is no longer valid for a new request.
    await db.owner.query(`update sprints set end_date = '2027-01-06' where id = $1`, [s.sprintId]);
    expect(
      (
        await fails(
          'sprint.setCapacity',
          { sprintId: s.sprintId, userId: U.member, daysOff: 8, focusFactor: 0.5 },
          member,
          t,
        )
      ).code,
    ).toBe('validation_failed');
    await undo(t, second.id);
    const capacity = () =>
      rows<{ days_off: string; focus_factor: string }>(
        'select days_off::text, focus_factor::text from sprint_capacity where sprint_id = $1 and user_id = $2',
        [s.sprintId, U.member],
      );
    expect(await capacity()).toEqual([{ days_off: '8.0', focus_factor: '0.50' }]);
    // The row the first event created cannot be deleted: it is reset.
    await undo(t, created.id);
    expect(await capacity()).toEqual([{ days_off: '0.0', focus_factor: '0.80' }]);
  });

  it('resets a created capacity row to 0 days off and focus 0.8, and refuses a changed row', async () => {
    const t = await team();
    const s = await mkSprint(t, S1);
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 1, focusFactor: 0.6 },
      t,
    );
    const created = await latest(t, 'sprint.capacitySet', s.sprintId);
    await undo(t, created.id);
    const rowsAfter = await rows<{ days_off: string; focus_factor: string }>(
      'select days_off::text, focus_factor::text from sprint_capacity where sprint_id = $1 and user_id = $2',
      [s.sprintId, U.member2],
    );
    expect(rowsAfter).toEqual([{ days_off: '0.0', focus_factor: '0.80' }]);
    const reset = await latest(t, 'sprint.capacitySet', s.sprintId);
    expect(reset).toMatchObject({ undo_of: created.id });
    expect(reset.payload.before).toEqual({ daysOff: 1, focusFactor: 0.6 });
    expect(reset.payload.after).toEqual({ daysOff: 0, focusFactor: 0.8 });

    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 3, focusFactor: 0.7 },
      t,
    );
    const set = await latest(t, 'sprint.capacitySet', s.sprintId);
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 4, focusFactor: 0.7 },
      t,
    );
    expect((await undoFails(t, set.id)).message).toMatch(/changed again/);
  });
});

describe('sprint.started', () => {
  /** A sprint with three items committed at its start. */
  async function started() {
    const t = await team();
    const s = await mkSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: s.sprintId });
    const b = await mkItem(t, { points: 5, sprintId: s.sprintId, column: 'In Progress' });
    const c = await mkItem(t, { points: 2, sprintId: s.sprintId });
    const out = await must<{ version: number }>(
      'sprint.start',
      { sprintId: s.sprintId, expectedVersion: s.version },
      t,
    );
    return { t, s, a, b, c, startVersion: out.version };
  }

  it('reverts to planned, keeps the commitment rows and start_no, and a restart writes a new set', async () => {
    const { t, s, a, b, c, startVersion } = await started();
    const startEvent = await latest(t, 'sprint.started', s.sprintId);
    expect(startEvent.undoable).toBe(true);
    expect(await sprintRow(s.sprintId)).toMatchObject({
      state: 'active',
      start_no: 1,
      committed_points: '10.0',
    });

    await undo(t, startEvent.id);
    expect(await sprintRow(s.sprintId)).toMatchObject({
      state: 'planned',
      started_at: null,
      committed_points: null,
      committed_item_count: null,
      completed_at: null,
      start_no: 1,
      version: startVersion + 1,
    });
    expect((await commitments(s.sprintId)).map((r) => [r.item_id, r.start_no]).sort()).toEqual(
      [a, b, c].map((id) => [id, 1]).sort(),
    );
    const reverted = await latest(t, 'sprint.startReverted', s.sprintId);
    expect(reverted).toMatchObject({ undo_of: startEvent.id, undoable: false });
    expect(reverted.payload.after).toMatchObject({ state: 'planned', startedAt: null });
    expect(reverted.payload.extra).toEqual({ startNo: 1 });
    // The sprint is planned again, so its scope can change, and the old event cannot be undone twice.
    expect((await undoFails(t, startEvent.id)).message).toMatch(/already/);
    expect((await undoFails(t, reverted.id)).message).toMatch(/cannot be undone/);

    // Restart: a new commitment set under start_no 2 with the scope as it is now.
    await must(
      'item.setSprint',
      { itemId: c, expectedVersion: await version(c), sprintId: null },
      t,
    );
    await must('sprint.start', { sprintId: s.sprintId, expectedVersion: startVersion + 1 }, t);
    expect(await sprintRow(s.sprintId)).toMatchObject({
      state: 'active',
      start_no: 2,
      committed_points: '8.0',
      committed_item_count: 2,
    });
    expect((await commitments(s.sprintId)).map((r) => [r.item_id, r.start_no]).sort()).toEqual(
      [...[a, b, c].map((id) => [id, 1]), [a, 2], [b, 2]].sort(),
    );
    // The first start was undone, so it cannot be undone again; the second can.
    expect((await undoFails(t, startEvent.id)).code).toBe('undo_conflict');
    const second = await latest(t, 'sprint.started', s.sprintId);
    await undo(t, second.id);
    expect((await sprintRow(s.sprintId)).start_no).toBe(2);
  });

  it('is refused once an item moved to Done, or items were added, removed or archived', async () => {
    const done = await started();
    await must(
      'item.move',
      { itemId: done.a, expectedVersion: await version(done.a), columnId: done.t.columns.Done },
      done.t,
    );
    const startEvent = await latest(done.t, 'sprint.started', done.s.sprintId);
    const e = await undoFails(done.t, startEvent.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/finished/);
    expect((await sprintRow(done.s.sprintId)).state).toBe('active');
    // Moving it back out of Done does not help: the event shows the item entered Done.
    await must(
      'item.move',
      { itemId: done.a, expectedVersion: await version(done.a), columnId: done.t.columns['To Do'] },
      done.t,
    );
    expect((await undoFails(done.t, startEvent.id)).code).toBe('undo_conflict');

    const added = await started();
    await mkItem(added.t, { sprintId: added.s.sprintId });
    const addedEvent = await latest(added.t, 'sprint.started', added.s.sprintId);
    expect((await undoFails(added.t, addedEvent.id)).message).toMatch(/added to or removed/);

    const removed = await started();
    await must(
      'item.setSprint',
      { itemId: removed.a, expectedVersion: await version(removed.a), sprintId: null },
      removed.t,
    );
    const removedEvent = await latest(removed.t, 'sprint.started', removed.s.sprintId);
    expect((await undoFails(removed.t, removedEvent.id)).code).toBe('undo_conflict');

    const archived = await started();
    await must(
      'item.archive',
      { itemId: archived.a, expectedVersion: await version(archived.a) },
      archived.t,
    );
    const archivedEvent = await latest(archived.t, 'sprint.started', archived.s.sprintId);
    expect((await undoFails(archived.t, archivedEvent.id)).code).toBe('undo_conflict');
  });

  it('ignores an item that was already Done at the start, and is refused when the sprint completed', async () => {
    const t = await team();
    const s = await mkSprint(t, S1);
    await mkItem(t, { points: 3, sprintId: s.sprintId });
    await mkItem(t, { points: 5, sprintId: s.sprintId, column: 'Done' }); // pre-done
    await must('sprint.start', { sprintId: s.sprintId, expectedVersion: s.version }, t);
    const startEvent = await latest(t, 'sprint.started', s.sprintId);
    await undo(t, startEvent.id); // the pre-done item does not block it
    expect((await sprintRow(s.sprintId)).state).toBe('planned');

    const u = await started();
    const startEvent2 = await latest(u.t, 'sprint.started', u.s.sprintId);
    await must(
      'sprint.complete',
      { sprintId: u.s.sprintId, expectedVersion: u.startVersion, defaultCarryOver: 'backlog' },
      u.t,
    );
    const e = await undoFails(u.t, startEvent2.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/not active/);
  });

  it('is not blocked by a scope change that was undone, nor by a re-rank inside Done', async () => {
    const { t, s, c } = await started();
    await must(
      'item.setSprint',
      { itemId: c, expectedVersion: await version(c), sprintId: null },
      t,
    );
    await undo(t, (await latest(t, 'item.sprintSet', c)).id); // back in the sprint
    expect((await itemRow(c)).sprint_id).toBe(s.sprintId);
    await undo(t, (await latest(t, 'sprint.started', s.sprintId)).id);
    expect((await sprintRow(s.sprintId)).state).toBe('planned');

    // An item that was Done at the start and is only re-ranked within Done does not count.
    const u = await team();
    const sp = await mkSprint(u, S1);
    const done = await mkItem(u, { sprintId: sp.sprintId, column: 'Done' });
    const other = await mkItem(u, { sprintId: sp.sprintId });
    await must('sprint.start', { sprintId: sp.sprintId, expectedVersion: sp.version }, u);
    await must(
      'item.move',
      {
        itemId: done,
        expectedVersion: await version(done),
        columnId: u.columns.Done,
        position: { afterItemId: other },
      },
      u,
    );
    expect((await latest(u, 'item.moved', done)).payload.snap).toMatchObject({ group: 'done' });
    await undo(u, (await latest(u, 'sprint.started', sp.sprintId)).id);
    expect((await sprintRow(sp.sprintId)).state).toBe('planned');
  });

  it('refuses when an item reached Done without an event, by the shared countsAsCompleted notion', async () => {
    const { t, s, a } = await started();
    const startEvent = await latest(t, 'sprint.started', s.sprintId);
    // done_at strictly after the start, as a restored backup or seeded history could leave it.
    await db.owner.query(`update items set column_id = $2, done_at = $3 where id = $1`, [
      a,
      t.columns.Done,
      new Date(START.getTime() + 60_000),
    ]);
    expect((await undoFails(t, startEvent.id)).message).toMatch(/finished/);
  });
});

describe('sprint.completed', () => {
  /** An active sprint with one finished item and two unfinished ones, completed with the carry-over
   * going to a sprint the completion creates. */
  async function completed(carry: 'next_sprint' | 'backlog' = 'next_sprint') {
    const t = await team();
    const s = await mkSprint(t, S1);
    const a = await mkItem(t, { title: 'A', points: 3, sprintId: s.sprintId });
    const b = await mkItem(t, {
      title: 'B',
      points: 5,
      sprintId: s.sprintId,
      column: 'In Progress',
    });
    const c = await mkItem(t, { title: 'C', points: 2, sprintId: s.sprintId });
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: s.sprintId, expectedVersion: s.version },
      t,
    );
    clock.set(new Date(START.getTime() + 3_600_000));
    await must(
      'item.move',
      { itemId: a, expectedVersion: await version(a), columnId: t.columns.Done },
      t,
    );
    clock.set(new Date(START.getTime() + 7_200_000));
    const done = await must<{ createdSprintId: string | null }>(
      'sprint.complete',
      { sprintId: s.sprintId, expectedVersion: started.version, defaultCarryOver: carry },
      t,
    );
    return { t, s, a, b, c, createdSprintId: done.createdSprintId };
  }

  it('restores carried items, reactivates the sprint and archives the sprint the completion created', async () => {
    const { t, s, a, b, c, createdSprintId } = await completed();
    expect(createdSprintId).not.toBeNull();
    const next = createdSprintId as string;
    expect(await sprintRow(s.sprintId)).toMatchObject({
      state: 'completed',
      completed_points: '3.0',
    });
    expect((await itemRow(b)).sprint_id).toBe(next);
    const event = await latest(t, 'sprint.completed', s.sprintId);
    const before = await lastEventId(t);

    await undo(t, event.id);
    expect(await sprintRow(s.sprintId)).toMatchObject({
      state: 'active',
      completed_at: null,
      completed_points: null,
      completed_item_count: null,
      start_no: 1,
      committed_points: '10.0',
    });
    expect((await itemRow(b)).sprint_id).toBe(s.sprintId);
    expect((await itemRow(c)).sprint_id).toBe(s.sprintId);
    expect((await itemRow(a)).sprint_id).toBe(s.sprintId); // Done items never left
    expect((await sprintRow(next)).archived_at).not.toBeNull();

    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.type).sort()).toEqual(
      ['item.sprintSet', 'item.sprintSet', 'sprint.archived', 'sprint.completionReverted'].sort(),
    );
    expect(written.every((e) => e.undo_of === event.id)).toBe(true);
    const carryUndo = written.filter((e) => e.type === 'item.sprintSet');
    for (const e of carryUndo) {
      expect(e).toMatchObject({ undoable: false, sprint_id: s.sprintId });
      expect(e.payload.after).toEqual({ sprintId: s.sprintId });
      expect(e.payload.extra).toEqual({ completionReverted: { sprintId: s.sprintId } });
    }
    // Metrics read the commitment set of the current start_no, which did not change.
    expect(await commitments(s.sprintId)).toHaveLength(3);
  });

  it('does not make the carry-over events or the created sprint undoable on their own', async () => {
    const { t, s, b, createdSprintId } = await completed();
    const carry = await latest(t, 'item.sprintSet', b);
    expect(carry.undoable).toBe(false);
    expect((await undoFails(t, carry.id)).message).toMatch(/cannot be undone/);
    const auto = await latest(t, 'sprint.created', createdSprintId as string);
    expect(auto.undoable).toBe(false);
    expect((await undoFails(t, auto.id)).code).toBe('undo_conflict');
    expect((await sprintRow(s.sprintId)).state).toBe('completed');
  });

  it('restores carry-over to the backlog and leaves a sprint with new items in place', async () => {
    const back = await completed('backlog');
    expect(back.createdSprintId).toBeNull();
    expect((await itemRow(back.b)).sprint_id).toBeNull();
    await undo(back.t, (await latest(back.t, 'sprint.completed', back.s.sprintId)).id);
    expect((await itemRow(back.b)).sprint_id).toBe(back.s.sprintId);

    const kept = await completed();
    const next = kept.createdSprintId as string;
    const extra = await mkItem(kept.t, { sprintId: next });
    await undo(kept.t, (await latest(kept.t, 'sprint.completed', kept.s.sprintId)).id);
    const row = await sprintRow(next);
    expect(row.archived_at).toBeNull();
    expect(row.state).toBe('planned');
    expect((await itemRow(extra)).sprint_id).toBe(next);
    expect((await itemRow(kept.b)).sprint_id).toBe(kept.s.sprintId);
  });

  it('is refused once a later sprint was started and completed, and leaves both sprints alone', async () => {
    const { t, s } = await completed('backlog');
    const s2 = await mkSprint(t, S2);
    const x = await mkItem(t, { points: 2, sprintId: s2.sprintId });
    clock.set(new Date(START.getTime() + 3 * 3_600_000));
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: s2.sprintId, expectedVersion: s2.version },
      t,
    );
    clock.set(new Date(START.getTime() + 4 * 3_600_000));
    await must(
      'item.move',
      { itemId: x, expectedVersion: await version(x), columnId: t.columns.Done },
      t,
    );
    await must(
      'sprint.complete',
      { sprintId: s2.sprintId, expectedVersion: started.version, defaultCarryOver: 'backlog' },
      t,
    );
    const event = await latest(t, 'sprint.completed', s.sprintId);
    const e = await undoFails(t, event.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/later sprint was started/);
    expect((await sprintRow(s.sprintId)).state).toBe('completed');
    expect((await sprintRow(s2.sprintId)).state).toBe('completed');
    expect((await itemRow(x)).sprint_id).toBe(s2.sprintId);
  });

  it('is refused when a sprint was created over the completed sprint dates, and changes nothing', async () => {
    const { t, s } = await completed('backlog');
    await mkSprint(t, { startDate: '2027-01-08', endDate: '2027-01-22' });
    const event = await latest(t, 'sprint.completed', s.sprintId);
    const before = await lastEventId(t);
    const snapshot = await sprintRow(s.sprintId);
    const e = await undoFails(t, event.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/overlap/);
    expect(await sprintRow(s.sprintId)).toEqual(snapshot);
    expect(await eventsAfter(t, before)).toEqual([]);
  });

  it('refuses to undo the start after the completion was undone only for real scope changes', async () => {
    const { t, s, b } = await completed();
    await undo(t, (await latest(t, 'sprint.completed', s.sprintId)).id);
    expect((await itemRow(b)).sprint_id).toBe(s.sprintId);
    // The completion and its undo cancel out: the items carried and restored are no scope change.
    // (Items finished since the start still block, as the moved-to-Done guard says.)
    const e = await undoFails(t, (await latest(t, 'sprint.started', s.sprintId)).id);
    expect(e.message).toMatch(/finished/);
    expect(e.message).not.toMatch(/added to or removed/);
  });

  it('does not pull a finished item of a completed successor back into the sprint', async () => {
    const { t, s, b, createdSprintId } = await completed();
    const next = createdSprintId as string;
    clock.set(new Date(START.getTime() + 3 * 3_600_000));
    const nextRow = await sprintRow(next);
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: next, expectedVersion: nextRow.version },
      t,
    );
    clock.set(new Date(START.getTime() + 4 * 3_600_000));
    await must(
      'item.move',
      { itemId: b, expectedVersion: await version(b), columnId: t.columns.Done },
      t,
    );
    clock.set(new Date(START.getTime() + 5 * 3_600_000));
    await must(
      'sprint.complete',
      { sprintId: next, expectedVersion: started.version, defaultCarryOver: 'backlog' },
      t,
    );
    const successor = await sprintRow(next);
    const event = await latest(t, 'sprint.completed', s.sprintId);
    expect((await undoFails(t, event.id)).message).toMatch(/later sprint was started/);
    expect((await sprintRow(s.sprintId)).state).toBe('completed');
    expect(await sprintRow(next)).toEqual(successor);
    expect((await itemRow(b)).sprint_id).toBe(next); // finished there, stays there
  });

  it('is not blocked by a later sprint whose start was undone', async () => {
    const { t, s, b, createdSprintId } = await completed();
    const next = createdSprintId as string;
    clock.set(new Date(START.getTime() + 3 * 3_600_000));
    await must(
      'sprint.start',
      { sprintId: next, expectedVersion: (await sprintRow(next)).version },
      t,
    );
    await undo(t, (await latest(t, 'sprint.started', next)).id);
    expect((await sprintRow(next)).started_at).toBeNull();
    await undo(t, (await latest(t, 'sprint.completed', s.sprintId)).id);
    expect((await sprintRow(s.sprintId)).state).toBe('active');
    expect((await itemRow(b)).sprint_id).toBe(s.sprintId);
  });

  it('is refused when another sprint is active or a carried item moved on', async () => {
    const other = await completed();
    await must(
      'sprint.start',
      {
        sprintId: other.createdSprintId,
        expectedVersion: (await sprintRow(other.createdSprintId as string)).version,
      },
      other.t,
    );
    const event = await latest(other.t, 'sprint.completed', other.s.sprintId);
    const e = await undoFails(other.t, event.id);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/Another sprint is active/);
    expect((await sprintRow(other.s.sprintId)).state).toBe('completed');

    const moved = await completed();
    const third = await mkSprint(moved.t, { startDate: '2027-02-15', endDate: '2027-02-26' });
    await must(
      'item.setSprint',
      { itemId: moved.b, expectedVersion: await version(moved.b), sprintId: third.sprintId },
      moved.t,
    );
    const movedEvent = await latest(moved.t, 'sprint.completed', moved.s.sprintId);
    expect((await undoFails(moved.t, movedEvent.id)).message).toMatch(/moved to another sprint/);
    expect((await itemRow(moved.b)).sprint_id).toBe(third.sprintId);
    expect((await sprintRow(moved.s.sprintId)).state).toBe('completed');
  });
});

describe('undo.run', () => {
  const RUN_A = '57000000-0000-4000-8000-0000000000a1';
  const RUN_B = '57000000-0000-4000-8000-0000000000a2';

  async function ansonRun(t: Team, runId: string) {
    const anson = ansonActor(runId);
    const item = await mkItem(t, { title: 'Draft' }, anson);
    await must(
      'item.update',
      { itemId: item, expectedVersion: 1, changes: { title: 'Better', points: 3 } },
      t,
      anson,
    );
    await must(
      'item.move',
      { itemId: item, expectedVersion: 2, columnId: t.columns['In Progress'] },
      t,
      anson,
    );
    await must('comment.add', { itemId: item, body: 'Moved it' }, t, anson);
    return item;
  }

  it('undoes every undoable event of a run, newest first, in one transaction', async () => {
    const t = await team();
    const item = await ansonRun(t, RUN_A);
    const runEvents = await rows<{ id: string; type: string }>(
      'select id::text, type from events where board_id = $1 and run_id = $2 and undoable order by id desc',
      [t.id, RUN_A],
    );
    expect(runEvents.map((e) => e.type)).toEqual([
      'comment.added',
      'item.moved',
      'item.updated',
      'item.created',
    ]);
    const before = await lastEventId(t);
    const out = await must<{ runId: string; undoneEventIds: number[]; skipped: unknown[] }>(
      'undo.run',
      { runId: RUN_A },
      t,
    );
    expect(out.undoneEventIds).toEqual(runEvents.map((e) => Number(e.id)));
    expect(out.skipped).toEqual([]);
    const undone = await itemRow(item);
    expect(undone.archived_at).not.toBeNull();
    expect(undone.title).toBe('Draft');
    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.undo_of)).toEqual(runEvents.map((e) => e.id));
    // All events of one transaction share a command id; the actor is the person who clicked.
    expect(new Set(written.map((e) => e.command_id)).size).toBe(1);
    expect(written.every((e) => e.actor_type === 'user' && e.actor_id === U.member)).toBe(true);
    // Nothing is left to undo.
    expect((await fails('undo.run', { runId: RUN_A }, member, t)).message).toMatch(/nothing/i);
    expect((await fails('undo.run', { runId: randomUUID() }, member, t)).code).toBe(
      'undo_conflict',
    );
  });

  it('applies nothing and lists every conflict when one event cannot be undone', async () => {
    const t = await team();
    const item = await ansonRun(t, RUN_B);
    // A person changes the title and archives the item afterwards: the update and the creation
    // conflict (the item is archived), the move could be undone alone.
    await must('item.archive', { itemId: item, expectedVersion: await version(item) }, t);
    const snapshot = await itemRow(item);
    const eventCount = await scalar<number>(
      'select count(*)::int as v from events where board_id = $1',
      [t.id],
    );
    const e = await fails('undo.run', { runId: RUN_B }, member, t);
    expect(e.code).toBe('undo_conflict');
    const paths = (e.fields ?? []).map((f) => f.path);
    const runIds = await rows<{ id: string; type: string }>(
      `select id::text, type from events where board_id = $1 and run_id = $2 and undoable
        order by id desc`,
      [t.id, RUN_B],
    );
    const byType = (type: string) => `events.${runIds.find((r) => r.type === type)?.id}`;
    expect(paths).toEqual(
      expect.arrayContaining([
        byType('item.moved'),
        byType('item.updated'),
        byType('item.created'),
      ]),
    );
    expect(paths).not.toContain(byType('comment.added')); // that one is fine alone
    for (const f of e.fields ?? []) expect(f.message).not.toBe('');
    // All or nothing: not even the comment was archived.
    expect(await itemRow(item)).toEqual(snapshot);
    expect(
      await scalar<number>(
        'select count(*)::int as v from comments where archived_at is not null and board_id = $1',
        [t.id],
      ),
    ).toBe(0);
    expect(
      await scalar<number>('select count(*)::int as v from events where board_id = $1', [t.id]),
    ).toBe(eventCount);
  });

  it('skips events of the run that were undone already', async () => {
    const t = await team();
    const runId = '57000000-0000-4000-8000-0000000000a3';
    const anson = ansonActor(runId);
    const item = await mkItem(t, { title: 'X' }, anson);
    await must(
      'item.update',
      { itemId: item, expectedVersion: 1, changes: { title: 'Y' } },
      t,
      anson,
    );
    await undo(t, (await latest(t, 'item.updated', item)).id);
    const out = await must<{ undoneEventIds: number[] }>('undo.run', { runId }, t);
    expect(out.undoneEventIds).toHaveLength(1);
    expect((await itemRow(item)).archived_at).not.toBeNull();
  });

  it('reports skipped fields of an event undone as part of a run', async () => {
    const t = await team();
    const runId = '57000000-0000-4000-8000-0000000000a4';
    const anson = ansonActor(runId);
    const item = await mkItem(t, { title: 'X', points: 2 });
    await must(
      'item.update',
      { itemId: item, expectedVersion: 1, changes: { title: 'Y', points: 5 } },
      t,
      anson,
    );
    await must('item.update', { itemId: item, expectedVersion: 2, changes: { title: 'Z' } }, t);
    const out = await must<{ skipped: { eventId: number; fields: string[] }[] }>(
      'undo.run',
      { runId },
      t,
    );
    expect(out.skipped).toEqual([expect.objectContaining({ fields: ['title'] })]);
    expect(await itemRow(item)).toMatchObject({ title: 'Z', points: '2.0' });
  });
});

describe('the pipeline carry-over', () => {
  it('returns internal when a command applies a child whose users it did not lock', async () => {
    const t = await team();
    const a = await mkItem(t);
    const parentInput = z.strictObject({ itemId: z.uuid(), assigneeId: z.uuid() });
    const build = (name: string, lock: boolean) =>
      defineCommand({
        name,
        input: parentInput,
        minRole: 'member',
        versionOf: null,
        lockUserIds: (i) => (lock ? [i.assigneeId] : []),
        async run(tx, ctx, input) {
          const ran = await applyCommand(
            tx,
            itemAssign,
            { itemId: input.itemId, expectedVersion: 1, assigneeId: input.assigneeId },
            ctx,
          );
          return ran.ok ? ok({ value: null, events: ran.value.events }) : ran;
        },
      });
    const registry = createRegistry([build('test.forgetsLock', false), build('test.locks', true)]);
    const ctx: CommandContext = {
      actor: member,
      boardKey: t.key,
      clock,
      requestId: 'req-lock',
      pool: db.app,
    };
    const logged: unknown[] = [];
    const bad = await executeCommand(
      'test.forgetsLock',
      { itemId: a, assigneeId: U.member2 },
      { ...ctx, logError: (e) => logged.push(e) },
      registry,
    );
    expect(bad.ok ? 'ok' : bad.error.code).toBe('internal');
    expect(String(logged[0])).toMatch(/not locked by the calling command/);
    const good = await executeCommand(
      'test.locks',
      { itemId: a, assigneeId: U.member2 },
      ctx,
      registry,
    );
    expect(good.ok).toBe(true);
    expect((await itemRow(a)).assignee_id).toBe(U.member2);
  });
});
