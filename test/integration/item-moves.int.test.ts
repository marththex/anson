import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { httpStatusFor } from '../../src/shared/errors';
import { compareRanked } from '../../src/shared/rank';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';

const U = {
  admin: '14000000-0000-4000-8000-000000000001',
  owner: '14000000-0000-4000-8000-000000000002',
  member: '14000000-0000-4000-8000-000000000003',
  viewer: '14000000-0000-4000-8000-000000000004',
  stranger: '14000000-0000-4000-8000-000000000005',
};
const RUN_ID = '54000000-0000-4000-8000-000000000001';
const START = new Date('2026-12-22T10:00:00.000Z');
const LATER = new Date('2026-12-22T11:30:00.000Z');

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
  reason: 'Tidying the backlog',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

async function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock,
    requestId: 'req-moves',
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

const boardVersion = (key: string): Promise<number> =>
  scalar<number>('select version as v from boards where key = $1', [key]);

interface ItemRow {
  id: string;
  column_id: string;
  rank: string;
  sprint_id: string | null;
  done_at: Date | null;
  archived_at: Date | null;
  updated_at: Date;
  version: number;
}
const itemRow = (id: string): Promise<ItemRow> =>
  rows<ItemRow>(
    `select id, column_id, rank, sprint_id, done_at, archived_at, updated_at, version
       from items where id = $1`,
    [id],
  ).then((r) => r[0] as ItemRow);

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  sprint_id: string | null;
  entity_version: number | null;
  actor_type: string;
  undoable: boolean;
  command_id: string;
  payload: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    snap?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  };
}
const EVENT_COLUMNS = `id::text as id, type, entity_type, entity_id, item_id, sprint_id,
  entity_version, actor_type, undoable, command_id, payload`;
const eventsOf = (itemId: string, type?: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select ${EVENT_COLUMNS} from events
      where item_id = $1 and ($2::text is null or type = $2) order by events.id`,
    [itemId, type ?? null],
  );
const boardEvents = (boardId: string, type: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select ${EVENT_COLUMNS} from events where board_id = $1 and type = $2 order by events.id`,
    [boardId, type],
  );
const eventCount = (boardId: string): Promise<number> =>
  scalar<number>('select count(*)::int as v from events where board_id = $1', [boardId]);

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

/** A fresh board with default columns (To Do, In Progress (WIP 5), Review (WIP 3), Done), its
 * Owner, a member and a viewer. */
async function team(): Promise<Team> {
  const key = `MV${++boardCounter}`;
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
  await addMember(id, U.viewer, 'viewer');
  const cols = await rows<{ id: string; name: string }>(
    'select id, name from columns where board_id = $1',
    [id],
  );
  return { key, id, columns: Object.fromEntries(cols.map((c) => [c.name, c.id])) };
}

interface Created {
  itemId: string;
  key: string;
  version: number;
}

async function create(
  t: Team,
  input: Record<string, unknown> = {},
  actor: Actor = user(U.member),
): Promise<Created> {
  const res = await exec(
    'item.create',
    { type: 'story', title: 'An item', ...input },
    actor,
    t.key,
  );
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`fixture item: ${res.ok ? 'proposed' : res.error.code}`);
  }
  return res.value.value as Created;
}

/** Applies a command that must succeed and returns its value. */
async function must<T = Record<string, unknown>>(
  name: string,
  input: unknown,
  t: Team,
  actor: Actor = user(U.member),
): Promise<T> {
  const res = await exec(name, input, actor, t.key);
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`${name}: ${res.ok ? 'proposed' : `${res.error.code} ${res.error.message}`}`);
  }
  return res.value.value as T;
}

const failure = (res: Awaited<ReturnType<typeof exec>>) => {
  if (res.ok) throw new Error('expected an error');
  return res.error;
};

async function addSprint(
  t: Team,
  state: 'planned' | 'active' | 'completed',
  n: number,
  archived = false,
) {
  const res = await rows<{ id: string }>(
    `insert into sprints (board_id, number, name, state, start_date, end_date, started_at,
                          completed_at, archived_at)
     values ($1, $2, $3, $4, '2026-12-01', '2026-12-14', $5, $6, $7) returning id`,
    [
      t.id,
      n,
      `Sprint ${n}`,
      state,
      state === 'planned' ? null : START,
      state === 'completed' ? START : null,
      archived ? START : null,
    ],
  );
  return (res[0] as { id: string }).id;
}

/** Every item of the board in board order: rank, then id. */
const boardOrder = (t: Team): Promise<{ id: string; rank: string }[]> =>
  rows<{ id: string; rank: string }>(
    'select id, rank from items where board_id = $1 order by rank collate "C", id',
    [t.id],
  );

