import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { itemSnap } from '../../src/server/commands/snap';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { runIdOn, withRun } from '../support/runs';
import type { TestDb } from '../support/db';

const U = {
  admin: '13000000-0000-4000-8000-000000000001',
  owner: '13000000-0000-4000-8000-000000000002',
  member: '13000000-0000-4000-8000-000000000003',
  viewer: '13000000-0000-4000-8000-000000000004',
  stranger: '13000000-0000-4000-8000-000000000005',
  otherOwner: '13000000-0000-4000-8000-000000000006',
  inactive: '13000000-0000-4000-8000-000000000007',
  member2: '13000000-0000-4000-8000-000000000008',
  removed: '13000000-0000-4000-8000-000000000009',
};
const RUN_ID = '53000000-0000-4000-8000-000000000001';
const START = new Date('2026-12-22T10:00:00.000Z');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let db: TestDb;
let clock: FakeClock;
let boardCounter = 0;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const anson: Actor = {
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Drafting for the team',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

async function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock,
    requestId: 'req-items',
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

const eventCount = (): Promise<number> => scalar<number>('select count(*)::int as v from events');
const boardVersion = (key: string): Promise<number> =>
  scalar<number>('select version as v from boards where key = $1', [key]);
const nextNumber = (key: string): Promise<number> =>
  scalar<number>(
    `select next_item_number as v from board_state
      where board_id = (select id from boards where key = $1)`,
    [key],
  );

interface ItemRow {
  id: string;
  key: string;
  number: number;
  type: string;
  title: string;
  description: string;
  criteria: { id: string; text: string; done: boolean }[];
  points: string | null;
  priority: string;
  assignee_id: string | null;
  labels: string[];
  sprint_id: string | null;
  parent_id: string | null;
  column_id: string;
  rank: string;
  blocked_reason: string | null;
  done_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  version: number;
  last_anson_event_id: string | null;
}

const itemRow = (id: string): Promise<ItemRow> =>
  rows<ItemRow>('select *, last_anson_event_id::text from items where id = $1', [id]).then(
    (r) => r[0] as ItemRow,
  );

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
  reason: string | null;
  run_id: string | null;
  undoable: boolean;
  command_id: string;
  occurred_at: Date;
  payload: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    snap?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  };
}

const eventsOf = (itemId: string, type?: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select id::text as id, type, entity_type, entity_id, item_id, entity_version, actor_type,
            actor_id, reason, run_id, undoable, command_id, occurred_at, payload
       from events where item_id = $1 and ($2::text is null or type = $2) order by id`,
    [itemId, type ?? null],
  );

async function addMember(boardId: string, userId: string, role: string, removed = false) {
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by, removed_at)
     values ($1, $2, $3, $4, $5)
     on conflict (board_id, user_id) do update set role = excluded.role, removed_at = $5`,
    [boardId, userId, role, U.owner, removed ? START : null],
  );
}

interface Team {
  key: string;
  id: string;
  columns: Record<string, string>;
}

/** A fresh board: Owner (creator), Anson (member), a member, a second member, a viewer and a
 * removed member. */
async function team(): Promise<Team> {
  const key = `IT${++boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Board ${key}`,
      key,
      timezone: 'Europe/Berlin',
      ...DEFAULT_BOARD_SETTINGS,
      columns: [...DEFAULT_BOARD_COLUMNS],
    },
    user(U.owner),
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  await ansonMayDoAnything(db, id);
  await addMember(id, U.member, 'member');
  await addMember(id, U.member2, 'member');
  await addMember(id, U.viewer, 'viewer');
  await addMember(id, U.removed, 'member', true);
  await addMember(id, U.inactive, 'member');
  const cols = await rows<{ id: string; name: string }>(
    'select id, name from columns where board_id = $1',
    [id],
  );
  return { key, id, columns: Object.fromEntries(cols.map((c) => [c.name, c.id])) };
}

interface Created {
  itemId: string;
  key: string;
  number: number;
  version: number;
}

async function create(
  t: Team,
  input: Record<string, unknown> = {},
  actor: Actor = user(U.member),
): Promise<Created> {
  const res = await exec(
    'item.create',
    { type: 'story', title: 'A story', ...input },
    actor,
    t.key,
  );
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`fixture item: ${res.ok ? 'proposed' : res.error.code}`);
  }
  return res.value.value as Created;
}

async function addSprint(t: Team, state: 'planned' | 'active' | 'completed', n = 1) {
  const res = await rows<{ id: string }>(
    `insert into sprints (board_id, number, name, state, start_date, end_date, started_at,
                          completed_at)
     values ($1, $2, $3, $4, '2026-12-01', '2026-12-14', $5, $6) returning id`,
    [
      t.id,
      n,
      `Sprint ${n}`,
      state,
      state === 'planned' ? null : START,
      state === 'completed' ? START : null,
    ],
  );
  return (res[0] as { id: string }).id;
}