const ranksOf = async (t: Team): Promise<Map<string, string>> =>
  new Map((await boardOrder(t)).map((r) => [r.id, r.rank]));

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user') =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, true)`,
      [id, name, role],
    );
  await insertUser(U.admin, 'im-admin', 'admin');
  await insertUser(U.owner, 'im-owner', 'user');
  await insertUser(U.member, 'im-member', 'user');
  await insertUser(U.viewer, 'im-viewer', 'user');
  await insertUser(U.stranger, 'im-stranger', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

describe('registry entries', () => {
  it('registers the new commands with the right roles, versions and Anson access', () => {
    const expected: [string, boolean, boolean][] = [
      ['item.move', true, true],
      ['item.rank', true, true],
      ['item.setSprint', true, true],
      ['item.archive', true, true],
      ['item.unarchive', true, true],
      ['item.link', false, true],
      ['item.unlink', false, true],
    ];
    for (const [name, versioned, ansonAllowed] of expected) {
      const def = commandRegistry.get(name);
      expect({
        name,
        minRole: def?.minRole,
        versioned: def?.versioned,
        a: def?.ansonAllowed,
      }).toEqual({
        name,
        minRole: 'member',
        versioned,
        a: ansonAllowed,
      });
      expect(def?.systemMode).toBe('never');
    }
    const rebalance = commandRegistry.get('rank.rebalance');
    expect(rebalance).toMatchObject({ systemMode: 'only', ansonAllowed: false, versioned: false });
  });
});

describe('item.move', () => {
  it('moves the item, keeps its rank and bumps only its version, with one item.moved event', async () => {
    const t = await team();
    const a = await create(t, { title: 'A', points: 5 });
    const before = await itemRow(a.itemId);
    const boardV = await boardVersion(t.key);
    clock.set(LATER);
    const out = await must<{ version: number; columnId: string; rank: string }>(
      'item.move',
      { itemId: a.itemId, expectedVersion: a.version, columnId: t.columns['In Progress'] },
      t,
    );
    expect(out).toMatchObject({
      version: a.version + 1,
      columnId: t.columns['In Progress'],
      rank: before.rank,
      wipWarning: null,
    });
    const after = await itemRow(a.itemId);
    expect(after).toMatchObject({
      column_id: t.columns['In Progress'],
      rank: before.rank,
      version: before.version + 1,
      done_at: null,
    });
    expect(after.updated_at).toEqual(LATER);
    expect(await boardVersion(t.key)).toBe(boardV);
    const [ev] = await eventsOf(a.itemId, 'item.moved');
    expect(ev).toMatchObject({
      entity_type: 'item',
      entity_id: a.itemId,
      entity_version: a.version + 1,
      actor_type: 'user',
      undoable: true,
      payload: {
        before: { columnId: t.columns['To Do'] },
        after: { columnId: t.columns['In Progress'] },
        snap: {
          group: 'in_progress',
          points: 5,
          sprintId: null,
          archived: false,
          columnId: t.columns['In Progress'],
        },
      },
    });
    expect(ev?.payload.before).not.toHaveProperty('rank');
  });

  it('leaves the sprint of the moved item alone: an item outside the active sprint stays out (REQ-ITM-06.4)', async () => {
    const t = await team();
    const active = await addSprint(t, 'active', 1);
    const planned = await addSprint(t, 'planned', 2);
    const outside = await create(t, { title: 'outside' });
    const inPlanned = await create(t, { title: 'planned', sprintId: planned });
    const inActive = await create(t, { title: 'active', sprintId: active });
    for (const item of [outside, inPlanned, inActive]) {
      await must(
        'item.move',
        { itemId: item.itemId, expectedVersion: 1, columnId: t.columns['In Progress'] },
        t,
      );
    }
    expect((await itemRow(outside.itemId)).sprint_id).toBeNull();
    expect((await itemRow(inPlanned.itemId)).sprint_id).toBe(planned);
    expect((await itemRow(inActive.itemId)).sprint_id).toBe(active);
    expect(await eventsOf(outside.itemId, 'item.sprintSet')).toHaveLength(0);
  });

  it('answers version_conflict with the current item for a stale version', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    await must(
      'item.move',
      { itemId: a.itemId, expectedVersion: 1, columnId: t.columns.Review },
      t,
    );
    const events = await eventCount(t.id);
    const res = await exec(
      'item.move',
      { itemId: a.itemId, expectedVersion: 1, columnId: t.columns.Done },
      user(U.member),
      t.key,
    );
    expect(failure(res)).toMatchObject({
      code: 'version_conflict',
      current: { id: a.itemId, version: 2, columnId: t.columns.Review },
    });
    expect((await itemRow(a.itemId)).column_id).toBe(t.columns.Review);
    expect(await eventCount(t.id)).toBe(events);
  });

  it('sets done_at on entering a Done column, keeps it between non-Done columns and clears it on leaving', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    let version = a.version;
    const move = async (column: string) => {
      const out = await must<{ version: number }>(
        'item.move',
        { itemId: a.itemId, expectedVersion: version, columnId: t.columns[column] },
        t,
      );
      expect(out.version).toBe(version + 1);
      version = out.version;
      return itemRow(a.itemId);
    };
    expect((await move('In Progress')).done_at).toBeNull();
    clock.set(LATER);
    expect((await move('Done')).done_at).toEqual(LATER);
    clock.set(new Date('2026-12-23T08:00:00.000Z'));
    // Another Done-group column would keep the first done time; the default board has one, so
    // leaving clears it.
    expect((await move('Review')).done_at).toBeNull();
    expect((await move('To Do')).done_at).toBeNull();
    const dones = (await eventsOf(a.itemId, 'item.moved')).map(
      (e) => (e.payload.snap as { group: string }).group,
    );
    expect(dones).toEqual(['in_progress', 'done', 'review', 'todo']);
  });

  it('keeps done_at when moving between two Done-group columns', async () => {
    const t = await team();
    const made = await must<{ columnId: string }>(
      'column.create',
      { name: 'Shipped', statusGroup: 'done', position: 5 },
      t,
      user(U.owner),
    );
    const a = await create(t, { title: 'A', columnId: t.columns.Done });
    expect((await itemRow(a.itemId)).done_at).toEqual(START);
    clock.set(LATER);
    await must('item.move', { itemId: a.itemId, expectedVersion: 1, columnId: made.columnId }, t);
    expect((await itemRow(a.itemId)).done_at).toEqual(START);
  });

  it('warns when the target column is over its soft limit and still moves the item', async () => {
    const t = await team();
    const limit = 3; // Review
    const ids: Created[] = [];
    for (let i = 0; i < limit + 1; i++) ids.push(await create(t, { title: `W${i}` }));
    for (const [i, item] of ids.entries()) {
      const out = await must<{ wipWarning: unknown; version: number }>(
        'item.move',
        { itemId: item.itemId, expectedVersion: item.version, columnId: t.columns.Review },
        t,
      );
      expect(out.version).toBe(item.version + 1);
      expect(out.wipWarning).toEqual(
        i < limit ? null : { columnId: t.columns.Review, limit, count: limit + 1 },
      );
    }
    for (const item of ids) {
      expect((await itemRow(item.itemId)).column_id).toBe(t.columns.Review);
    }
    // Archived items do not count against the limit.
    const extra = await create(t, { title: 'extra' });
    await must('item.archive', { itemId: ids[0]?.itemId, expectedVersion: 2 }, t);
    const again = await must<{ wipWarning: unknown }>(
      'item.move',
      { itemId: extra.itemId, expectedVersion: 1, columnId: t.columns.Review },
      t,
    );
    expect(again.wipWarning).toEqual({ columnId: t.columns.Review, limit, count: limit + 1 });
  });

  it('places the item after or before another item and rewrites only its own rank', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C', 'D']) items.push(await create(t, { title }));
    const [a, b, c, d] = items as [Created, Created, Created, Created];
    const ranks = await ranksOf(t);
    const out = await must<{ rank: string; version: number }>(
      'item.move',
      {
        itemId: d.itemId,
        expectedVersion: 1,
        columnId: t.columns['In Progress'],
        position: { afterItemId: a.itemId },
      },
      t,
    );
    const after = await ranksOf(t);
    const changed = [...after].filter(([id, r]) => ranks.get(id) !== r).map(([id]) => id);
    expect(changed).toEqual([d.itemId]);
    expect((await boardOrder(t)).map((r) => r.id)).toEqual([a, d, b, c].map((i) => i.itemId));
    const [ev] = await eventsOf(d.itemId, 'item.moved');
    // The place is named by neighbour as well as by key: D came after C and now follows A.
    expect(ev?.payload.before).toEqual({
      columnId: t.columns['To Do'],
      rank: ranks.get(d.itemId),
      afterItemId: c.itemId,
    });
    expect(ev?.payload.after).toEqual({
      columnId: t.columns['In Progress'],
      rank: out.rank,
      afterItemId: a.itemId,
    });
    expect(out.version).toBe(2);
    // before: first place.
    await must(
      'item.move',
      {
        itemId: c.itemId,
        expectedVersion: 1,
        columnId: t.columns['In Progress'],
        position: { beforeItemId: a.itemId },
      },
      t,
    );
    expect((await boardOrder(t)).map((r) => r.id)).toEqual([c, a, d, b].map((i) => i.itemId));
  });

  it('succeeds with no bump and no event when nothing would change', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const events = await eventCount(t.id);
    const same = await must<{ version: number; rank: string }>(
      'item.move',
      { itemId: a.itemId, expectedVersion: 1, columnId: t.columns['To Do'] },
      t,
    );
    expect(same.version).toBe(1);
    const inPlace = await must<{ version: number }>(
      'item.move',
      {
        itemId: a.itemId,
        expectedVersion: 1,
        columnId: t.columns['To Do'],
        position: { beforeItemId: b.itemId },
      },
      t,
    );
    expect(inPlace.version).toBe(1);
    expect(await eventCount(t.id)).toBe(events);
    expect((await itemRow(a.itemId)).version).toBe(1);
  });

  it('refuses an archived column, an archived item, another board and itself as anchor', async () => {
    const t = await team();
    const other = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const foreign = await create(other, { title: 'F' });
    const move = (input: Record<string, unknown>, board: Team = t) =>
      exec('item.move', { expectedVersion: 1, ...input }, user(U.member), board.key);

    await must(
      'column.archive',
      {
        columnId: t.columns.Review,
        expectedVersion: 1,
        moveItemsTo: t.columns['In Progress'],
      },
      t,
      user(U.owner),
    );
    expect(failure(await move({ itemId: a.itemId, columnId: t.columns.Review })).code).toBe(
      'not_found',
    );
    expect(failure(await move({ itemId: a.itemId, columnId: other.columns['To Do'] })).code).toBe(
      'not_found',
    );
    expect(failure(await move({ itemId: a.itemId, columnId: randomUUID() })).code).toBe(
      'not_found',
    );
    expect(failure(await move({ itemId: foreign.itemId, columnId: t.columns.Done })).code).toBe(
      'not_found',
    );
    expect(
      failure(
        await move({
          itemId: a.itemId,
          columnId: t.columns.Done,
          position: { afterItemId: foreign.itemId },
        }),
      ).code,
    ).toBe('not_found');
    const self = failure(
      await move({
        itemId: a.itemId,
        columnId: t.columns.Done,
        position: { afterItemId: a.itemId },
      }),
    );
    expect(self).toMatchObject({
      code: 'validation_failed',
      fields: [{ path: 'position.afterItemId' }],
    });
    expect(
      failure(await move({ itemId: a.itemId, columnId: t.columns.Done, position: {} })).code,
    ).toBe('validation_failed');

    await must('item.archive', { itemId: b.itemId, expectedVersion: 1 }, t);
    expect(
      failure(await move({ itemId: b.itemId, expectedVersion: 2, columnId: t.columns.Done })).code,
    ).toBe('invalid_state');
    expect((await itemRow(a.itemId)).version).toBe(1);
  });

  it('is a Member command: viewers are forbidden, strangers get not_found, Anson and an Admin may', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const input = { itemId: a.itemId, expectedVersion: 1, columnId: t.columns['In Progress'] };
    expect(failure(await exec('item.move', input, user(U.viewer), t.key)).code).toBe('forbidden');
    expect(failure(await exec('item.move', input, user(U.stranger), t.key)).code).toBe('not_found');
    expect(failure(await exec('item.move', input, system, t.key)).code).toBe('forbidden');
    expect(await exec('item.move', input, anson, t.key)).toMatchObject({ ok: true });
    const [ev] = await eventsOf(a.itemId, 'item.moved');
    expect(ev?.actor_type).toBe('anson');
    const back = { ...input, expectedVersion: 2, columnId: t.columns['To Do'] };
    expect(await exec('item.move', back, user(U.admin, 'admin'), t.key)).toMatchObject({
      ok: true,
    });
  });

  it('writes the same item.moved payload as column.archive for the same transition', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'active', 1);
    const mid = await must<{ columnId: string }>(
      'column.create',
      { name: 'Triage', statusGroup: 'todo', position: 1 },
      t,
      user(U.owner),
    );
    const viaMove = await create(t, { title: 'moved', points: 8, sprintId });
    const viaArchive = await create(t, {
      title: 'archived',
      points: 8,
      sprintId,
      columnId: mid.columnId,
    });
    // The same pair with a sprint that is archived afterwards: both must read it as no sprint.
    const gone = await addSprint(t, 'planned', 2);
    const goneMove = await create(t, { title: 'moved-gone', sprintId: gone });
    const goneArchive = await create(t, {
      title: 'archived-gone',
      sprintId: gone,
      columnId: mid.columnId,
    });
    await db.owner.query('update sprints set archived_at = $2 where id = $1', [gone, START]);
    clock.set(LATER);
    await must(
      'item.move',
      { itemId: viaMove.itemId, expectedVersion: 1, columnId: t.columns.Done },
      t,
    );
    await must(
      'item.move',
      { itemId: goneMove.itemId, expectedVersion: 1, columnId: t.columns.Done },
      t,
    );
    await must(
      'column.archive',
      { columnId: mid.columnId, expectedVersion: 1, moveItemsTo: t.columns.Done },
      t,
      user(U.owner),
    );
    const [moved] = await eventsOf(viaMove.itemId, 'item.moved');
    const [archived] = await eventsOf(viaArchive.itemId, 'item.moved');
    if (moved === undefined || archived === undefined) throw new Error('missing item.moved');
    const { extra, ...archivedRest } = archived.payload;
    expect(extra).toEqual({ viaColumnArchive: true });
    // Same shape and same snap; only the column the item came from differs.
    expect(moved.payload.snap).toEqual({
      group: 'done',
      points: 8,
      sprintId,
      archived: false,
      columnId: t.columns.Done,
    });
    expect(moved.payload).toEqual({
      ...archivedRest,
      before: { columnId: t.columns['To Do'] },
    });
    expect(archivedRest.before).toEqual({ columnId: mid.columnId });
    expect((await itemRow(viaMove.itemId)).done_at).toEqual(LATER);
    expect((await itemRow(viaArchive.itemId)).done_at).toEqual(LATER);
    expect(moved.undoable).toBe(true);
    expect(archived.undoable).toBe(false);
    // An archived sprint is no sprint in either snap.
    const [movedGone] = await eventsOf(goneMove.itemId, 'item.moved');
    const [archivedGone] = await eventsOf(goneArchive.itemId, 'item.moved');
    expect(movedGone?.payload.snap).toMatchObject({ sprintId: null, group: 'done' });
    expect(archivedGone?.payload.snap).toEqual(movedGone?.payload.snap);
  });
});

describe('item.rank', () => {
  it('rewrites exactly one rank, bumps the version by 1 and writes one item.ranked event', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C']) items.push(await create(t, { title }));
    const [a, b, c] = items as [Created, Created, Created];
    const ranks = await ranksOf(t);
    const boardV = await boardVersion(t.key);
    const out = await must<{ version: number; rank: string }>(
      'item.rank',
      { itemId: c.itemId, expectedVersion: 1, position: { beforeItemId: a.itemId } },
      t,
    );
    expect(out.version).toBe(2);
    const after = await ranksOf(t);
    expect([...after].filter(([id, r]) => ranks.get(id) !== r).map(([id]) => id)).toEqual([
      c.itemId,
    ]);
    expect((await boardOrder(t)).map((r) => r.id)).toEqual([c, a, b].map((i) => i.itemId));
    expect(await boardVersion(t.key)).toBe(boardV);
    const [ev] = await eventsOf(c.itemId, 'item.ranked');
    expect(ev).toMatchObject({
      entity_version: 2,
      undoable: true,
      payload: {
        before: { rank: ranks.get(c.itemId) },
        after: { rank: out.rank },
        snap: { group: 'todo', archived: false, columnId: t.columns['To Do'] },
      },
    });
    expect((await itemRow(c.itemId)).rank).toBe(out.rank);
    // Moving behind the last item.
    await must(
      'item.rank',
      { itemId: c.itemId, expectedVersion: 2, position: { afterItemId: b.itemId } },
      t,
    );
    expect((await boardOrder(t)).map((r) => r.id)).toEqual([a, b, c].map((i) => i.itemId));
  });

  it('answers version_conflict for a stale version and changes nothing', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    await must(
      'item.rank',
      { itemId: b.itemId, expectedVersion: 1, position: { beforeItemId: a.itemId } },
      t,
    );
    const ranks = await ranksOf(t);
    const res = await exec(
      'item.rank',
      { itemId: b.itemId, expectedVersion: 1, position: { afterItemId: a.itemId } },
      user(U.member),
      t.key,
    );
    expect(failure(res)).toMatchObject({ code: 'version_conflict', current: { version: 2 } });
    expect(await ranksOf(t)).toEqual(ranks);
  });

  it('succeeds with no bump and no event when the item is already in that place', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const events = await eventCount(t.id);
    const out = await must<{ version: number }>(
      'item.rank',
      { itemId: b.itemId, expectedVersion: 1, position: { afterItemId: a.itemId } },
      t,
    );
    expect(out.version).toBe(1);
    expect(await eventCount(t.id)).toBe(events);
  });

  it('refuses {} and both anchors, another board, itself, and an archived item', async () => {
    const t = await team();
    const other = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const foreign = await create(other, { title: 'F' });
    const rank = (itemId: string, position: unknown, version = 1) =>
      exec('item.rank', { itemId, expectedVersion: version, position }, user(U.member), t.key);
    expect(failure(await rank(a.itemId, {})).code).toBe('validation_failed');
    expect(
      failure(await rank(a.itemId, { afterItemId: b.itemId, beforeItemId: b.itemId })).code,
    ).toBe('validation_failed');
    expect(failure(await rank(a.itemId, { afterItemId: foreign.itemId })).code).toBe('not_found');
    expect(failure(await rank(foreign.itemId, { afterItemId: a.itemId })).code).toBe('not_found');
    expect(failure(await rank(a.itemId, { beforeItemId: a.itemId }))).toMatchObject({
      code: 'validation_failed',
      fields: [{ path: 'position.beforeItemId' }],
    });
    await must('item.archive', { itemId: a.itemId, expectedVersion: 1 }, t);
    expect(failure(await rank(a.itemId, { afterItemId: b.itemId }, 2)).code).toBe('invalid_state');
  });

  it('is a Member command', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const input = { itemId: b.itemId, expectedVersion: 1, position: { beforeItemId: a.itemId } };
    expect(failure(await exec('item.rank', input, user(U.viewer), t.key)).code).toBe('forbidden');
    expect(failure(await exec('item.rank', input, user(U.stranger), t.key)).code).toBe('not_found');
    expect(failure(await exec('item.rank', input, system, t.key)).code).toBe('forbidden');
    expect(await exec('item.rank', input, anson, t.key)).toMatchObject({ ok: true });
  });

  it('renumbers the board instead of failing when the neighbours have equal keys', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C', 'D']) items.push(await create(t, { title }));
    const [a, b, , d] = items as [Created, Created, Created, Created];
    // A and B (adjacent in id order or not) share one key.
    await db.owner.query(
      'update items set rank = (select rank from items where id = $1) where id = $2',
      [a.itemId, b.itemId],
    );
    const tiedOrder = (await boardOrder(t)).map((r) => r.id);
    const first = tiedOrder.indexOf(a.itemId) < tiedOrder.indexOf(b.itemId) ? a : b;
    const second = first === a ? b : a;
    const versionsBefore = await rows<{ id: string; version: number }>(
      'select id, version from items where board_id = $1',
      [t.id],
    );
    // Put D between the two tied items: there is no key strictly between them.
    const out = await must<{ version: number }>(
      'item.rank',
      { itemId: d.itemId, expectedVersion: 1, position: { afterItemId: first.itemId } },
      t,
    );
    expect(out.version).toBe(2);
    const order = await boardOrder(t);
    expect(order.map((r) => r.id)).toEqual(
      [...tiedOrder.filter((id) => id !== d.itemId)].flatMap((id) =>
        id === first.itemId ? [id, d.itemId] : [id],
      ),
    );
    expect(new Set(order.map((r) => r.rank)).size).toBe(4);
    expect(order.every((r) => r.rank.length <= 5)).toBe(true);
    expect(order.findIndex((r) => r.id === second.itemId)).toBe(
      order.findIndex((r) => r.id === d.itemId) + 1,
    );
    // One count-only event; only the moved item's version moved.
    const events = await boardEvents(t.id, 'board.ranksRebalanced');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entity_type: 'board',
      entity_id: t.id,
      undoable: false,
      payload: { extra: { count: 4 } },
    });
    expect(Object.keys(events[0]?.payload ?? {})).toEqual(['extra']);
    for (const before of versionsBefore) {
      const now = (await itemRow(before.id)).version;
      expect(now).toBe(before.id === d.itemId ? before.version + 1 : before.version);
    }
  });

  it('records the old and new place by neighbour, so an undo can restore the order after a rebalance', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C', 'D']) items.push(await create(t, { title }));
    const [a, b, c, d] = items as [Created, Created, Created, Created];
    await db.owner.query(
      'update items set rank = (select rank from items where id = $1) where id = $2',
      [a.itemId, b.itemId],
    );
    const original = (await boardOrder(t)).map((r) => r.id);
    const first = original[0] as string;
    // D goes between the tied items: that renumbers the whole board.
    await must(
      'item.rank',
      { itemId: d.itemId, expectedVersion: 1, position: { afterItemId: first } },
      t,
    );
    expect(await boardEvents(t.id, 'board.ranksRebalanced')).toHaveLength(1);
    const [ev] = await eventsOf(d.itemId, 'item.ranked');
    expect(ev?.payload.before).toMatchObject({ afterItemId: c.itemId });
    expect(ev?.payload.after).toMatchObject({ afterItemId: first });
    expect(Object.keys(ev?.payload.before ?? {}).sort()).toEqual(['afterItemId', 'rank']);
    expect((await boardOrder(t)).map((r) => r.id)).not.toEqual(original);
    // The old key no longer means anything, but the neighbour does.
    await must(
      'item.rank',
      {
        itemId: d.itemId,
        expectedVersion: 2,
        position: { afterItemId: ev?.payload.before?.afterItemId },
      },
      t,
    );
    expect((await boardOrder(t)).map((r) => r.id)).toEqual(original);
  });

  it('names the first item by its successor when the mover was first, in item.rank and item.move', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const c = await create(t, { title: 'C' });
    await must(
      'item.rank',
      { itemId: a.itemId, expectedVersion: 1, position: { afterItemId: c.itemId } },
      t,
    );
    const [ranked] = await eventsOf(a.itemId, 'item.ranked');
    expect(ranked?.payload.before).toMatchObject({ beforeItemId: b.itemId });
    expect(ranked?.payload.after).toMatchObject({ afterItemId: c.itemId });
    // Now B is first, so its old place is named by its successor C.
    await must(
      'item.move',
      {
        itemId: b.itemId,
        expectedVersion: 1,
        columnId: t.columns.Review,
        position: { afterItemId: a.itemId },
      },
      t,
    );
    const [moved] = await eventsOf(b.itemId, 'item.moved');
    expect(moved?.payload.before).toMatchObject({
      columnId: t.columns['To Do'],
      beforeItemId: c.itemId,
    });
    expect(moved?.payload.after).toMatchObject({
      columnId: t.columns.Review,
      afterItemId: a.itemId,
    });
  });

  it('renumbers when the new key would pass 64 characters', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C']) items.push(await create(t, { title }));
    const [a, b, c] = items as [Created, Created, Created];
    // No short key fits between these two: the key between them is longer than 64 characters.
    const prefix = `V${'1'.repeat(62)}`;
    await db.owner.query('update items set rank = $2 where id = $1', [a.itemId, `${prefix}1`]);
    await db.owner.query('update items set rank = $2 where id = $1', [b.itemId, `${prefix}2`]);
    await db.owner.query('update items set rank = $2 where id = $1', [c.itemId, 'a']);
    await must(
      'item.rank',
      { itemId: c.itemId, expectedVersion: 1, position: { afterItemId: a.itemId } },
      t,
    );
    const order = await boardOrder(t);
    expect(order.map((r) => r.id)).toEqual([a, c, b].map((i) => i.itemId));
    expect(order.every((r) => r.rank.length <= 5)).toBe(true);
    expect(await boardEvents(t.id, 'board.ranksRebalanced')).toHaveLength(1);
  });

  it('item.move next to equal keys renumbers in the same transaction too', async () => {
    const t = await team();
    const items: Created[] = [];
    for (const title of ['A', 'B', 'C']) items.push(await create(t, { title }));
    const c = items[2] as Created;
    const [a, b] = items as [Created, Created];
    await db.owner.query(
      'update items set rank = (select rank from items where id = $1) where id = $2',
      [a.itemId, b.itemId],
    );
    const tied = (await boardOrder(t)).map((r) => r.id);
    const anchor = tied[0] as string;
    const out = await must<{ version: number }>(
      'item.move',
      {
        itemId: c.itemId,
        expectedVersion: 1,
        columnId: t.columns.Review,
        position: { afterItemId: anchor },
      },
      t,
    );
    expect(out.version).toBe(2);
    const order = (await boardOrder(t)).map((r) => r.id);
    expect(order).toEqual([tied[0], c.itemId, tied[1]]);
  });

  // The board lock runs the two commands one after the other, so this shows that both succeed and
  // the result is the same total order; it cannot show anything about true interleaving.
  it('two parallel moves to one slot both succeed and leave one total order', async () => {
    const t = await team();
    const anchor = await create(t, { title: 'anchor' });
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const results = await Promise.all(
      [a, b].map((i) =>
        exec(
          'item.rank',
          { itemId: i.itemId, expectedVersion: 1, position: { afterItemId: anchor.itemId } },
          user(U.member),
          t.key,
        ),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const order = await boardOrder(t);
    expect(new Set(order.map((r) => r.rank)).size).toBe(3);
    expect(order[0]?.id).toBe(anchor.itemId);
    const sorted = [...order].sort(compareRanked);
    expect(sorted.map((r) => r.id)).toEqual(order.map((r) => r.id));
  });
});