const failure = (res: Awaited<ReturnType<typeof exec>>) => {
  if (res.ok) throw new Error('expected an error');
  return res.error;
};

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user', active = true) =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  await insertUser(U.admin, 'ic-admin', 'admin');
  await insertUser(U.owner, 'ic-owner', 'user');
  await insertUser(U.member, 'ic-member', 'user');
  await insertUser(U.viewer, 'ic-viewer', 'user');
  await insertUser(U.stranger, 'ic-stranger', 'user');
  await insertUser(U.otherOwner, 'ic-other-owner', 'user');
  await insertUser(U.inactive, 'ic-inactive', 'user', false);
  await insertUser(U.member2, 'ic-member2', 'user');
  await insertUser(U.removed, 'ic-removed', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

describe('registry entries', () => {
  it('registers the four item commands as Member commands open to Anson', () => {
    for (const [name, versioned] of [
      ['item.create', false],
      ['item.update', true],
      ['item.toggleCriterion', true],
      ['item.assign', true],
    ] as const) {
      const def = commandRegistry.get(name);
      expect({
        name,
        scope: def?.scope,
        minRole: def?.minRole,
        ansonAllowed: def?.ansonAllowed,
      }).toEqual({ name, scope: 'board', minRole: 'member', ansonAllowed: true });
      expect(def?.versioned).toBe(versioned);
      expect(def?.systemMode).toBe('never');
    }
  });
});

describe('item.create', () => {
  it('creates the item with defaults, a key from the counter, and one item.created event', async () => {
    const t = await team();
    const boardV = await boardVersion(t.key);
    const eventsBefore = await eventCount();
    const res = await exec(
      'item.create',
      { type: 'story', title: '  Export CSV  ' },
      user(U.member),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    const out = (res.ok && res.value.status === 'applied' ? res.value.value : null) as Created;
    expect(out).toMatchObject({ key: `${t.key}-1`, number: 1, version: 1 });

    const item = await itemRow(out.itemId);
    expect(item).toMatchObject({
      key: `${t.key}-1`,
      number: 1,
      type: 'story',
      title: 'Export CSV',
      description: '',
      criteria: [],
      points: null,
      priority: 'medium',
      assignee_id: null,
      labels: [],
      sprint_id: null,
      parent_id: null,
      column_id: t.columns['To Do'],
      blocked_reason: null,
      done_at: null,
      created_by: U.member,
      archived_at: null,
      version: 1,
      last_anson_event_id: null,
    });
    expect(item.created_at).toEqual(START);
    expect(item.updated_at).toEqual(START);
    expect(await nextNumber(t.key)).toBe(2);
    expect(await boardVersion(t.key)).toBe(boardV);

    expect(await eventCount()).toBe(eventsBefore + 1);
    const [ev] = await eventsOf(out.itemId);
    expect(ev).toMatchObject({
      type: 'item.created',
      entity_type: 'item',
      entity_id: out.itemId,
      item_id: out.itemId,
      entity_version: 1,
      actor_type: 'user',
      actor_id: U.member,
      undoable: true,
      occurred_at: START,
    });
    expect(ev?.payload.before).toEqual({});
    expect(ev?.payload.after).toMatchObject({
      key: `${t.key}-1`,
      number: 1,
      type: 'story',
      title: 'Export CSV',
      description: '',
      criteria: [],
      points: null,
      priority: 'medium',
      assigneeId: null,
      labels: [],
      sprintId: null,
      parentId: null,
      columnId: t.columns['To Do'],
    });
    expect(ev?.payload.snap).toEqual({
      group: 'todo',
      points: null,
      sprintId: null,
      archived: false,
      columnId: t.columns['To Do'],
    });
  });

  it('numbers items one by one, never reuses a key, and ranks each last', async () => {
    const t = await team();
    const a = await create(t);
    const b = await create(t);
    const c = await create(t);
    expect([a.number, b.number, c.number]).toEqual([1, 2, 3]);
    const [ra, rb, rc] = await Promise.all([a, b, c].map((x) => itemRow(x.itemId)));
    expect(ra!.rank < rb!.rank && rb!.rank < rc!.rank).toBe(true);
    // An archived item keeps its number: the next create goes on counting.
    await db.owner.query('update items set archived_at = $2 where id = $1', [c.itemId, START]);
    expect((await create(t)).number).toBe(4);
    expect(await nextNumber(t.key)).toBe(5);
  });

  it('gives parallel creates distinct numbers and ranks', async () => {
    const t = await team();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        exec(
          'item.create',
          { type: 'task', title: `Parallel ${i}` },
          user(i % 2 === 0 ? U.member : U.owner),
          t.key,
        ),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const items = await rows<{ number: number; rank: string }>(
      'select number, rank from items where board_id = $1 order by number',
      [t.id],
    );
    expect(items.map((i) => i.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new Set(items.map((i) => i.rank)).size).toBe(8);
    expect(await nextNumber(t.key)).toBe(9);
  });

  it('uses the first To Do column by default and the given column otherwise', async () => {
    const t = await team();
    const inReview = await create(t, { columnId: t.columns.Review });
    expect((await itemRow(inReview.itemId)).column_id).toBe(t.columns.Review);
    expect((await itemRow(inReview.itemId)).done_at).toBeNull();
    const done = await create(t, { columnId: t.columns.Done });
    const row = await itemRow(done.itemId);
    expect(row.column_id).toBe(t.columns.Done);
    expect(row.done_at).toEqual(START);
    const [ev] = await eventsOf(done.itemId);
    expect(ev?.payload.snap).toMatchObject({ group: 'done', columnId: t.columns.Done });
  });

  it('answers not_found for a column of another board, an unknown one or an archived one', async () => {
    const t = await team();
    const other = await team();
    const before = await nextNumber(t.key);
    for (const columnId of [other.columns['To Do'], randomUUID()]) {
      expect(
        failure(
          await exec('item.create', { type: 'story', title: 'x', columnId }, user(U.member), t.key),
        ).code,
      ).toBe('not_found');
    }
    await db.owner.query('update columns set archived_at = $2 where id = $1', [
      t.columns.Review,
      START,
    ]);
    expect(
      failure(
        await exec(
          'item.create',
          { type: 'story', title: 'x', columnId: t.columns.Review },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    expect(await nextNumber(t.key)).toBe(before);
  });

  it('places the item after or before a named item', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const afterA = await create(t, { title: 'afterA', position: { afterItemId: a.itemId } });
    const beforeA = await create(t, { title: 'beforeA', position: { beforeItemId: a.itemId } });
    const beforeB = await create(t, { title: 'beforeB', position: { beforeItemId: b.itemId } });
    const afterB = await create(t, { title: 'afterB', position: { afterItemId: b.itemId } });
    const order = await rows<{ title: string }>(
      'select title from items where board_id = $1 order by rank collate "C", id',
      [t.id],
    );
    expect(order.map((o) => o.title)).toEqual(['beforeA', 'A', 'afterA', 'beforeB', 'B', 'afterB']);
    expect([beforeA, afterA, beforeB, afterB].every((x) => x.version === 1)).toBe(true);
  });

  it('places the item next to its anchor instead of failing when the neighbours have equal ranks', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    await db.owner.query(
      'update items set rank = (select rank from items where id = $1) where id = $2',
      [a.itemId, b.itemId],
    );
    const x = await create(t, { title: 'X', position: { afterItemId: a.itemId } });
    const y = await create(t, { title: 'Y', position: { beforeItemId: b.itemId } });
    const order = await rows<{ id: string; rank: string }>(
      'select id, rank from items where board_id = $1 order by rank collate "C", id',
      [t.id],
    );
    const ids = order.map((o) => o.id);
    expect(ids.indexOf(x.itemId)).toBe(ids.indexOf(a.itemId) + 1);
    expect(ids.indexOf(y.itemId)).toBe(ids.indexOf(b.itemId) - 1);
  });

  it('answers not_found for a position item of another board and refuses both neighbours', async () => {
    const t = await team();
    const other = await team();
    const foreign = await create(other);
    const res = await exec(
      'item.create',
      { type: 'story', title: 'x', position: { afterItemId: foreign.itemId } },
      user(U.member),
      t.key,
    );
    expect(failure(res).code).toBe('not_found');
    const both = await exec(
      'item.create',
      {
        type: 'story',
        title: 'x',
        position: { afterItemId: randomUUID(), beforeItemId: randomUUID() },
      },
      user(U.member),
      t.key,
    );
    expect(failure(both).code).toBe('validation_failed');
  });

  it('stores a description up to 20,000 characters as written', async () => {
    const t = await team();
    const text = `# Heading\r\n\ttabbed <b>raw</b>\n${'x'.repeat(20000 - 40)}`;
    const item = await create(t, { description: text });
    expect((await itemRow(item.itemId)).description).toBe(text);
    const exact = await create(t, { description: 'é'.repeat(20000) });
    expect((await itemRow(exact.itemId)).description).toHaveLength(20000);
    const tooLong = await exec(
      'item.create',
      { type: 'story', title: 'x', description: 'x'.repeat(20001) },
      user(U.member),
      t.key,
    );
    expect(failure(tooLong).code).toBe('validation_failed');
  });

  it.each(['a\u0000b', 'a\u0007b', 'a\u007fb', 'a\u0085b'])(
    'rejects %j in a description with validation_failed, never internal',
    async (description) => {
      const t = await team();
      const before = await nextNumber(t.key);
      const res = await exec(
        'item.create',
        { type: 'story', title: 'x', description },
        user(U.member),
        t.key,
      );
      const error = failure(res);
      expect(error.code).toBe('validation_failed');
      expect(error.fields?.map((f) => f.path)).toEqual(['description']);
      expect(await nextNumber(t.key)).toBe(before);
    },
  );

  it('checks the parent rules and scopes the parent to the board', async () => {
    const t = await team();
    const epic = await create(t, { type: 'epic', title: 'Epic' });
    const story = await create(t, { type: 'story', title: 'Story', parentId: epic.itemId });
    expect((await itemRow(story.itemId)).parent_id).toBe(epic.itemId);
    const task = await create(t, { type: 'task', title: 'Task', parentId: story.itemId });
    expect((await itemRow(task.itemId)).parent_id).toBe(story.itemId);
    const [ev] = await eventsOf(task.itemId);
    expect(ev?.payload.after).toMatchObject({ parentId: story.itemId });

    const before = await nextNumber(t.key);
    for (const input of [
      { type: 'story', title: 'x', parentId: story.itemId },
      { type: 'epic', title: 'x', parentId: epic.itemId },
      { type: 'bug', title: 'x', parentId: task.itemId },
    ]) {
      expect(failure(await exec('item.create', input, user(U.member), t.key)).code).toBe(
        'invalid_parent',
      );
    }
    await db.owner.query('update items set archived_at = $2 where id = $1', [epic.itemId, START]);
    expect(
      failure(
        await exec(
          'item.create',
          { type: 'story', title: 'x', parentId: epic.itemId },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('invalid_parent');

    const other = await team();
    const foreign = await create(other, { type: 'epic', title: 'Foreign' });
    expect(
      failure(
        await exec(
          'item.create',
          { type: 'story', title: 'x', parentId: foreign.itemId },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    expect(
      failure(
        await exec(
          'item.create',
          { type: 'story', title: 'x', parentId: randomUUID() },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    expect(await nextNumber(t.key)).toBe(before);
  });

  it('accepts a planned or active sprint of this board and refuses others', async () => {
    const t = await team();
    const planned = await addSprint(t, 'planned', 1);
    const item = await create(t, { sprintId: planned, points: 3 });
    expect((await itemRow(item.itemId)).sprint_id).toBe(planned);
    const [ev] = await eventsOf(item.itemId);
    expect(ev?.payload.snap).toMatchObject({ sprintId: planned, points: 3 });
    const done = await addSprint(t, 'completed', 2);
    const res = await exec(
      'item.create',
      { type: 'story', title: 'x', sprintId: done },
      user(U.member),
      t.key,
    );
    expect(failure(res).code).toBe('invalid_state');
    const other = await team();
    const foreign = await addSprint(other, 'planned', 1);
    expect(
      failure(
        await exec(
          'item.create',
          { type: 'story', title: 'x', sprintId: foreign },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    const active = await addSprint(t, 'active', 3);
    expect((await create(t, { sprintId: active })).version).toBe(1);
  });

  it('requires an active, non-Anson, live member as assignee', async () => {
    const t = await team();
    expect((await itemRow((await create(t, { assigneeId: U.member2 })).itemId)).assignee_id).toBe(
      U.member2,
    );
    // The Owner can be assigned too; a Viewer is read-only and cannot (REQ-ITM-02.5).
    expect((await itemRow((await create(t, { assigneeId: U.owner })).itemId)).assignee_id).toBe(
      U.owner,
    );
    const before = await nextNumber(t.key);
    for (const assigneeId of [
      U.viewer,
      U.stranger,
      U.removed,
      U.inactive,
      ANSON_USER_ID,
      randomUUID(),
      U.admin,
    ]) {
      const error = failure(
        await exec('item.create', { type: 'story', title: 'x', assigneeId }, user(U.member), t.key),
      );
      expect(error.code).toBe('validation_failed');
      expect(error.fields?.map((f) => f.path)).toEqual(['assigneeId']);
    }
    expect(await nextNumber(t.key)).toBe(before);
  });

  it('checks labels, criteria, points and priority limits', async () => {
    const t = await team();
    const ten = Array.from({ length: 10 }, (_, i) => `l${i}`);
    expect((await itemRow((await create(t, { labels: ten })).itemId)).labels).toEqual(ten);
    const dup = await create(t, { labels: ['a', 'b', 'a'] });
    expect((await itemRow(dup.itemId)).labels).toEqual(['a', 'b']);
    const bad: Record<string, unknown>[] = [
      { labels: [...ten, 'extra'] },
      { labels: ['has space'] },
      { labels: ['x'.repeat(31)] },
      { criteria: Array.from({ length: 31 }, (_, i) => ({ text: `c${i}` })) },
      { criteria: [{ text: 'x'.repeat(301) }] },
      { criteria: [{ text: '   ' }] },
      { points: 4 },
      { priority: 'urgent' },
      { type: 'saga' },
      { title: '' },
      { title: 'x'.repeat(201) },
      { unknown: 1 },
    ];
    for (const extra of bad) {
      const res = await exec(
        'item.create',
        { type: 'story', title: 'x', ...extra },
        user(U.member),
        t.key,
      );
      expect({ extra, code: failure(res).code }).toEqual({ extra, code: 'validation_failed' });
    }
    const thirty = Array.from({ length: 30 }, (_, i) => ({ text: `c${i}`, done: i % 2 === 0 }));
    const full = await create(t, { criteria: thirty });
    const stored = (await itemRow(full.itemId)).criteria;
    expect(stored).toHaveLength(30);
    expect(new Set(stored.map((c) => c.id)).size).toBe(30);
    expect(stored.every((c) => UUID.test(c.id))).toBe(true);
    expect(stored.map((c) => [c.text, c.done])).toEqual(thirty.map((c) => [c.text, c.done]));
    const clash = randomUUID();
    const res = await exec(
      'item.create',
      {
        type: 'story',
        title: 'x',
        criteria: [
          { id: clash, text: 'a' },
          { id: clash, text: 'b' },
        ],
      },
      user(U.member),
      t.key,
    );
    expect(failure(res).fields?.[0]?.path).toBe('criteria.1.id');
  });

  it('answers not_found to a non-member, forbidden to a viewer, system and a missing board', async () => {
    const t = await team();
    const input = { type: 'story', title: 'x' };
    expect(failure(await exec('item.create', input, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.create', input, user(U.removed), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.create', input, user(U.otherOwner), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.create', input, user(U.member), 'NOPE')).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.create', input, user(U.viewer), t.key)).code).toBe('forbidden');
    expect(failure(await exec('item.create', input, system, t.key)).code).toBe('forbidden');
    expect(await rows('select 1 from items where board_id = $1', [t.id])).toHaveLength(0);
  });

  it('lets an Admin who is not a member act as Owner, and refuses an archived board', async () => {
    const t = await team();
    const item = await create(t, {}, user(U.admin, 'admin'));
    expect((await itemRow(item.itemId)).created_by).toBe(U.admin);
    await db.owner.query('update boards set archived_at = $2 where id = $1', [t.id, START]);
    expect(
      failure(await exec('item.create', { type: 'story', title: 'x' }, user(U.owner), t.key)).code,
    ).toBe('invalid_state');
  });

  it('records Anson as actor and points last_anson_event_id at the event', async () => {
    const t = await team();
    const item = await create(t, { title: 'Drafted' }, anson);
    const row = await itemRow(item.itemId);
    expect(row.created_by).toBe(ANSON_USER_ID);
    const [ev] = await eventsOf(item.itemId);
    expect(ev).toMatchObject({
      actor_type: 'anson',
      actor_id: ANSON_USER_ID,
      reason: 'Drafting for the team',
      run_id: runIdOn(t.key, RUN_ID),
    });
    expect(row.last_anson_event_id).toBe(ev?.id);
    const noReason = await exec(
      'item.create',
      { type: 'story', title: 'x' },
      { ...anson, reason: '  ' },
      t.key,
    );
    expect(failure(noReason).code).toBe('validation_failed');
  });

  it('writes nothing when the transaction fails after the item row', async () => {
    const t = await team();
    // The events trigger of the test refuses this item type, after the item row and the counter
    // were written, so the whole command must roll back.
    await db.owner.query(`
      create or replace function itc_fail() returns trigger language plpgsql as $$
      begin
        if new.type = 'item.created' and new.payload->'after'->>'title' = 'boom' then
          raise exception 'forced failure';
        end if;
        return new;
      end $$`);
    await db.owner.query(
      'create trigger itc_fail_trg before insert on events for each row execute function itc_fail()',
    );
    try {
      const res = await exec(
        'item.create',
        { type: 'story', title: 'boom' },
        user(U.member),
        t.key,
      );
      expect(failure(res).code).toBe('internal');
      expect(await nextNumber(t.key)).toBe(1);
      expect(await rows('select 1 from items where board_id = $1', [t.id])).toHaveLength(0);
    } finally {
      await db.owner.query('drop trigger itc_fail_trg on events');
      await db.owner.query('drop function itc_fail()');
    }
  });
});

describe('item.update', () => {
  it('edits fields, bumps the version by exactly 1 and writes one item.updated event', async () => {
    const t = await team();
    const item = await create(t, { sprintId: await addSprint(t, 'planned') });
    const boardV = await boardVersion(t.key);
    clock = fakeClock(new Date('2026-12-23T08:00:00.000Z'));
    const res = await exec(
      'item.update',
      {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: {
          title: '  New title ',
          description: 'New *text*',
          points: 5,
          priority: 'high',
          labels: ['b', 'a'],
          blockedReason: '  waiting for legal  ',
        },
      },
      user(U.member),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied', value: { version: 2 } } });
    const row = await itemRow(item.itemId);
    expect(row).toMatchObject({
      title: 'New title',
      description: 'New *text*',
      points: '5.0',
      priority: 'high',
      labels: ['b', 'a'],
      blocked_reason: 'waiting for legal',
      version: 2,
    });
    expect(row.updated_at).toEqual(new Date('2026-12-23T08:00:00.000Z'));
    expect(await boardVersion(t.key)).toBe(boardV);

    const events = await eventsOf(item.itemId, 'item.updated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity_version: 2, undoable: true, actor_type: 'user' });
    expect(events[0]?.payload.before).toEqual({
      title: 'A story',
      description: '',
      points: null,
      priority: 'medium',
      labels: [],
      blockedReason: null,
    });
    expect(events[0]?.payload.after).toEqual({
      title: 'New title',
      description: 'New *text*',
      points: 5,
      priority: 'high',
      labels: ['b', 'a'],
      blockedReason: 'waiting for legal',
    });
    expect(events[0]?.payload.extra).toEqual({
      fields: ['title', 'description', 'points', 'priority', 'labels', 'blockedReason'],
    });
    expect(events[0]?.payload.snap).toMatchObject({ group: 'todo', points: 5, archived: false });
  });

  it('returns version_conflict with the current values for a stale version and writes nothing', async () => {
    const t = await team();
    const item = await create(t);
    const first = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'First' } },
      user(U.member),
      t.key,
    );
    expect(first.ok).toBe(true);
    const events = await eventCount();
    const second = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Second', points: 8 } },
      user(U.member2),
      t.key,
    );
    const error = failure(second);
    expect(error.code).toBe('version_conflict');
    expect(error.current).toMatchObject({
      id: item.itemId,
      title: 'First',
      version: 2,
      points: null,
    });
    expect(await eventCount()).toBe(events);
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'First', version: 2 });
  });

  it('applies exactly one of two simultaneous edits from the same version', async () => {
    const t = await team();
    const item = await create(t);
    const results = await Promise.all(
      ['one', 'two'].map((title) =>
        exec(
          'item.update',
          { itemId: item.itemId, expectedVersion: 1, changes: { title } },
          user(U.member),
          t.key,
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error.code === 'version_conflict')).toHaveLength(1);
    expect((await itemRow(item.itemId)).version).toBe(2);
  });

  it('succeeds without a bump or an event when nothing changes', async () => {
    const t = await team();
    const item = await create(t, { labels: ['a'], priority: 'low', points: 2 });
    const events = await eventCount();
    const res = await exec(
      'item.update',
      {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: {
          title: 'A story',
          labels: ['a', 'a'],
          priority: 'low',
          points: 2,
          parentId: null,
          blockedReason: null,
        },
      },
      user(U.member),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied', value: { version: 1 } } });
    expect(await eventCount()).toBe(events);
    expect((await itemRow(item.itemId)).version).toBe(1);
  });

  it('refuses an empty change set and unknown keys', async () => {
    const t = await team();
    const item = await create(t);
    for (const changes of [{}, { key: 'X-1' }, { title: undefined }]) {
      const res = await exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: 1, changes },
        user(U.member),
        t.key,
      );
      expect(failure(res).code).toBe('validation_failed');
    }
  });

  it('adds, edits, reorders, ticks and removes criteria with stable ids', async () => {
    const t = await team();
    const item = await create(t, {
      criteria: [{ text: 'one' }, { text: 'two', done: true }, { text: 'three' }],
    });
    const [c1, c2, c3] = (await itemRow(item.itemId)).criteria as [
      { id: string; text: string; done: boolean },
      { id: string; text: string; done: boolean },
      { id: string; text: string; done: boolean },
    ];
    // Reorder, edit text, tick, add one, drop c2.
    const res = await exec(
      'item.update',
      {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: {
          criteria: [
            { id: c3.id, text: 'three, edited', done: true },
            { id: c1.id, text: 'one', done: false },
            { text: 'brand new' },
          ],
        },
      },
      user(U.member),
      t.key,
    );
    expect(res.ok).toBe(true);
    const stored = (await itemRow(item.itemId)).criteria;
    expect(stored.map((c) => [c.text, c.done])).toEqual([
      ['three, edited', true],
      ['one', false],
      ['brand new', false],
    ]);
    expect(stored[0]?.id).toBe(c3.id);
    expect(stored[1]?.id).toBe(c1.id);
    expect(UUID.test(stored[2]?.id ?? '')).toBe(true);
    expect([c1.id, c2.id, c3.id]).not.toContain(stored[2]?.id);
    const [ev] = await eventsOf(item.itemId, 'item.updated');
    expect(ev?.payload.before?.criteria).toEqual(
      [c1, c2, c3].map((c) => ({ id: c.id, text: c.text, done: c.done })),
    );
    expect(ev?.payload.after?.criteria).toEqual(stored);
    expect(ev?.payload.extra).toEqual({ fields: ['criteria'] });

    // Removing all of them is allowed.
    const cleared = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 2, changes: { criteria: [] } },
      user(U.member),
      t.key,
    );
    expect(cleared.ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria).toEqual([]);
  });

  it('refuses a repeated criterion id and a 31st criterion', async () => {
    const t = await team();
    const item = await create(t, { criteria: [{ text: 'one' }] });
    const [c1] = (await itemRow(item.itemId)).criteria as unknown as [{ id: string }];
    const run = async (criteria: unknown) =>
      failure(
        await exec(
          'item.update',
          { itemId: item.itemId, expectedVersion: 1, changes: { criteria } },
          user(U.member),
          t.key,
        ),
      );
    const twice = await run([
      { id: c1.id, text: 'x' },
      { id: c1.id, text: 'y' },
    ]);
    expect(twice.fields?.[0]?.path).toBe('changes.criteria.1.id');
    expect((await run(Array.from({ length: 31 }, () => ({ text: 'x' })))).code).toBe(
      'validation_failed',
    );
    expect((await itemRow(item.itemId)).version).toBe(1);
  });

  it('limits labels to 10 and refuses bad ones', async () => {
    const t = await team();
    const item = await create(t);
    const update = (labels: unknown, expectedVersion = 1) =>
      exec(
        'item.update',
        { itemId: item.itemId, expectedVersion, changes: { labels } },
        user(U.member),
        t.key,
      );
    const eleven = Array.from({ length: 11 }, (_, i) => `l${i}`);
    expect(failure(await update(eleven)).code).toBe('validation_failed');
    expect(failure(await update(['a b'])).code).toBe('validation_failed');
    expect((await update(eleven.slice(0, 10))).ok).toBe(true);
    expect((await update([], 2)).ok).toBe(true);
    expect((await itemRow(item.itemId)).labels).toEqual([]);
  });

  it('sets, changes and clears the parent under the type rules', async () => {
    const t = await team();
    const epic = await create(t, { type: 'epic', title: 'Epic' });
    const epic2 = await create(t, { type: 'epic', title: 'Epic 2' });
    const story = await create(t, { type: 'story', title: 'Story' });
    const task = await create(t, { type: 'task', title: 'Task' });
    const set = (id: string, v: number, parentId: string | null) =>
      exec(
        'item.update',
        { itemId: id, expectedVersion: v, changes: { parentId } },
        user(U.member),
        t.key,
      );

    expect((await set(story.itemId, 1, epic.itemId)).ok).toBe(true);
    expect((await itemRow(story.itemId)).parent_id).toBe(epic.itemId);
    const [ev] = await eventsOf(story.itemId, 'item.updated');
    expect(ev?.payload.before).toEqual({ parentId: null });
    expect(ev?.payload.after).toEqual({ parentId: epic.itemId });
    expect((await set(story.itemId, 2, epic2.itemId)).ok).toBe(true);
    expect((await set(task.itemId, 1, story.itemId)).ok).toBe(true);
    expect((await set(story.itemId, 3, null)).ok).toBe(true);
    expect((await itemRow(story.itemId)).parent_id).toBeNull();

    // Wrong parent types, an epic with a parent, and itself.
    expect(failure(await set(story.itemId, 4, task.itemId)).code).toBe('invalid_parent');
    expect(failure(await set(story.itemId, 4, story.itemId)).code).toBe('invalid_parent');
    expect(failure(await set(epic.itemId, 1, epic2.itemId)).code).toBe('invalid_parent');
    expect(failure(await set(task.itemId, 2, task.itemId)).code).toBe('invalid_parent');
    await db.owner.query('update items set archived_at = $2 where id = $1', [epic2.itemId, START]);
    expect(failure(await set(story.itemId, 4, epic2.itemId)).code).toBe('invalid_parent');
    expect((await itemRow(story.itemId)).version).toBe(4);
  });

  it('scopes every id to the board: an item or parent of another board is not_found', async () => {
    const t = await team();
    const other = await team();
    const mine = await create(t);
    const foreign = await create(other, { type: 'epic' });
    const res1 = await exec(
      'item.update',
      { itemId: foreign.itemId, expectedVersion: 1, changes: { title: 'x' } },
      user(U.member),
      t.key,
    );
    expect(failure(res1).code).toBe('not_found');
    const res2 = await exec(
      'item.update',
      { itemId: mine.itemId, expectedVersion: 1, changes: { parentId: foreign.itemId } },
      user(U.member),
      t.key,
    );
    expect(failure(res2).code).toBe('not_found');
    expect(
      failure(
        await exec(
          'item.update',
          { itemId: randomUUID(), expectedVersion: 1, changes: { title: 'x' } },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    expect((await itemRow(foreign.itemId)).version).toBe(1);
  });

  it('trims blockedReason, refuses a blank one and clears it with null', async () => {
    const t = await team();
    const item = await create(t);
    const set = (blockedReason: unknown, v: number) =>
      exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: v, changes: { blockedReason } },
        user(U.member),
        t.key,
      );
    for (const blank of ['', ' ', '\t\n ', '\u200b', '\u00a0 ']) {
      expect(failure(await set(blank, 1)).code).toBe('validation_failed');
    }
    expect(failure(await set('x'.repeat(501), 1)).code).toBe('validation_failed');
    expect(failure(await set('a\u0000b', 1)).code).toBe('validation_failed');
    expect(failure(await set('a\u0007b', 1)).code).toBe('validation_failed');
    expect((await itemRow(item.itemId)).blocked_reason).toBeNull();

    expect((await set('  line one\nline two\t ', 1)).ok).toBe(true);
    expect((await itemRow(item.itemId)).blocked_reason).toBe('line one\nline two');
    expect((await set('x'.repeat(500), 2)).ok).toBe(true);
    expect((await set(null, 3)).ok).toBe(true);
    expect((await itemRow(item.itemId)).blocked_reason).toBeNull();
    const events = await eventsOf(item.itemId, 'item.updated');
    expect(events.map((e) => e.payload.after)).toEqual([
      { blockedReason: 'line one\nline two' },
      { blockedReason: 'x'.repeat(500) },
      { blockedReason: null },
    ]);
  });

  it('keeps tabs and line breaks in a description but refuses other control characters', async () => {
    const t = await team();
    const item = await create(t);
    const set = (description: string, v: number) =>
      exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: v, changes: { description } },
        user(U.member),
        t.key,
      );
    for (const bad of ['a\u0000b', 'a\u001bb', 'a\u0085b']) {
      const error = failure(await set(bad, 1));
      expect(error.code).toBe('validation_failed');
      expect(error.fields?.[0]?.path).toBe('changes.description');
    }
    expect((await set('a\tb\r\nc\n', 1)).ok).toBe(true);
    expect((await itemRow(item.itemId)).description).toBe('a\tb\r\nc\n');
    expect((await set('', 2)).ok).toBe(true);
  });

  it('updates the snapshot points and clears points with null', async () => {
    const t = await team();
    const item = await create(t, { points: 13, columnId: t.columns['In Progress'] });
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { points: null } },
      user(U.member),
      t.key,
    );
    expect(res.ok).toBe(true);
    const [ev] = await eventsOf(item.itemId, 'item.updated');
    expect(ev?.payload.before).toEqual({ points: 13 });
    expect(ev?.payload.after).toEqual({ points: null });
    expect(ev?.payload.snap).toMatchObject({ group: 'in_progress', points: null });
  });

  it('refuses to edit an archived item', async () => {
    const t = await team();
    const item = await create(t);
    await db.owner.query('update items set archived_at = $2 where id = $1', [item.itemId, START]);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'x' } },
      user(U.member),
      t.key,
    );
    expect(failure(res).code).toBe('invalid_state');
    // A stale client still sees the conflict first.
    const stale = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 9, changes: { title: 'x' } },
      user(U.member),
      t.key,
    );
    expect(failure(stale).code).toBe('version_conflict');
  });

  it('answers not_found to a non-member, forbidden to a viewer and system, and allows Anson', async () => {
    const t = await team();
    const item = await create(t);
    const input = { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Changed' } };
    expect(failure(await exec('item.update', input, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.update', input, user(U.viewer), t.key)).code).toBe('forbidden');
    expect(failure(await exec('item.update', input, system, t.key)).code).toBe('forbidden');
    expect((await itemRow(item.itemId)).version).toBe(1);

    const res = await exec('item.update', input, anson, t.key);
    expect(res.ok).toBe(true);
    const [ev] = await eventsOf(item.itemId, 'item.updated');
    expect(ev).toMatchObject({ actor_type: 'anson', reason: 'Drafting for the team' });
    expect((await itemRow(item.itemId)).last_anson_event_id).toBe(ev?.id);
  });
});

describe('item.toggleCriterion', () => {
  async function withCriteria() {
    const t = await team();
    const item = await create(t, { criteria: [{ text: 'one' }, { text: 'two', done: true }] });
    const [c1, c2] = (await itemRow(item.itemId)).criteria as unknown as [
      { id: string },
      { id: string },
    ];
    return { t, item, c1: c1.id, c2: c2.id };
  }

  it('ticks a criterion, records its id and bumps the version by exactly 1', async () => {
    const { t, item, c1 } = await withCriteria();
    const boardV = await boardVersion(t.key);
    const res = await exec(
      'item.toggleCriterion',
      { itemId: item.itemId, expectedVersion: 1, criterionId: c1, done: true },
      user(U.member),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied', value: { version: 2 } } });
    const row = await itemRow(item.itemId);
    expect(row.version).toBe(2);
    expect(row.criteria.map((c) => [c.text, c.done])).toEqual([
      ['one', true],
      ['two', true],
    ]);
    expect(row.criteria[0]?.id).toBe(c1);
    expect(await boardVersion(t.key)).toBe(boardV);
    const events = await eventsOf(item.itemId, 'item.criterionToggled');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity_version: 2, undoable: true, actor_type: 'user' });
    expect(events[0]?.payload).toMatchObject({
      before: { done: false },
      after: { done: true },
      extra: { criterionId: c1 },
      snap: { group: 'todo', archived: false },
    });
  });

  it('unticks, and a repeated request is a no-op with no bump and no event', async () => {
    const { t, item, c1, c2 } = await withCriteria();
    const toggle = (criterionId: string, done: boolean, v: number) =>
      exec(
        'item.toggleCriterion',
        { itemId: item.itemId, expectedVersion: v, criterionId, done },
        user(U.member),
        t.key,
      );
    expect((await toggle(c2, false, 1)).ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria[1]?.done).toBe(false);
    const events = await eventCount();
    for (const [id, done] of [
      [c2, false],
      [c1, false],
    ] as const) {
      const again = await toggle(id, done, 2);
      expect(again).toMatchObject({ ok: true, value: { value: { version: 2 } } });
    }
    expect(await eventCount()).toBe(events);
    expect((await itemRow(item.itemId)).version).toBe(2);
  });

  it('answers not_found for an unknown criterion and for an item of another board', async () => {
    const { t, item } = await withCriteria();
    const other = await team();
    const foreign = await create(other, { criteria: [{ text: 'x' }] });
    const foreignCriterion = (await itemRow(foreign.itemId)).criteria[0]?.id;
    const bad = [
      { itemId: item.itemId, criterionId: randomUUID() },
      { itemId: item.itemId, criterionId: foreignCriterion },
      { itemId: foreign.itemId, criterionId: foreignCriterion },
    ];
    for (const part of bad) {
      const res = await exec(
        'item.toggleCriterion',
        { ...part, expectedVersion: 1, done: true },
        user(U.member),
        t.key,
      );
      expect(failure(res).code).toBe('not_found');
    }
    expect((await itemRow(foreign.itemId)).criteria[0]?.done).toBe(false);
  });

  it('returns version_conflict with current values for a stale version', async () => {
    const { t, item, c1 } = await withCriteria();
    await exec(
      'item.toggleCriterion',
      { itemId: item.itemId, expectedVersion: 1, criterionId: c1, done: true },
      user(U.member),
      t.key,
    );
    const events = await eventCount();
    const stale = failure(
      await exec(
        'item.toggleCriterion',
        { itemId: item.itemId, expectedVersion: 1, criterionId: c1, done: false },
        user(U.member2),
        t.key,
      ),
    );
    expect(stale.code).toBe('version_conflict');
    expect(stale.current).toMatchObject({ id: item.itemId, version: 2 });
    expect((stale.current as { criteria: { done: boolean }[] }).criteria[0]?.done).toBe(true);
    expect(await eventCount()).toBe(events);
  });

  it('applies the permission rules, the archived rule and Anson', async () => {
    const { t, item, c1 } = await withCriteria();
    const input = { itemId: item.itemId, expectedVersion: 1, criterionId: c1, done: true };
    expect(failure(await exec('item.toggleCriterion', input, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.toggleCriterion', input, user(U.viewer), t.key)).code).toBe(
      'forbidden',
    );
    expect(failure(await exec('item.toggleCriterion', input, system, t.key)).code).toBe(
      'forbidden',
    );
    expect(
      failure(await exec('item.toggleCriterion', { ...input, done: 'yes' }, user(U.member), t.key))
        .code,
    ).toBe('validation_failed');
    expect((await exec('item.toggleCriterion', input, anson, t.key)).ok).toBe(true);
    const [ev] = await eventsOf(item.itemId, 'item.criterionToggled');
    expect(ev).toMatchObject({ actor_type: 'anson', run_id: runIdOn(t.key, RUN_ID) });
    expect((await itemRow(item.itemId)).last_anson_event_id).toBe(ev?.id);
    await db.owner.query('update items set archived_at = $2 where id = $1', [item.itemId, START]);
    expect(
      failure(
        await exec(
          'item.toggleCriterion',
          { ...input, expectedVersion: 2, done: false },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('invalid_state');
  });
});

describe('item.assign', () => {
  it('assigns, reassigns and clears, one version and one event each', async () => {
    const t = await team();
    const item = await create(t, { columnId: t.columns['In Progress'], points: 3 });
    const boardV = await boardVersion(t.key);
    const assign = (assigneeId: string | null, v: number) =>
      exec(
        'item.assign',
        { itemId: item.itemId, expectedVersion: v, assigneeId },
        user(U.member),
        t.key,
      );

    expect(await assign(U.member2, 1)).toMatchObject({
      ok: true,
      value: { value: { version: 2 } },
    });
    expect((await itemRow(item.itemId)).assignee_id).toBe(U.member2);
    expect((await assign(U.owner, 2)).ok).toBe(true);
    expect((await assign(null, 3)).ok).toBe(true);
    const row = await itemRow(item.itemId);
    expect(row).toMatchObject({ assignee_id: null, version: 4 });
    expect(await boardVersion(t.key)).toBe(boardV);

    const events = await eventsOf(item.itemId, 'item.assigned');
    expect(events.map((e) => [e.payload.before, e.payload.after, e.entity_version])).toEqual([
      [{ assigneeId: null }, { assigneeId: U.member2 }, 2],
      [{ assigneeId: U.member2 }, { assigneeId: U.owner }, 3],
      [{ assigneeId: U.owner }, { assigneeId: null }, 4],
    ]);
    expect(events.every((e) => e.undoable)).toBe(true);
    expect(events[0]?.payload.snap).toEqual({
      group: 'in_progress',
      points: 3,
      sprintId: null,
      archived: false,
      columnId: t.columns['In Progress'],
    });
  });

  it('requires an active, non-Anson, live member', async () => {
    const t = await team();
    const item = await create(t);
    for (const assigneeId of [
      U.viewer,
      U.stranger,
      U.removed,
      U.inactive,
      ANSON_USER_ID,
      randomUUID(),
    ]) {
      const error = failure(
        await exec(
          'item.assign',
          { itemId: item.itemId, expectedVersion: 1, assigneeId },
          user(U.member),
          t.key,
        ),
      );
      expect(error.code).toBe('validation_failed');
      expect(error.fields?.map((f) => f.path)).toEqual(['assigneeId']);
    }
    expect(
      await rows('select 1 from events where item_id = $1 and type = $2', [
        item.itemId,
        'item.assigned',
      ]),
    ).toHaveLength(0);
    expect((await itemRow(item.itemId)).version).toBe(1);
  });

  it('keeps an assignee who was removed from the board after the assignment', async () => {
    const t = await team();
    const item = await create(t, { assigneeId: U.member2 });
    await addMember(t.id, U.member2, 'member', true);
    const res = await exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 },
      user(U.member),
      t.key,
    );
    // The same assignee is a no-op even for a removed member; clearing works.
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1 } } });
    expect(
      (
        await exec(
          'item.assign',
          { itemId: item.itemId, expectedVersion: 1, assigneeId: null },
          user(U.member),
          t.key,
        )
      ).ok,
    ).toBe(true);
  });

  it('is a no-op for the same assignee', async () => {
    const t = await team();
    const item = await create(t, { assigneeId: U.member2 });
    const events = await eventCount();
    const res = await exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 },
      user(U.member),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1 } } });
    const none = await create(t);
    const clear = await exec(
      'item.assign',
      { itemId: none.itemId, expectedVersion: 1, assigneeId: null },
      user(U.member),
      t.key,
    );
    expect(clear).toMatchObject({ ok: true, value: { value: { version: 1 } } });
    expect(await eventCount()).toBe(events + 1); // only the create of `none`
  });

  it('returns version_conflict with current values for a stale version', async () => {
    const t = await team();
    const item = await create(t);
    await exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 },
      user(U.member),
      t.key,
    );
    const stale = failure(
      await exec(
        'item.assign',
        { itemId: item.itemId, expectedVersion: 1, assigneeId: U.owner },
        user(U.member),
        t.key,
      ),
    );
    expect(stale.code).toBe('version_conflict');
    expect(stale.current).toMatchObject({ id: item.itemId, assigneeId: U.member2, version: 2 });
    expect((await itemRow(item.itemId)).assignee_id).toBe(U.member2);
  });

  it('answers not_found for another board, forbidden for a viewer, and allows Anson', async () => {
    const t = await team();
    const other = await team();
    const item = await create(t);
    const foreign = await create(other);
    const input = { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 };
    expect(
      failure(
        await exec('item.assign', { ...input, itemId: foreign.itemId }, user(U.member), t.key),
      ).code,
    ).toBe('not_found');
    expect(failure(await exec('item.assign', input, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.assign', input, user(U.viewer), t.key)).code).toBe('forbidden');
    expect(failure(await exec('item.assign', input, system, t.key)).code).toBe('forbidden');
    expect((await exec('item.assign', input, anson, t.key)).ok).toBe(true);
    const [ev] = await eventsOf(item.itemId, 'item.assigned');
    expect(ev).toMatchObject({ actor_type: 'anson', actor_id: ANSON_USER_ID });
    expect((await itemRow(item.itemId)).last_anson_event_id).toBe(ev?.id);
  });

  it('refuses an archived item', async () => {
    const t = await team();
    const item = await create(t);
    await db.owner.query('update items set archived_at = $2 where id = $1', [item.itemId, START]);
    const res = await exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 },
      user(U.member),
      t.key,
    );
    expect(failure(res).code).toBe('invalid_state');
  });

  it('sees the committed state of an assignee row another transaction holds', async () => {
    const t = await team();
    const item = await create(t);
    // A deactivation holds the assignee row; the command takes it in share mode and waits, then
    // sees the committed state (inactive) and refuses.
    const client = await db.owner.connect();
    try {
      await client.query('begin');
      await client.query('select 1 from users where id = $1 for update', [U.member2]);
      const pending = exec(
        'item.assign',
        { itemId: item.itemId, expectedVersion: 1, assigneeId: U.member2 },
        user(U.member),
        t.key,
      );
      await client.query('update users set is_active = false where id = $1', [U.member2]);
      await client.query('commit');
      const res = await pending;
      expect(failure(res).code).toBe('validation_failed');
    } finally {
      await db.owner.query('update users set is_active = true where id = $1', [U.member2]);
      client.release();
    }
  });
});