/** mulberry32: a small seeded generator, so a failure repeats. */
function prng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('rank order under many moves (REQ-ITM-07)', () => {
  it('changes exactly one rank per move over 1,000 moves and keeps the order consistent', async () => {
    const t = await team();
    const random = prng(20261222);
    const count = 24;
    const items: Created[] = [];
    for (let i = 0; i < count; i++) items.push(await create(t, { title: `R${i}` }));
    const versions = new Map(items.map((i) => [i.itemId, i.version]));
    const columnIds = Object.values(t.columns);
    // The model: the expected order of ids.
    let model = (await boardOrder(t)).map((r) => r.id);
    let before = await ranksOf(t);
    const events = await eventCount(t.id);
    let moves = 0;
    while (moves < 1000) {
      const moverIndex = Math.floor(random() * count);
      const anchorIndex = Math.floor(random() * count);
      const mover = model[moverIndex] as string;
      const anchor = model[anchorIndex] as string;
      if (mover === anchor) continue;
      const side = random() < 0.5 ? 'afterItemId' : 'beforeItemId';
      // The slot the move names, in the order without the mover.
      const others = model.filter((id) => id !== mover);
      const at = others.indexOf(anchor) + (side === 'afterItemId' ? 1 : 0);
      const expected = [...others.slice(0, at), mover, ...others.slice(at)];
      if (expected.every((id, i) => id === model[i])) continue; // already there: a no-op
      const version = versions.get(mover) as number;
      const useMove = moves % 2 === 0;
      const res = useMove
        ? await exec(
            'item.move',
            {
              itemId: mover,
              expectedVersion: version,
              columnId: columnIds[Math.floor(random() * columnIds.length)],
              position: { [side]: anchor },
            },
            user(U.member),
            t.key,
          )
        : await exec(
            'item.rank',
            { itemId: mover, expectedVersion: version, position: { [side]: anchor } },
            user(U.member),
            t.key,
          );
      if (!res.ok) throw new Error(`move ${moves}: ${res.error.code} ${res.error.message}`);
      versions.set(mover, version + 1);
      model = expected;
      const order = await boardOrder(t);
      const after = new Map(order.map((r) => [r.id, r.rank]));
      const changed = [...after].filter(([id, r]) => before.get(id) !== r).map(([id]) => id);
      if (changed.length !== 1 || changed[0] !== mover) {
        throw new Error(`move ${moves}: ranks changed for ${changed.length} rows`);
      }
      if (order.some((r, i) => r.id !== model[i])) throw new Error(`move ${moves}: wrong order`);
      before = after;
      moves++;
    }
    // One event per move, and not one rebalance: nothing but the mover was written.
    expect(await eventCount(t.id)).toBe(events + 1000);
    expect(await boardEvents(t.id, 'board.ranksRebalanced')).toHaveLength(0);
    for (const [id, version] of versions) expect((await itemRow(id)).version).toBe(version);
  }, 180_000);

  it('keeps every key at most 64 characters when 400 items are created at one anchor', async () => {
    const t = await team();
    const anchor = await create(t, { title: 'anchor' });
    const tail = await create(t, { title: 'tail' });
    const created: string[] = [];
    for (let i = 0; i < 400; i++) {
      const item = await create(t, { title: `N${i}`, position: { afterItemId: anchor.itemId } });
      created.push(item.itemId);
      if (i % 100 === 99) {
        const longest = Math.max(...(await boardOrder(t)).map((r) => r.rank.length));
        expect(longest).toBeLessThanOrEqual(64);
      }
    }
    const order = await boardOrder(t);
    expect(order).toHaveLength(402);
    expect(Math.max(...order.map((r) => r.rank.length))).toBeLessThanOrEqual(64);
    expect(new Set(order.map((r) => r.rank)).size).toBe(402);
    expect((await boardEvents(t.id, 'board.ranksRebalanced')).length).toBeGreaterThan(0);
    // Each item went right after the anchor, so the newest comes first, whatever the renumbering did.
    const ids = order.map((r) => r.id);
    expect(ids).toEqual([anchor.itemId, ...[...created].reverse(), tail.itemId]);
  }, 180_000);

  it('appends 400 items without a key past 64 characters', async () => {
    const t = await team();
    for (let i = 0; i < 400; i++) await create(t, { title: `P${i}` });
    const order = await boardOrder(t);
    expect(Math.max(...order.map((r) => r.rank.length))).toBeLessThanOrEqual(64);
    expect(new Set(order.map((r) => r.rank)).size).toBe(400);
  }, 180_000);
});

describe('item.setSprint', () => {
  it('sets and clears the sprint with one event and a version bump of 1', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'planned', 1);
    const a = await create(t, { title: 'A', points: 3 });
    const out = await must<{ version: number; sprintId: string }>(
      'item.setSprint',
      { itemId: a.itemId, expectedVersion: 1, sprintId },
      t,
    );
    expect(out).toMatchObject({ version: 2, sprintId });
    expect(await itemRow(a.itemId)).toMatchObject({ sprint_id: sprintId, version: 2 });
    const [ev] = await eventsOf(a.itemId, 'item.sprintSet');
    expect(ev).toMatchObject({
      sprint_id: sprintId,
      entity_version: 2,
      undoable: true,
      payload: {
        before: { sprintId: null },
        after: { sprintId },
        snap: { group: 'todo', points: 3, sprintId, archived: false },
      },
    });
    expect(ev?.payload.extra).toBeUndefined();
    const cleared = await must<{ version: number }>(
      'item.setSprint',
      { itemId: a.itemId, expectedVersion: 2, sprintId: null },
      t,
    );
    expect(cleared.version).toBe(3);
    expect((await itemRow(a.itemId)).sprint_id).toBeNull();
    const events = await eventCount(t.id);
    const same = await must<{ version: number }>(
      'item.setSprint',
      { itemId: a.itemId, expectedVersion: 3, sprintId: null },
      t,
    );
    expect(same.version).toBe(3);
    expect(await eventCount(t.id)).toBe(events);
  });

  it('answers version_conflict for a stale version', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'planned', 1);
    const a = await create(t, { title: 'A' });
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 1, sprintId }, t);
    const res = await exec(
      'item.setSprint',
      { itemId: a.itemId, expectedVersion: 1, sprintId: null },
      user(U.member),
      t.key,
    );
    expect(failure(res)).toMatchObject({
      code: 'version_conflict',
      current: { version: 2, sprintId },
    });
    expect((await itemRow(a.itemId)).sprint_id).toBe(sprintId);
  });

  it('records scope-change events when the active sprint gains or loses the item', async () => {
    const t = await team();
    const active = await addSprint(t, 'active', 1);
    const planned = await addSprint(t, 'planned', 2);
    const a = await create(t, { title: 'A', points: 5 });
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 1, sprintId: active }, t);
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 2, sprintId: planned }, t);
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 3, sprintId: active }, t);
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 4, sprintId: null }, t);
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 5, sprintId: planned }, t);
    const evs = await eventsOf(a.itemId, 'item.sprintSet');
    expect(evs.map((e) => e.payload.extra)).toEqual([
      { scopeChange: { sprintId: active, direction: 'added' } },
      { scopeChange: { sprintId: active, direction: 'removed' } },
      { scopeChange: { sprintId: active, direction: 'added' } },
      { scopeChange: { sprintId: active, direction: 'removed' } },
      undefined,
    ]);
    // The event is filed under the active sprint, with the metric snapshot of the new state.
    expect(evs.map((e) => e.sprint_id)).toEqual([active, active, active, active, planned]);
    expect(evs[0]?.payload.snap).toMatchObject({ sprintId: active, points: 5 });
    expect(evs[1]?.payload.snap).toMatchObject({ sprintId: planned });
  });

  it('rejects an archived sprint, a completed sprint and a sprint of another board', async () => {
    const t = await team();
    const other = await team();
    const archived = await addSprint(t, 'planned', 1, true);
    const completed = await addSprint(t, 'completed', 2);
    const foreign = await addSprint(other, 'planned', 1);
    const a = await create(t, { title: 'A' });
    const set = (sprintId: string) =>
      exec(
        'item.setSprint',
        { itemId: a.itemId, expectedVersion: 1, sprintId },
        user(U.member),
        t.key,
      );
    expect(failure(await set(archived)).code).toBe('not_found');
    expect(failure(await set(completed)).code).toBe('invalid_state');
    expect(failure(await set(foreign)).code).toBe('not_found');
    expect(failure(await set(randomUUID())).code).toBe('not_found');
    expect((await itemRow(a.itemId)).version).toBe(1);
    const foreignItem = await create(other, { title: 'F' });
    const sprintId = await addSprint(t, 'planned', 3);
    expect(
      failure(
        await exec(
          'item.setSprint',
          { itemId: foreignItem.itemId, expectedVersion: 1, sprintId },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
  });

  it('reads an item in an archived sprint as having no sprint', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'planned', 1);
    const next = await addSprint(t, 'planned', 2);
    const a = await create(t, { title: 'A', sprintId });
    await db.owner.query('update sprints set archived_at = $2 where id = $1', [sprintId, START]);
    // A stale version shows the item without its (archived) sprint.
    const stale = await exec(
      'item.update',
      { itemId: a.itemId, expectedVersion: 9, changes: { title: 'x' } },
      user(U.member),
      t.key,
    );
    expect(failure(stale)).toMatchObject({ code: 'version_conflict', current: { sprintId: null } });
    // Setting no sprint is a no-op: there is none to clear.
    const same = await must<{ version: number }>(
      'item.setSprint',
      { itemId: a.itemId, expectedVersion: 1, sprintId: null },
      t,
    );
    expect(same.version).toBe(1);
    // Moving to a live sprint records `sprintId: null` as the old value.
    await must('item.setSprint', { itemId: a.itemId, expectedVersion: 1, sprintId: next }, t);
    const [ev] = await eventsOf(a.itemId, 'item.sprintSet');
    expect(ev?.payload.before).toEqual({ sprintId: null });
    expect(ev?.payload.after).toEqual({ sprintId: next });
  });

  it('keeps an item in a completed sprint: it cannot leave or switch, and the same sprint is a no-op', async () => {
    const t = await team();
    const completed = await addSprint(t, 'completed', 1);
    const planned = await addSprint(t, 'planned', 2);
    const done = await create(t, { title: 'Done', columnId: t.columns.Done });
    await db.owner.query('update items set sprint_id = $2 where id = $1', [done.itemId, completed]);
    const events = await eventCount(t.id);
    const set = (sprintId: string | null) =>
      exec(
        'item.setSprint',
        { itemId: done.itemId, expectedVersion: 1, sprintId },
        user(U.member),
        t.key,
      );
    expect(failure(await set(null)).code).toBe('invalid_state');
    expect(failure(await set(planned)).code).toBe('invalid_state');
    const same = await set(completed);
    expect(same).toMatchObject({ ok: true });
    expect(await eventCount(t.id)).toBe(events);
    expect(await itemRow(done.itemId)).toMatchObject({ sprint_id: completed, version: 1 });
  });

  it('refuses an archived item and is a Member command', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'planned', 1);
    const a = await create(t, { title: 'A' });
    const input = { itemId: a.itemId, expectedVersion: 1, sprintId };
    expect(failure(await exec('item.setSprint', input, user(U.viewer), t.key)).code).toBe(
      'forbidden',
    );
    expect(failure(await exec('item.setSprint', input, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
    expect(failure(await exec('item.setSprint', input, system, t.key)).code).toBe('forbidden');
    await must('item.archive', { itemId: a.itemId, expectedVersion: 1 }, t);
    expect(
      failure(await exec('item.setSprint', { ...input, expectedVersion: 2 }, user(U.member), t.key))
        .code,
    ).toBe('invalid_state');
    await must('item.unarchive', { itemId: a.itemId, expectedVersion: 2 }, t);
    expect(
      await exec('item.setSprint', { ...input, expectedVersion: 3 }, anson, t.key),
    ).toMatchObject({
      ok: true,
    });
  });
});