describe('criteria restore, omitted done, lone surrogates and the shared snap (P2-08 review A)', () => {
  const update = (t: Team, itemId: string, expectedVersion: number, changes: unknown) =>
    exec('item.update', { itemId, expectedVersion, changes }, user(U.member), t.key);

  it('restores a removed criterion with its old id and text, as an undo replays before', async () => {
    const t = await team();
    const item = await create(t, { criteria: [{ text: 'one' }, { text: 'two', done: true }] });
    const original = (await itemRow(item.itemId)).criteria;
    expect((await update(t, item.itemId, 1, { criteria: [original[0]] })).ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria).toEqual([original[0]]);
    const [removal] = await eventsOf(item.itemId, 'item.updated');
    // The replayed list is the event's before value.
    const res = await update(t, item.itemId, 2, { criteria: removal?.payload.before?.criteria });
    expect(res.ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria).toEqual(original);
    expect((await itemRow(item.itemId)).version).toBe(3);
    // A new id in the list is simply a new criterion with that id; a repeated one is refused.
    const fresh = randomUUID();
    expect((await update(t, item.itemId, 3, { criteria: [{ id: fresh, text: 'x' }] })).ok).toBe(
      true,
    );
    expect((await itemRow(item.itemId)).criteria).toEqual([{ id: fresh, text: 'x', done: false }]);
    const twice = failure(
      await update(t, item.itemId, 4, {
        criteria: [
          { id: fresh, text: 'x' },
          { id: fresh, text: 'y' },
        ],
      }),
    );
    expect(twice.fields?.[0]?.path).toBe('changes.criteria.1.id');
  });

  it('keeps the current done state when done is omitted, and false for a new criterion', async () => {
    const t = await team();
    const item = await create(t, { criteria: [{ text: 'ticked', done: true }, { text: 'open' }] });
    const [c1, c2] = (await itemRow(item.itemId)).criteria;
    const res = await update(t, item.itemId, 1, {
      criteria: [
        { id: c1?.id, text: 'ticked, edited' },
        { id: c2?.id, text: 'open, edited' },
        { text: 'new' },
      ],
    });
    expect(res.ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria.map((c) => [c.text, c.done])).toEqual([
      ['ticked, edited', true],
      ['open, edited', false],
      ['new', false],
    ]);
    // An explicit done still wins.
    const explicit = await update(t, item.itemId, 2, {
      criteria: [{ id: c1?.id, text: 'ticked, edited', done: false }],
    });
    expect(explicit.ok).toBe(true);
    expect((await itemRow(item.itemId)).criteria[0]?.done).toBe(false);
  });

  it.each(['a\ud800b', 'a\udc00', '\ud83d'])(
    'answers validation_failed, not internal, for the lone surrogate %j',
    async (bad) => {
      const t = await team();
      const item = await create(t);
      const before = await nextNumber(t.key);
      for (const input of [{ title: bad }, { description: bad }, { criteria: [{ text: bad }] }]) {
        const res = await exec(
          'item.create',
          { type: 'story', title: 'x', ...input },
          user(U.member),
          t.key,
        );
        expect(failure(res).code).toBe('validation_failed');
      }
      for (const changes of [
        { title: bad },
        { description: bad },
        { blockedReason: bad },
        { criteria: [{ text: bad }] },
      ]) {
        expect(failure(await update(t, item.itemId, 1, changes)).code).toBe('validation_failed');
      }
      expect(await nextNumber(t.key)).toBe(before);
      expect((await itemRow(item.itemId)).version).toBe(1);
    },
  );

  it('keeps a valid surrogate pair (an emoji) in text', async () => {
    const t = await team();
    const item = await create(t, { title: 'Ship 🚀', description: '👨‍👩‍👧' });
    const row = await itemRow(item.itemId);
    expect([row.title, row.description]).toEqual(['Ship 🚀', '👨‍👩‍👧']);
  });

  it('writes the same snap in column.archive item.moved events as the shared itemSnap', async () => {
    const t = await team();
    const sprint = await addSprint(t, 'planned');
    const item = await create(t, {
      points: 3,
      sprintId: sprint,
      columnId: t.columns.Review,
    });
    const res = await exec(
      'column.archive',
      {
        columnId: t.columns.Review,
        expectedVersion: await scalar<number>('select version as v from columns where id = $1', [
          t.columns.Review,
        ]),
        moveItemsTo: t.columns.Done,
      },
      user(U.owner),
      t.key,
    );
    expect(res.ok).toBe(true);
    const [move] = await eventsOf(item.itemId, 'item.moved');
    const row = await itemRow(item.itemId);
    expect(move?.payload.snap).toEqual(
      itemSnap({
        group: 'done',
        points: row.points,
        sprintId: row.sprint_id,
        archived: row.archived_at !== null,
        columnId: t.columns.Done ?? null,
      }),
    );
  });
});