describe('item.archive and item.unarchive', () => {
  it('archives and restores an item with a version bump of 1 and one event each', async () => {
    const t = await team();
    const sprintId = await addSprint(t, 'planned', 1);
    const a = await create(t, { title: 'A', points: 2, sprintId });
    clock.set(LATER);
    const out = await must<{ version: number; archivedChildIds: string[] }>(
      'item.archive',
      { itemId: a.itemId, expectedVersion: 1 },
      t,
    );
    expect(out).toEqual({ itemId: a.itemId, version: 2, archivedChildIds: [] });
    expect(await itemRow(a.itemId)).toMatchObject({ archived_at: LATER, version: 2 });
    const [ev] = await eventsOf(a.itemId, 'item.archived');
    expect(ev).toMatchObject({
      entity_version: 2,
      undoable: true,
      payload: {
        before: { archived: false },
        after: { archived: true },
        snap: { group: 'todo', points: 2, sprintId, archived: true },
      },
    });
    expect(ev?.payload.extra).toBeUndefined();
    const back = await must<{ version: number }>(
      'item.unarchive',
      { itemId: a.itemId, expectedVersion: 2 },
      t,
    );
    expect(back.version).toBe(3);
    expect((await itemRow(a.itemId)).archived_at).toBeNull();
    const [un] = await eventsOf(a.itemId, 'item.unarchived');
    expect(un).toMatchObject({
      entity_version: 3,
      undoable: true,
      payload: {
        before: { archived: true },
        after: { archived: false },
        snap: { archived: false },
      },
    });
  });

  it('answers version_conflict for a stale version and invalid_state for the wrong state', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    expect(
      failure(
        await exec(
          'item.unarchive',
          { itemId: a.itemId, expectedVersion: 1 },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('invalid_state');
    await must('item.archive', { itemId: a.itemId, expectedVersion: 1 }, t);
    for (const name of ['item.archive', 'item.unarchive']) {
      const res = await exec(name, { itemId: a.itemId, expectedVersion: 1 }, user(U.member), t.key);
      expect(failure(res)).toMatchObject({ code: 'version_conflict', current: { version: 2 } });
    }
    expect(
      failure(
        await exec('item.archive', { itemId: a.itemId, expectedVersion: 2 }, user(U.member), t.key),
      ).code,
    ).toBe('invalid_state');
  });

  it('refuses to archive an Epic with active children unless archiveChildren is set', async () => {
    const t = await team();
    const epic = await create(t, { type: 'epic', title: 'Epic' });
    const s1 = await create(t, { title: 'S1', parentId: epic.itemId });
    const s2 = await create(t, { title: 'S2', parentId: epic.itemId });
    const task = await create(t, { type: 'task', title: 'T', parentId: s1.itemId });
    const done = await create(t, { title: 'Old', parentId: epic.itemId });
    await must('item.archive', { itemId: done.itemId, expectedVersion: 1 }, t);
    const events = await eventCount(t.id);

    const refused = await exec(
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1 },
      user(U.member),
      t.key,
    );
    expect(failure(refused)).toMatchObject({
      code: 'invalid_state',
      fields: [{ path: 'archiveChildren' }],
    });
    expect(await eventCount(t.id)).toBe(events);
    expect((await itemRow(epic.itemId)).archived_at).toBeNull();
    expect(
      failure(
        await exec(
          'item.archive',
          { itemId: epic.itemId, expectedVersion: 1, archiveChildren: false },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('invalid_state');

    clock.set(LATER);
    const out = await must<{ version: number; archivedChildIds: string[] }>(
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
      t,
    );
    expect(out.version).toBe(2);
    expect([...out.archivedChildIds].sort()).toEqual([s1.itemId, s2.itemId, task.itemId].sort());
    for (const id of [epic.itemId, s1.itemId, s2.itemId, task.itemId]) {
      expect(await itemRow(id)).toMatchObject({ archived_at: LATER, version: 2 });
    }
    // The child archived earlier is untouched.
    expect((await itemRow(done.itemId)).version).toBe(2);
    expect((await itemRow(done.itemId)).archived_at).toEqual(START);
    // One command: the same command id on every event, the requested item's event first.
    const evs = await rows<EventRow>(
      `select ${EVENT_COLUMNS} from events where board_id = $1 and type = 'item.archived'
         and occurred_at = $2 order by events.id`,
      [t.id, LATER],
    );
    expect(evs).toHaveLength(4);
    expect(new Set(evs.map((e) => e.command_id)).size).toBe(1);
    expect(evs[0]?.item_id).toBe(epic.itemId);
    expect(evs[0]?.payload.extra).toEqual({ childCount: 3 });
    expect(evs.slice(1).every((e) => e.payload.extra?.viaParentId === epic.itemId)).toBe(true);
    expect(evs.every((e) => (e.payload.snap as { archived: boolean }).archived)).toBe(true);

    // Bringing back: the item alone, or with its children.
    const alone = await must<{ unarchivedChildIds: string[] }>(
      'item.unarchive',
      { itemId: epic.itemId, expectedVersion: 2 },
      t,
    );
    expect(alone.unarchivedChildIds).toEqual([]);
    expect((await itemRow(s1.itemId)).archived_at).toEqual(LATER);
    for (const child of [s1, s2, task]) {
      await must('item.unarchive', { itemId: child.itemId, expectedVersion: 2 }, t);
    }
    await must(
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 3, archiveChildren: true },
      t,
    );
    const all = await must<{ unarchivedChildIds: string[] }>(
      'item.unarchive',
      { itemId: epic.itemId, expectedVersion: 4, archiveChildren: true },
      t,
    );
    // The child archived on its own before the epic stays archived.
    expect([...all.unarchivedChildIds].sort()).toEqual([s1.itemId, s2.itemId, task.itemId].sort());
    expect((await itemRow(done.itemId)).archived_at).toEqual(START);
    expect((await itemRow(task.itemId)).archived_at).toBeNull();
  });

  it('unarchive with archiveChildren restores only the children archived with the parent', async () => {
    const t = await team();
    const epic = await create(t, { type: 'epic', title: 'Epic' });
    const c1 = await create(t, { title: 'c1', parentId: epic.itemId });
    const c2 = await create(t, { title: 'c2', parentId: epic.itemId });
    const task = await create(t, { type: 'task', title: 't', parentId: c2.itemId });
    const c3 = await create(t, { title: 'c3', parentId: epic.itemId });
    // The clock stays on one instant: the marker must not depend on time.
    await must('item.archive', { itemId: c1.itemId, expectedVersion: 1 }, t);
    await must(
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
      t,
    );
    // c3 is unarchived and archived again on its own after the parent.
    await must('item.unarchive', { itemId: c3.itemId, expectedVersion: 2 }, t);
    await must('item.archive', { itemId: c3.itemId, expectedVersion: 3 }, t);
    const out = await must<{ unarchivedChildIds: string[] }>(
      'item.unarchive',
      { itemId: epic.itemId, expectedVersion: 2, archiveChildren: true },
      t,
    );
    expect([...out.unarchivedChildIds].sort()).toEqual([c2.itemId, task.itemId].sort());
    expect((await itemRow(c1.itemId)).archived_at).not.toBeNull();
    expect((await itemRow(c3.itemId)).archived_at).not.toBeNull();
    for (const id of [epic.itemId, c2.itemId, task.itemId]) {
      expect((await itemRow(id)).archived_at).toBeNull();
    }
    expect((await itemRow(c2.itemId)).version).toBe(3);
    expect((await itemRow(c1.itemId)).version).toBe(2);
  });

  it('archives a lone Epic with no children and an item whose children are all archived', async () => {
    const t = await team();
    const epic = await create(t, { type: 'epic', title: 'Epic' });
    const child = await create(t, { title: 'S', parentId: epic.itemId });
    await must('item.archive', { itemId: child.itemId, expectedVersion: 1 }, t);
    const out = await must<{ version: number }>(
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1 },
      t,
    );
    expect(out.version).toBe(2);
    const lone = await create(t, { type: 'epic', title: 'Lone' });
    expect(
      await exec(
        'item.archive',
        { itemId: lone.itemId, expectedVersion: 1, archiveChildren: true },
        user(U.member),
        t.key,
      ),
    ).toMatchObject({ ok: true });
  });

  it('marks an archived item of the active sprint as a scope change', async () => {
    const t = await team();
    const active = await addSprint(t, 'active', 1);
    const a = await create(t, { title: 'A', sprintId: active });
    await must('item.archive', { itemId: a.itemId, expectedVersion: 1 }, t);
    await must('item.unarchive', { itemId: a.itemId, expectedVersion: 2 }, t);
    const [archived] = await eventsOf(a.itemId, 'item.archived');
    const [restored] = await eventsOf(a.itemId, 'item.unarchived');
    expect(archived?.payload.extra).toEqual({
      scopeChange: { sprintId: active, direction: 'removed' },
    });
    expect(restored?.payload.extra).toEqual({
      scopeChange: { sprintId: active, direction: 'added' },
    });
    // Filed under the active sprint, like item.sprintSet.
    expect(archived?.sprint_id).toBe(active);
    expect(restored?.sprint_id).toBe(active);
    const planned = await addSprint(t, 'planned', 2);
    const p = await create(t, { title: 'P', sprintId: planned });
    await must('item.archive', { itemId: p.itemId, expectedVersion: 1 }, t);
    expect((await eventsOf(p.itemId, 'item.archived'))[0]?.sprint_id).toBeNull();
  });

  it('blocks update, toggle, assign, move, rank and setSprint on an archived item until unarchived', async () => {
    const t = await team();
    const a = await create(t, { title: 'A', criteria: [{ text: 'c' }] });
    const b = await create(t, { title: 'B' });
    await must('item.archive', { itemId: a.itemId, expectedVersion: 1 }, t);
    const base = { itemId: a.itemId, expectedVersion: 2 };
    const attempts: [string, unknown][] = [
      ['item.update', { ...base, changes: { title: 'x' } }],
      ['item.assign', { ...base, assigneeId: U.member }],
      ['item.move', { ...base, columnId: t.columns.Done }],
      ['item.rank', { ...base, position: { afterItemId: b.itemId } }],
      ['item.setSprint', { ...base, sprintId: null }],
    ];
    for (const [name, input] of attempts) {
      expect({ name, code: failure(await exec(name, input, user(U.member), t.key)).code }).toEqual({
        name,
        code: 'invalid_state',
      });
    }
    await must('item.unarchive', base, t);
    expect(
      await exec(
        'item.move',
        { ...base, expectedVersion: 3, columnId: t.columns.Done },
        user(U.member),
        t.key,
      ),
    ).toMatchObject({ ok: true });
  });

  it('refuses an item of another board and a viewer, and allows Anson', async () => {
    const t = await team();
    const other = await team();
    const foreign = await create(other, { title: 'F' });
    const a = await create(t, { title: 'A' });
    const input = { itemId: foreign.itemId, expectedVersion: 1 };
    for (const name of ['item.archive', 'item.unarchive']) {
      expect(failure(await exec(name, input, user(U.member), t.key)).code).toBe('not_found');
    }
    expect(
      failure(
        await exec('item.archive', { itemId: a.itemId, expectedVersion: 1 }, user(U.viewer), t.key),
      ).code,
    ).toBe('forbidden');
    expect(
      await exec('item.archive', { itemId: a.itemId, expectedVersion: 1 }, anson, t.key),
    ).toMatchObject({ ok: true });
  });
});

describe('item.link and item.unlink', () => {
  const rowsOpen = async (t: Team): Promise<string[]> =>
    (
      await rows<{ id: string }>(
        'select id from item_links where board_id = $1 and removed_at is null order by created_at, id',
        [t.id],
      )
    ).map((r) => r.id);

  interface LinkOut {
    linkId: string;
    fromItemId: string;
    toItemId: string;
    type: string;
  }
  const link = (t: Team, from: Created, to: Created, type: string, actor: Actor = user(U.member)) =>
    exec('item.link', { fromItemId: from.itemId, toItemId: to.itemId, type }, actor, t.key);

  it('links two items, writes one item.linked event and bumps no version', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    clock.set(LATER);
    const out = await must<LinkOut>(
      'item.link',
      { fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' },
      t,
    );
    expect(out).toMatchObject({ fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' });
    const stored = await rows<{ created_by: string; created_at: Date; removed_at: Date | null }>(
      'select created_by, created_at, removed_at from item_links where id = $1',
      [out.linkId],
    );
    expect(stored[0]).toEqual({ created_by: U.member, created_at: LATER, removed_at: null });
    expect((await itemRow(a.itemId)).version).toBe(1);
    expect((await itemRow(b.itemId)).version).toBe(1);
    const [ev] = await eventsOf(a.itemId, 'item.linked');
    expect(ev).toMatchObject({
      entity_type: 'item',
      entity_id: a.itemId,
      undoable: true,
      payload: {
        before: {},
        after: { linkId: out.linkId, fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' },
        snap: { group: 'todo', archived: false },
      },
    });
  });

  it('returns 422 invalid_link for a self link, a duplicate and a blocks cycle', async () => {
    const t = await team();
    const [a, b, c] = [
      await create(t, { title: 'A' }),
      await create(t, { title: 'B' }),
      await create(t, { title: 'C' }),
    ];
    const bad = async (from: Created, to: Created, type: string) => {
      const error = failure(await link(t, from, to, type));
      expect(error.code).toBe('invalid_link');
      expect(httpStatusFor(error.code)).toBe(422);
    };
    await bad(a, a, 'blocks');
    await bad(a, a, 'relates');
    await must('item.link', { fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' }, t);
    await bad(a, b, 'blocks'); // duplicate
    await bad(b, a, 'blocks'); // direct cycle
    await must('item.link', { fromItemId: b.itemId, toItemId: c.itemId, type: 'blocks' }, t);
    await bad(c, a, 'blocks'); // longer cycle
    // relates and duplicates are symmetric, so the reverse is a duplicate.
    await must('item.link', { fromItemId: a.itemId, toItemId: c.itemId, type: 'relates' }, t);
    await bad(c, a, 'relates');
    await bad(a, c, 'relates');
    await must('item.link', { fromItemId: a.itemId, toItemId: c.itemId, type: 'duplicates' }, t);
    await bad(c, a, 'duplicates');
    // A different type between the same pair is fine, and so is a blocks link that is no cycle.
    expect(await link(t, a, c, 'blocks')).toMatchObject({ ok: true });
    const stored = await scalar<number>(
      'select count(*)::int as v from item_links where board_id = $1',
      [t.id],
    );
    expect(stored).toBe(5);
  });

  it('refuses items of another board and archived items, and the roles', async () => {
    const t = await team();
    const other = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const foreign = await create(other, { title: 'F' });
    expect(failure(await link(t, a, foreign, 'relates')).code).toBe('not_found');
    expect(failure(await link(t, foreign, a, 'relates')).code).toBe('not_found');
    expect(
      failure(
        await exec(
          'item.link',
          { fromItemId: a.itemId, toItemId: randomUUID(), type: 'relates' },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('not_found');
    await must('item.archive', { itemId: b.itemId, expectedVersion: 1 }, t);
    expect(failure(await link(t, a, b, 'relates')).code).toBe('invalid_state');
    const c = await create(t, { title: 'C' });
    expect(failure(await link(t, a, c, 'relates', user(U.viewer))).code).toBe('forbidden');
    expect(failure(await link(t, a, c, 'relates', user(U.stranger))).code).toBe('not_found');
    expect(failure(await link(t, a, c, 'relates', system)).code).toBe('forbidden');
    expect(await link(t, a, c, 'relates', anson)).toMatchObject({ ok: true });
    expect(
      failure(
        await exec(
          'item.link',
          { fromItemId: a.itemId, toItemId: c.itemId, type: 'causes' },
          user(U.member),
          t.key,
        ),
      ).code,
    ).toBe('validation_failed');
  });

  it('unlink sets removed_at, keeps the row, writes item.unlinked and allows linking again', async () => {
    const t = await team();
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const first = await must<LinkOut>(
      'item.link',
      { fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' },
      t,
    );
    clock.set(LATER);
    const out = await must<LinkOut>('item.unlink', { linkId: first.linkId }, t);
    expect(out).toEqual(first);
    const row = await rows<{ removed_at: Date | null }>(
      'select removed_at from item_links where id = $1',
      [first.linkId],
    );
    expect(row[0]?.removed_at).toEqual(LATER);
    const [ev] = await eventsOf(a.itemId, 'item.unlinked');
    expect(ev).toMatchObject({
      undoable: true,
      payload: {
        before: { linkId: first.linkId, fromItemId: a.itemId, toItemId: b.itemId, type: 'blocks' },
        after: {},
        snap: { group: 'todo' },
      },
    });
    // The reverse blocks link is no cycle any more, and the same pair can be linked again.
    expect(await link(t, b, a, 'blocks')).toMatchObject({ ok: true });
    const again = await must<LinkOut>(
      'item.unlink',
      { linkId: (await rowsOpen(t))[0] as string },
      t,
    );
    expect(again.type).toBe('blocks');
    expect(await link(t, a, b, 'blocks')).toMatchObject({ ok: true });
    expect(
      await scalar<number>('select count(*)::int as v from item_links where board_id = $1', [t.id]),
    ).toBe(3);
    // A repeated unlink is harmless and writes nothing.
    const events = await eventCount(t.id);
    await must('item.unlink', { linkId: first.linkId }, t);
    expect(await eventCount(t.id)).toBe(events);
  });

  it('unlink answers not_found for an unknown link or one of another board, and checks roles', async () => {
    const t = await team();
    const other = await team();
    const x = await create(other, { title: 'X' });
    const y = await create(other, { title: 'Y' });
    const foreign = await must<LinkOut>(
      'item.link',
      { fromItemId: x.itemId, toItemId: y.itemId, type: 'relates' },
      other,
    );
    const call = (linkId: string, actor: Actor = user(U.member)) =>
      exec('item.unlink', { linkId }, actor, t.key);
    expect(failure(await call(foreign.linkId)).code).toBe('not_found');
    expect(failure(await call(randomUUID())).code).toBe('not_found');
    const a = await create(t, { title: 'A' });
    const b = await create(t, { title: 'B' });
    const mine = await must<LinkOut>(
      'item.link',
      { fromItemId: a.itemId, toItemId: b.itemId, type: 'relates' },
      t,
    );
    expect(failure(await call(mine.linkId, user(U.viewer))).code).toBe('forbidden');
    expect(failure(await call(mine.linkId, user(U.stranger))).code).toBe('not_found');
    expect(failure(await call(mine.linkId, system)).code).toBe('forbidden');
    expect(await call(mine.linkId, anson)).toMatchObject({ ok: true });
    expect(
      await scalar<Date | null>('select removed_at as v from item_links where id = $1', [
        foreign.linkId,
      ]),
    ).toBeNull();
  });
});

describe('rank.rebalance', () => {
  it('is for the system actor only: users, admins and Anson are forbidden', async () => {
    const t = await team();
    for (const actor of [
      user(U.owner),
      user(U.member),
      user(U.admin, 'admin'),
      user(U.viewer),
      anson,
    ]) {
      expect(failure(await exec('rank.rebalance', {}, actor, t.key)).code).toBe('forbidden');
    }
    expect(failure(await exec('rank.rebalance', { x: 1 }, system, t.key)).code).toBe(
      'validation_failed',
    );
    expect(failure(await exec('rank.rebalance', {}, user(U.stranger), t.key)).code).toBe(
      'not_found',
    );
  });

  it('does nothing and writes no event while no key is longer than 64 characters', async () => {
    const t = await team();
    for (let i = 0; i < 5; i++) await create(t, { title: `i${i}` });
    const ranks = await ranksOf(t);
    const events = await eventCount(t.id);
    const out = await must<{ count: number }>('rank.rebalance', {}, t, system);
    expect(out.count).toBe(0);
    expect(await ranksOf(t)).toEqual(ranks);
    expect(await eventCount(t.id)).toBe(events);
  });

  it('renumbers the board in one transaction with one count-only event', async () => {
    const t = await team();
    const other = await team();
    const items: Created[] = [];
    for (let i = 0; i < 6; i++) items.push(await create(t, { title: `i${i}` }));
    const foreign = await create(other, { title: 'F' });
    await must('item.archive', { itemId: items[1]?.itemId, expectedVersion: 1 }, t);
    // A 70-character key is out of range (manual edit): the order stays, the keys shrink.
    await db.owner.query('update items set rank = $2 where id = $1', [
      items[2]?.itemId,
      `${(await itemRow(items[2]?.itemId as string)).rank}${'1'.repeat(70)}`,
    ]);
    // Two tied keys, one of them on an archived item (items[1]).
    await db.owner.query(
      'update items set rank = (select rank from items where id = $1) where id = $2',
      [items[1]?.itemId, items[4]?.itemId],
    );
    const orderBefore = (await boardOrder(t)).map((r) => r.id);
    const versions = await rows<{ id: string; version: number }>(
      'select id, version from items where board_id = $1 order by id',
      [t.id],
    );
    const otherRank = (await itemRow(foreign.itemId)).rank;
    const out = await must<{ count: number }>('rank.rebalance', {}, t, system);
    expect(out.count).toBe(6);
    const order = await boardOrder(t);
    expect(order.map((r) => r.id)).toEqual(orderBefore);
    expect(order.every((r) => r.rank.length === 4)).toBe(true);
    expect(new Set(order.map((r) => r.rank)).size).toBe(6);
    // Versions and the other board are untouched; archived items are renumbered like the rest.
    expect(
      await rows<{ id: string; version: number }>(
        'select id, version from items where board_id = $1 order by id',
        [t.id],
      ),
    ).toEqual(versions);
    expect((await itemRow(foreign.itemId)).rank).toBe(otherRank);
    const evs = await boardEvents(t.id, 'board.ranksRebalanced');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      entity_type: 'board',
      entity_id: t.id,
      actor_type: 'system',
      undoable: false,
      payload: { extra: { count: 6 } },
    });
    expect(Object.keys(evs[0]?.payload ?? {})).toEqual(['extra']);
    // Run again: nothing is too long any more.
    expect((await must<{ count: number }>('rank.rebalance', {}, t, system)).count).toBe(0);
    expect(await boardEvents(t.id, 'board.ranksRebalanced')).toHaveLength(1);
  });
});
