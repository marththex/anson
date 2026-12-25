import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { sprintComplete, sprintStart } from '../../src/server/commands/sprint-lifecycle';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { runIdOn, withRun } from '../support/runs';
import type { TestDb } from '../support/db';

const U = {
  admin: '16000000-0000-4000-8000-000000000001',
  owner: '16000000-0000-4000-8000-000000000002',
  member: '16000000-0000-4000-8000-000000000003',
  member2: '16000000-0000-4000-8000-000000000004',
  viewer: '16000000-0000-4000-8000-000000000005',
  stranger: '16000000-0000-4000-8000-000000000006',
};
const RUN_ID = '56000000-0000-4000-8000-000000000001';
const START = new Date('2027-01-05T10:00:00.000Z');

// Sprints used below, Monday to Friday, two weeks each.
const S1 = { startDate: '2027-01-04', endDate: '2027-01-15' };
const S2 = { startDate: '2027-01-18', endDate: '2027-01-29' };
const S3 = { startDate: '2027-02-01', endDate: '2027-02-12' };

let db: TestDb;
let clock: FakeClock;
let boardCounter = 0;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const admin = user(U.admin, 'admin');
const anson: Actor = {
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Running the sprint ceremony',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

async function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock,
    requestId: 'req-life',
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
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  sprint_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
  run_id: string | null;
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
  entity_version, actor_type, actor_id, run_id, undoable, command_id, payload`;
const boardEvents = (boardId: string, type: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select ${EVENT_COLUMNS} from events where board_id = $1 and type = $2 order by events.id`,
    [boardId, type],
  );
const commandEvents = (commandId: string): Promise<EventRow[]> =>
  rows<EventRow>(`select ${EVENT_COLUMNS} from events where command_id = $1 order by events.id`, [
    commandId,
  ]);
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

/** A fresh board (Monday to Friday, 14-day sprints starting Monday) with an Owner, two members and
 * a viewer; Anson is a member from `board.create`. */
async function team(timezone = 'Europe/Berlin'): Promise<Team> {
  const key = `SL${++boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Board ${key}`,
      key,
      ...DEFAULT_BOARD_SETTINGS,
      timezone,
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
  const cols = await rows<{ id: string; name: string }>(
    'select id, name from columns where board_id = $1',
    [id],
  );
  return { key, id, columns: Object.fromEntries(cols.map((c) => [c.name, c.id])) };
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

/** Like `must`, but also returns the command id of the events it wrote. */
async function mustWithCommand<T = Record<string, unknown>>(
  name: string,
  input: unknown,
  t: Team,
  actor: Actor = user(U.member),
): Promise<{ value: T; events: EventRow[] }> {
  const before = await scalar<string>(
    'select coalesce(max(id), 0)::text as v from events where board_id = $1',
    [t.id],
  );
  const value = await must<T>(name, input, t, actor);
  const events = await rows<EventRow>(
    `select ${EVENT_COLUMNS} from events where board_id = $1 and id > $2 order by events.id`,
    [t.id, before],
  );
  return { value, events };
}

const failure = (res: Awaited<ReturnType<typeof exec>>) => {
  if (res.ok) throw new Error('expected an error');
  return res.error;
};

const codeOf = async (
  name: string,
  input: unknown,
  actor: Actor,
  t: Team,
): Promise<{ code: string; fields: string[] }> => {
  const e = failure(await exec(name, input, actor, t.key));
  return { code: e.code, fields: (e.fields ?? []).map((f) => f.path) };
};

interface SprintValue {
  sprintId: string;
  number: number;
  startDate: string;
  endDate: string;
  version: number;
}

const createSprint = (t: Team, range: { startDate: string; endDate: string }) =>
  must<SprintValue>('sprint.create', range, t);

interface SprintRow {
  number: number;
  state: string;
  start_date: string;
  end_date: string;
  started_at: Date | null;
  completed_at: Date | null;
  committed_points: string | null;
  committed_item_count: number | null;
  completed_points: string | null;
  completed_item_count: number | null;
  start_no: number;
  notes: string;
  archived_at: Date | null;
  version: number;
}
const sprintRow = (id: string): Promise<SprintRow> =>
  rows<SprintRow>(
    `select number, state, start_date::text, end_date::text, started_at, completed_at,
            committed_points::text, committed_item_count, completed_points::text,
            completed_item_count, start_no, notes, archived_at, version
       from sprints where id = $1`,
    [id],
  ).then((r) => r[0] as SprintRow);

interface ItemOptions {
  points?: number;
  column?: string;
  sprintId?: string | null;
}

/** An item in the sprint and column asked for (the column is a name, default To Do). */
async function mkItem(t: Team, options: ItemOptions = {}): Promise<string> {
  const v = await must<{ itemId: string }>(
    'item.create',
    {
      type: 'story',
      title: 'Story',
      ...(options.points === undefined ? {} : { points: options.points }),
      ...(options.sprintId === undefined || options.sprintId === null
        ? {}
        : { sprintId: options.sprintId }),
      ...(options.column === undefined ? {} : { columnId: t.columns[options.column] }),
    },
    t,
  );
  return v.itemId;
}

interface ItemRow {
  sprint_id: string | null;
  column_id: string;
  version: number;
  done_at: Date | null;
  archived_at: Date | null;
}
const itemRow = (id: string): Promise<ItemRow> =>
  rows<ItemRow>(
    'select sprint_id, column_id, version, done_at, archived_at from items where id = $1',
    [id],
  ).then((r) => r[0] as ItemRow);

interface CommitmentRow {
  item_id: string;
  start_no: number;
  points: string | null;
}
const commitments = (sprintId: string): Promise<CommitmentRow[]> =>
  rows<CommitmentRow>(
    `select item_id, start_no, points::text from sprint_commitments
      where sprint_id = $1 order by start_no, item_id`,
    [sprintId],
  );

/** The invariants of the sprint state machine, true after every command (P2-04 review). */
async function expectInvariants(t: Team): Promise<void> {
  const all = await rows<SprintRow & { id: string }>(
    `select id, state, started_at, completed_at, start_no, archived_at, committed_item_count
       from sprints where board_id = $1`,
    [t.id],
  );
  expect(all.filter((s) => s.state === 'active').length).toBeLessThanOrEqual(1);
  for (const s of all) {
    if (s.state === 'planned') {
      expect({ id: s.id, completed: s.completed_at }).toEqual({ id: s.id, completed: null });
    } else {
      // Active and completed sprints were started: a start number and a start time.
      expect({ id: s.id, started: s.started_at !== null, noOk: s.start_no >= 1 }).toEqual({
        id: s.id,
        started: true,
        noOk: true,
      });
      expect(s.archived_at).toBeNull();
    }
    if (s.state === 'active') expect(s.completed_at).toBeNull();
    if (s.state === 'completed') expect(s.completed_at).not.toBeNull();
    // No commitment row of a sprint is newer than the sprint's current start_no.
    const newer = await scalar<number>(
      'select count(*)::int as v from sprint_commitments where sprint_id = $1 and start_no > $2',
      [s.id, s.start_no],
    );
    expect(newer).toBe(0);
  }
}

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user') =>
    db.owner.query(`insert into users (id, username, display_name, role) values ($1, $2, $2, $3)`, [
      id,
      name,
      role,
    ]);
  await insertUser(U.admin, 'sl-admin', 'admin');
  await insertUser(U.owner, 'sl-owner', 'user');
  await insertUser(U.member, 'sl-member', 'user');
  await insertUser(U.member2, 'sl-member2', 'user');
  await insertUser(U.viewer, 'sl-viewer', 'user');
  await insertUser(U.stranger, 'sl-stranger', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

describe('registry entries', () => {
  it('registers sprint.start and sprint.complete: member, versioned, allowed for Anson', () => {
    for (const name of ['sprint.start', 'sprint.complete']) {
      const def = commandRegistry.get(name);
      expect({
        name,
        minRole: def?.minRole,
        versioned: def?.versioned,
        anson: def?.ansonAllowed,
      }).toEqual({ name, minRole: 'member', versioned: true, anson: true });
    }
  });

  it('reports the autonomy action types of design 4.3', () => {
    expect(sprintStart.actionTypes({}, undefined)).toEqual(['commit_sprint']);
    expect(sprintComplete.actionTypes({}, undefined)).toEqual(['complete_sprint']);
  });

  it('maps the one-active-sprint index to invalid_state', () => {
    expect(sprintStart.constraintErrors).toEqual({ sprints_one_active_idx: 'invalid_state' });
    expect(sprintComplete.constraintErrors).toEqual({ sprints_one_active_idx: 'invalid_state' });
  });
});

describe('sprint.start', () => {
  it('starts a planned sprint: commitments, totals, one version bump, one event', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    const b = await mkItem(t, { points: 5, sprintId: sprint.sprintId, column: 'In Progress' });
    const c = await mkItem(t, { sprintId: sprint.sprintId }); // no points
    const archived = await mkItem(t, { points: 13, sprintId: sprint.sprintId });
    await must('item.archive', { itemId: archived, expectedVersion: 1 }, t);
    await mkItem(t, { points: 8 }); // backlog item, not in the sprint
    clock.set(new Date('2027-01-05T11:30:00.000Z'));
    const events = await eventCount(t.id);

    const { value, events: written } = await mustWithCommand<{
      sprintId: string;
      version: number;
      startNo: number;
      startedAt: string;
      committedPoints: number;
      committedItemCount: number;
    }>('sprint.start', { sprintId: sprint.sprintId, expectedVersion: sprint.version }, t);

    expect(value).toMatchObject({
      sprintId: sprint.sprintId,
      version: sprint.version + 1,
      startNo: 1,
      startedAt: '2027-01-05T11:30:00.000Z',
      committedPoints: 8,
      committedItemCount: 3,
    });
    const row = await sprintRow(sprint.sprintId);
    expect(row).toMatchObject({
      state: 'active',
      start_no: 1,
      committed_points: '8.0',
      committed_item_count: 3,
      completed_at: null,
      completed_points: null,
      completed_item_count: null,
      version: 2,
    });
    expect(row.started_at?.toISOString()).toBe('2027-01-05T11:30:00.000Z');

    const set = await commitments(sprint.sprintId);
    expect(set.map((r) => [r.item_id, r.start_no, r.points]).sort()).toEqual(
      [
        [a, 1, '3.0'],
        [b, 1, '5.0'],
        [c, 1, null],
      ].sort(),
    );

    // One event (the commitments are rows, not events).
    expect(await eventCount(t.id)).toBe(events + 1);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      type: 'sprint.started',
      entity_type: 'sprint',
      entity_id: sprint.sprintId,
      sprint_id: sprint.sprintId,
      item_id: null,
      entity_version: 2,
      actor_type: 'user',
      actor_id: U.member,
      undoable: true,
    });
    expect(written[0]?.payload).toMatchObject({
      before: {
        state: 'planned',
        startedAt: null,
        committedPoints: null,
        committedItemCount: null,
      },
      after: {
        state: 'active',
        startedAt: '2027-01-05T11:30:00.000Z',
        committedPoints: 8,
        committedItemCount: 3,
      },
      extra: { startNo: 1 },
    });
    await expectInvariants(t);
  });

  it('records the points at the moment of the start, not later ones', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    await must('sprint.start', { sprintId: sprint.sprintId, expectedVersion: 1 }, t);
    await must('item.update', { itemId: a, expectedVersion: 1, changes: { points: 13 } }, t);
    expect((await commitments(sprint.sprintId))[0]).toMatchObject({ item_id: a, points: '3.0' });
    expect((await sprintRow(sprint.sprintId)).committed_points).toBe('3.0');
  });

  it('refuses an empty sprint (422 on allowEmpty) unless allowEmpty is true', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const archived = await mkItem(t, { points: 2, sprintId: sprint.sprintId });
    await must('item.archive', { itemId: archived, expectedVersion: 1 }, t);
    const events = await eventCount(t.id);

    for (const input of [
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      { sprintId: sprint.sprintId, expectedVersion: 1, allowEmpty: false },
    ]) {
      const res = failure(await exec('sprint.start', input, user(U.member), t.key));
      expect(res.code).toBe('validation_failed');
      expect(res.fields?.map((f) => f.path)).toEqual(['allowEmpty']);
    }
    expect(await eventCount(t.id)).toBe(events);
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      state: 'planned',
      start_no: 0,
      started_at: null,
      version: 1,
    });

    const started = await must<{ committedPoints: number; committedItemCount: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    expect(started).toMatchObject({ committedPoints: 0, committedItemCount: 0 });
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      state: 'active',
      start_no: 1,
      committed_points: '0.0',
      committed_item_count: 0,
    });
    expect(await commitments(sprint.sprintId)).toEqual([]);
    await expectInvariants(t);
  });

  it('allows one active sprint: a second start, a restart and a completed sprint are invalid_state', async () => {
    const t = await team();
    const one = await createSprint(t, S1);
    const two = await createSprint(t, S2);
    await mkItem(t, { sprintId: one.sprintId });
    await mkItem(t, { sprintId: two.sprintId });
    await must('sprint.start', { sprintId: one.sprintId, expectedVersion: 1 }, t);
    const events = await eventCount(t.id);

    expect(
      (
        await codeOf(
          'sprint.start',
          { sprintId: two.sprintId, expectedVersion: 1 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    // The active sprint itself cannot be started again.
    expect(
      (
        await codeOf(
          'sprint.start',
          { sprintId: one.sprintId, expectedVersion: 2 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect(await eventCount(t.id)).toBe(events);
    expect((await sprintRow(two.sprintId)).state).toBe('planned');
    expect(await commitments(two.sprintId)).toEqual([]);

    // A completed sprint is never restarted, even when the board has no active sprint.
    const done = await must<{ version: number }>(
      'sprint.complete',
      { sprintId: one.sprintId, expectedVersion: 2 },
      t,
    );
    expect(
      (
        await codeOf(
          'sprint.start',
          { sprintId: one.sprintId, expectedVersion: done.version, allowEmpty: true },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect((await sprintRow(one.sprintId)).state).toBe('completed');
    // With no active sprint left, the planned one starts.
    await must('sprint.start', { sprintId: two.sprintId, expectedVersion: 1 }, t);
    await expectInvariants(t);
  });

  it('lets exactly one of two concurrent starts win', async () => {
    const t = await team();
    const one = await createSprint(t, S1);
    const two = await createSprint(t, S2);
    await mkItem(t, { sprintId: one.sprintId });
    await mkItem(t, { sprintId: two.sprintId });
    const results = await Promise.all([
      exec('sprint.start', { sprintId: one.sprintId, expectedVersion: 1 }, user(U.member), t.key),
      exec('sprint.start', { sprintId: two.sprintId, expectedVersion: 1 }, user(U.owner), t.key),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const lost = results.find((r) => !r.ok);
    expect(lost && !lost.ok ? lost.error.code : null).toBe('invalid_state');
    expect(
      await scalar<number>(
        "select count(*)::int as v from sprints where board_id = $1 and state = 'active'",
        [t.id],
      ),
    ).toBe(1);
    await expectInvariants(t);
  });

  it('answers version_conflict with the current sprint for a stale version', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { sprintId: sprint.sprintId });
    await must('sprint.update', { sprintId: sprint.sprintId, expectedVersion: 1, goal: 'Ship' }, t);
    const events = await eventCount(t.id);
    const e = failure(
      await exec(
        'sprint.start',
        { sprintId: sprint.sprintId, expectedVersion: 1 },
        user(U.member),
        t.key,
      ),
    );
    expect(e.code).toBe('version_conflict');
    expect(e.current).toMatchObject({ id: sprint.sprintId, goal: 'Ship', version: 2 });
    expect(await eventCount(t.id)).toBe(events);
    expect((await sprintRow(sprint.sprintId)).state).toBe('planned');
  });

  it('checks the role and the ids: viewer forbidden, stranger not_found, system forbidden', async () => {
    const t = await team();
    const other = await team();
    const sprint = await createSprint(t, S1);
    const foreign = await createSprint(other, S1);
    await mkItem(t, { sprintId: sprint.sprintId });
    const input = { sprintId: sprint.sprintId, expectedVersion: 1 };
    expect((await codeOf('sprint.start', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('sprint.start', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await codeOf('sprint.start', input, system, t)).code).toBe('forbidden');
    // A sprint of another board and an unknown id are not found; the foreign sprint is untouched.
    for (const sprintId of [foreign.sprintId, randomUUID()]) {
      expect(
        (await codeOf('sprint.start', { sprintId, expectedVersion: 1 }, user(U.member), t)).code,
      ).toBe('not_found');
    }
    expect((await sprintRow(foreign.sprintId)).state).toBe('planned');
    // An archived planned sprint counts as no sprint.
    const gone = await createSprint(t, S3);
    await db.owner.query('update sprints set archived_at = $2 where id = $1', [
      gone.sprintId,
      START,
    ]);
    expect(
      (
        await codeOf(
          'sprint.start',
          { sprintId: gone.sprintId, expectedVersion: 1, allowEmpty: true },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('not_found');
    expect((await sprintRow(sprint.sprintId)).state).toBe('planned');
  });

  it('lets an Owner, an admin and Anson start a sprint; Anson is recorded with its run', async () => {
    for (const actor of [user(U.owner), admin, anson]) {
      const t = await team();
      const sprint = await createSprint(t, S1);
      await mkItem(t, { sprintId: sprint.sprintId });
      await must('sprint.start', { sprintId: sprint.sprintId, expectedVersion: 1 }, t, actor);
      const [ev] = await boardEvents(t.id, 'sprint.started');
      expect(ev?.actor_type).toBe(actor.type);
      if (actor.type === 'anson') expect(ev?.run_id).toBe(runIdOn(t.key, RUN_ID));
    }
  });

  it('records scope changes after the start as events and keeps the commitment set', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    const late = await mkItem(t, { points: 5 });
    await must('sprint.start', { sprintId: sprint.sprintId, expectedVersion: 1 }, t);
    await must(
      'item.setSprint',
      { itemId: late, expectedVersion: 1, sprintId: sprint.sprintId },
      t,
    );
    await must('item.setSprint', { itemId: a, expectedVersion: 1, sprintId: null }, t);

    const scope = await boardEvents(t.id, 'item.sprintSet');
    expect(scope.map((e) => e.payload.extra)).toEqual([
      { scopeChange: { sprintId: sprint.sprintId, direction: 'added' } },
      { scopeChange: { sprintId: sprint.sprintId, direction: 'removed' } },
    ]);
    // The commitment rows and the committed totals stay what they were at the start.
    expect((await commitments(sprint.sprintId)).map((r) => r.item_id)).toEqual([a]);
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      committed_points: '3.0',
      committed_item_count: 1,
    });
  });

  it('writes a new commitment set under start_no + 1 when a started sprint went back to planned', async () => {
    // The undo of sprint.start arrives with P2-12; this reproduces its effect on the row (state
    // planned, started_at and committed_* cleared, commitment rows kept) and runs the real start.
    const t = await team();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    const first = await must<{ version: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    await expectInvariants(t);
    await db.owner.query(
      `update sprints set state = 'planned', started_at = null, committed_points = null,
              committed_item_count = null, version = version + 1 where id = $1`,
      [sprint.sprintId],
    );
    await expectInvariants(t);
    const b = await mkItem(t, { points: 5, sprintId: sprint.sprintId });
    const second = await must<{ startNo: number; committedItemCount: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: first.version + 1 },
      t,
    );
    expect(second).toMatchObject({ startNo: 2, committedItemCount: 2 });

    const set = await commitments(sprint.sprintId);
    expect(set.filter((r) => r.start_no === 1).map((r) => r.item_id)).toEqual([a]);
    expect(
      set
        .filter((r) => r.start_no === 2)
        .map((r) => r.item_id)
        .sort(),
    ).toEqual([a, b].sort());
    // Every row written by a start carries the start_no the sprint had at that start; the current
    // set is the one that matches the committed count.
    const row = await sprintRow(sprint.sprintId);
    expect(set.filter((r) => r.start_no === row.start_no)).toHaveLength(
      row.committed_item_count as number,
    );
    await expectInvariants(t);
  });
});

describe('sprint.start capacity (daysOff clamping)', () => {
  const setCap = (t: Team, sprintId: string, userId: string, daysOff: number, focusFactor = 0.8) =>
    must('sprint.setCapacity', { sprintId, userId, daysOff, focusFactor }, t);

  it('counts the team with the defaults and each person days off', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1); // 10 working days
    await mkItem(t, { sprintId: sprint.sprintId });
    await setCap(t, sprint.sprintId, U.member, 2, 0.5);
    const v = await must<{ capacity: Record<string, number> }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    // Owner and member2 have the defaults (10 days, 0.8 = 8); member has 8 days at 0.5 = 4.
    expect(v.capacity).toEqual({
      workingDays: 10,
      members: 3,
      availableDays: 28,
      capacityDays: 20,
    });
    const [ev] = await boardEvents(t.id, 'sprint.started');
    expect(ev?.payload.extra?.capacity).toEqual(v.capacity);
  });

  it('clamps days off that exceed the working days after the sprint shrank', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { sprintId: sprint.sprintId });
    await setCap(t, sprint.sprintId, U.member, 8);
    // The sprint shrinks to Monday to Wednesday: 3 working days, but the stored 8 stays 8.
    await must(
      'sprint.update',
      { sprintId: sprint.sprintId, expectedVersion: 1, endDate: '2027-01-06' },
      t,
    );
    const v = await must<{ capacity: Record<string, number> }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 2 },
      t,
    );
    // member: available 0 (days off clamped to 3), owner and member2: 3 days at 0.8 = 2.4 each.
    expect(v.capacity).toEqual({ workingDays: 3, members: 3, availableDays: 6, capacityDays: 4.8 });
    expect(
      await scalar<string>(
        'select days_off::text as v from sprint_capacity where sprint_id = $1 and user_id = $2',
        [sprint.sprintId, U.member],
      ),
    ).toBe('8.0');
  });

  it('clamps days off that exceed the working days after board.update changed them', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { sprintId: sprint.sprintId });
    await setCap(t, sprint.sprintId, U.member, 8);
    const version = await scalar<number>('select version as v from boards where id = $1', [t.id]);
    await must('board.update', { expectedVersion: version, workingDays: [1, 2] }, t, user(U.owner));
    const v = await must<{ capacity: Record<string, number> }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    // Monday and Tuesday of two weeks: 4 working days. member: 0 available; the others 3.2 each.
    expect(v.capacity).toEqual({ workingDays: 4, members: 3, availableDays: 8, capacityDays: 6.4 });
    // A new value past the 4 days is still refused by sprint.setCapacity (validation stays strict).
    expect(
      (
        await codeOf(
          'sprint.setCapacity',
          { sprintId: sprint.sprintId, userId: U.member, daysOff: 5, focusFactor: 0.8 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('validation_failed');
  });

  it('ignores people who are no longer live human Owners or Members', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { sprintId: sprint.sprintId });
    await setCap(t, sprint.sprintId, U.member2, 1);
    await db.owner.query(
      'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
      [t.id, U.member2],
    );
    const v = await must<{ capacity: Record<string, number> }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    expect(v.capacity).toMatchObject({ members: 2, availableDays: 20, capacityDays: 16 });
  });
});

/**
 * An active sprint with five committed items (3, 2, 5, 8 and 1 points). One hour after the start
 * the first two (3 + 2 points) are moved to Done, so three are unfinished (5, 8, 1) and the Done
 * items finished after the start. The clock stays one hour after the start.
 */
async function activeSprint(t: Team, range = S1) {
  const sprint = await createSprint(t, range);
  const items = {
    done1: await mkItem(t, { points: 3, sprintId: sprint.sprintId }),
    done2: await mkItem(t, { points: 2, sprintId: sprint.sprintId }),
    todo: await mkItem(t, { points: 5, sprintId: sprint.sprintId }),
    progress: await mkItem(t, { points: 8, column: 'In Progress', sprintId: sprint.sprintId }),
    review: await mkItem(t, { points: 1, column: 'Review', sprintId: sprint.sprintId }),
  };
  const started = await must<{ version: number }>(
    'sprint.start',
    { sprintId: sprint.sprintId, expectedVersion: sprint.version },
    t,
  );
  clock.advance(3_600_000);
  for (const id of [items.done1, items.done2]) {
    await must('item.move', { itemId: id, expectedVersion: 1, columnId: t.columns.Done }, t);
  }
  return { sprint, items, version: started.version };
}

describe('sprint.complete', () => {
  it('carries unfinished items to the earliest planned sprint by default; Done items stay', async () => {
    const t = await team();
    // The later sprint is created first, so the earliest by date is not the lowest number.
    const later = await createSprint(t, S3);
    const next = await createSprint(t, S2);
    const { sprint, items, version } = await activeSprint(t);
    const before = await Promise.all(Object.values(items).map((id) => itemRow(id)));
    clock.set(new Date('2027-01-15T16:00:00.000Z'));

    const { value, events } = await mustWithCommand<{
      sprintId: string;
      version: number;
      completedAt: string;
      completedPoints: number;
      completedItemCount: number;
      carried: { itemId: string; sprintId: string | null }[];
      createdSprintId: string | null;
    }>('sprint.complete', { sprintId: sprint.sprintId, expectedVersion: version }, t);

    expect(value).toMatchObject({
      sprintId: sprint.sprintId,
      version: version + 1,
      completedAt: '2027-01-15T16:00:00.000Z',
      completedPoints: 5,
      completedItemCount: 2,
      createdSprintId: null,
    });
    expect(value.carried.map((c) => c.itemId).sort()).toEqual(
      [items.todo, items.progress, items.review].sort(),
    );
    expect(value.carried.every((c) => c.sprintId === next.sprintId)).toBe(true);

    const row = await sprintRow(sprint.sprintId);
    expect(row).toMatchObject({
      state: 'completed',
      completed_points: '5.0',
      completed_item_count: 2,
      committed_points: '19.0',
      committed_item_count: 5,
      start_no: 1,
      version: version + 1,
    });
    expect(row.completed_at?.toISOString()).toBe('2027-01-15T16:00:00.000Z');

    // Done items stay (and keep their version); the others moved to the earliest planned sprint.
    for (const id of [items.done1, items.done2]) {
      expect(await itemRow(id)).toMatchObject({ sprint_id: sprint.sprintId });
    }
    for (const id of [items.todo, items.progress, items.review]) {
      expect(await itemRow(id)).toMatchObject({ sprint_id: next.sprintId });
    }
    expect((await itemRow(items.done1)).version).toBe(before[0]?.version);
    expect((await itemRow(items.todo)).version).toBe((before[2]?.version ?? 0) + 1);
    expect(await sprintRow(later.sprintId)).toMatchObject({ state: 'planned', version: 1 });
    // The commitments of the start stay as they were.
    expect(await commitments(sprint.sprintId)).toHaveLength(5);

    // One command id for every event: three item moves and the completion, the completion last.
    expect(events.map((e) => e.type)).toEqual([
      'item.sprintSet',
      'item.sprintSet',
      'item.sprintSet',
      'sprint.completed',
    ]);
    expect(new Set(events.map((e) => e.command_id)).size).toBe(1);
    expect(await commandEvents(events[0]?.command_id as string)).toHaveLength(4);
    const moved = events.slice(0, 3);
    expect(moved.map((e) => e.item_id).sort()).toEqual(
      [items.todo, items.progress, items.review].sort(),
    );
    for (const e of moved) {
      expect(e).toMatchObject({
        entity_type: 'item',
        sprint_id: sprint.sprintId,
        actor_type: 'user',
        actor_id: U.member,
        undoable: false,
      });
      expect(e.payload.before).toEqual({ sprintId: sprint.sprintId });
      expect(e.payload.after).toEqual({ sprintId: next.sprintId });
      expect(e.payload.snap).toMatchObject({ sprintId: next.sprintId, archived: false });
      // Completion is not a scope change.
      expect(e.payload.extra).toEqual({
        carryOver: { fromSprintId: sprint.sprintId, toSprintId: next.sprintId },
      });
    }
    expect(moved.find((e) => e.item_id === items.progress)?.payload.snap).toMatchObject({
      group: 'in_progress',
      points: 8,
      columnId: t.columns['In Progress'],
    });
    expect(events[3]).toMatchObject({
      type: 'sprint.completed',
      entity_type: 'sprint',
      entity_id: sprint.sprintId,
      sprint_id: sprint.sprintId,
      entity_version: version + 1,
      undoable: true,
    });
    expect(events[3]?.payload).toMatchObject({
      before: { state: 'active', completedPoints: null, completedItemCount: null },
      after: {
        state: 'completed',
        completedAt: '2027-01-15T16:00:00.000Z',
        completedPoints: 5,
        completedItemCount: 2,
      },
      extra: { carriedItemCount: 3, carriedPoints: 14, doneItemCount: 2, createdSprintId: null },
    });
    await expectInvariants(t);
  });

  it('counts the Done group as it is at completion, and keeps done_at', async () => {
    const t = await team();
    await createSprint(t, S2);
    const { sprint, items, version } = await activeSprint(t);
    // The review item is moved to Done after the start: it counts and stays.
    await must(
      'item.move',
      { itemId: items.review, expectedVersion: 1, columnId: t.columns.Done },
      t,
    );
    const doneAt = (await itemRow(items.review)).done_at;
    expect(doneAt).not.toBeNull();
    const v = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: version },
      t,
    );
    expect(v).toMatchObject({ completedPoints: 6, completedItemCount: 3 });
    expect(await itemRow(items.review)).toMatchObject({
      sprint_id: sprint.sprintId,
      done_at: doneAt,
    });
  });

  it('creates the next sprint when none is planned (next_sprint, also the default)', async () => {
    for (const input of [{}, { defaultCarryOver: 'next_sprint' }]) {
      const t = await team();
      const { sprint, items, version } = await activeSprint(t);
      const counter = await scalar<number>(
        'select next_sprint_number as v from board_state where board_id = $1',
        [t.id],
      );
      clock.set(new Date('2027-01-15T16:00:00.000Z'));
      const { value, events } = await mustWithCommand<{ createdSprintId: string }>(
        'sprint.complete',
        { sprintId: sprint.sprintId, expectedVersion: version, ...input },
        t,
      );
      const created = await sprintRow(value.createdSprintId);
      // The Monday after the completed sprint's end, a full sprint length of 14 days.
      expect(created).toMatchObject({
        number: 2,
        state: 'planned',
        start_date: '2027-01-18',
        end_date: '2027-01-29',
        start_no: 0,
        version: 1,
      });
      expect(
        await scalar<number>(
          'select next_sprint_number as v from board_state where board_id = $1',
          [t.id],
        ),
      ).toBe(counter + 1);
      for (const id of [items.todo, items.progress, items.review]) {
        expect((await itemRow(id)).sprint_id).toBe(value.createdSprintId);
      }
      expect(events.map((e) => e.type)).toEqual([
        'sprint.created',
        'item.sprintSet',
        'item.sprintSet',
        'item.sprintSet',
        'sprint.completed',
      ]);
      expect(new Set(events.map((e) => e.command_id)).size).toBe(1);
      expect(events[0]).toMatchObject({
        sprint_id: value.createdSprintId,
        entity_id: value.createdSprintId,
        entity_version: 1,
        undoable: false,
      });
      expect(events[0]?.payload).toMatchObject({
        after: { number: 2, name: 'Sprint 2', state: 'planned', startDate: '2027-01-18' },
        extra: { createdBy: 'sprint.complete' },
      });
      expect(events[4]?.payload.extra).toMatchObject({ createdSprintId: value.createdSprintId });
      await expectInvariants(t);
    }
  });

  it('starts the created sprint no earlier than today in the board time zone', async () => {
    // 2027-01-25 20:00 UTC is Tuesday 2027-01-26 in Auckland: the next Monday is 2027-02-01.
    const t = await team('Pacific/Auckland');
    const { sprint, version } = await activeSprint(t);
    clock.set(new Date('2027-01-25T20:00:00.000Z'));
    const v = await must<{ createdSprintId: string }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: version },
      t,
    );
    expect(await sprintRow(v.createdSprintId)).toMatchObject({
      start_date: '2027-02-01',
      end_date: '2027-02-12',
    });
  });

  it('carries everything to the backlog with defaultCarryOver backlog, creating nothing', async () => {
    const t = await team();
    const { sprint, items, version } = await activeSprint(t);
    const counter = await scalar<number>(
      'select next_sprint_number as v from board_state where board_id = $1',
      [t.id],
    );
    const { value, events } = await mustWithCommand<{ createdSprintId: string | null }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: version, defaultCarryOver: 'backlog' },
      t,
    );
    expect(value.createdSprintId).toBeNull();
    for (const id of [items.todo, items.progress, items.review]) {
      expect((await itemRow(id)).sprint_id).toBeNull();
    }
    expect(events.filter((e) => e.type === 'item.sprintSet').map((e) => e.payload.after)).toEqual([
      { sprintId: null },
      { sprintId: null },
      { sprintId: null },
    ]);
    expect(
      await scalar<number>('select next_sprint_number as v from board_state where board_id = $1', [
        t.id,
      ]),
    ).toBe(counter);
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(1);
  });

  it('honors per-item choices: a named planned sprint, the backlog and the default', async () => {
    const t = await team();
    const next = await createSprint(t, S2);
    const named = await createSprint(t, S3);
    const { sprint, items, version } = await activeSprint(t);
    const { value, events } = await mustWithCommand<{
      carried: { itemId: string; sprintId: string | null }[];
      createdSprintId: string | null;
    }>(
      'sprint.complete',
      {
        sprintId: sprint.sprintId,
        expectedVersion: version,
        carryOver: [
          { itemId: items.todo, to: named.sprintId },
          { itemId: items.progress, to: 'backlog' },
          // A Done item named here stays; the entry is accepted and has no effect.
          { itemId: items.done1, to: 'backlog' },
        ],
      },
      t,
    );
    expect(await itemRow(items.todo)).toMatchObject({ sprint_id: named.sprintId });
    expect((await itemRow(items.progress)).sprint_id).toBeNull();
    expect((await itemRow(items.review)).sprint_id).toBe(next.sprintId); // the default
    expect((await itemRow(items.done1)).sprint_id).toBe(sprint.sprintId);
    expect(value.createdSprintId).toBeNull();
    expect(value.carried).toHaveLength(3);
    expect(events.filter((e) => e.type === 'item.sprintSet')).toHaveLength(3);
    expect(new Set(events.map((e) => e.command_id)).size).toBe(1);
    await expectInvariants(t);
  });

  it('lets an explicit next_sprint entry create the sprint while the others go to the backlog', async () => {
    const t = await team();
    const { sprint, items, version } = await activeSprint(t);
    const v = await must<{ createdSprintId: string | null }>(
      'sprint.complete',
      {
        sprintId: sprint.sprintId,
        expectedVersion: version,
        defaultCarryOver: 'backlog',
        carryOver: [{ itemId: items.review, to: 'next_sprint' }],
      },
      t,
    );
    expect(v.createdSprintId).not.toBeNull();
    expect((await itemRow(items.review)).sprint_id).toBe(v.createdSprintId);
    expect((await itemRow(items.todo)).sprint_id).toBeNull();
  });

  it('creates no sprint and writes one event when every item is Done or the sprint is empty', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const done = await mkItem(t, { points: 3, column: 'Done', sprintId: sprint.sprintId });
    await must(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    const { value, events } = await mustWithCommand<{ createdSprintId: string | null }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: 2 },
      t,
    );
    expect(value.createdSprintId).toBeNull();
    expect(events.map((e) => e.type)).toEqual(['sprint.completed']);
    expect((await itemRow(done)).sprint_id).toBe(sprint.sprintId);
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(1);

    const empty = await createSprint(t, S2);
    await must(
      'sprint.start',
      { sprintId: empty.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    await must('sprint.complete', { sprintId: empty.sprintId, expectedVersion: 2 }, t);
    expect(await sprintRow(empty.sprintId)).toMatchObject({
      state: 'completed',
      completed_points: '0.0',
      completed_item_count: 0,
    });
  });

  it('leaves archived items in the sprint and out of the totals', async () => {
    const t = await team();
    await createSprint(t, S2);
    const { sprint, items, version } = await activeSprint(t);
    await must('item.archive', { itemId: items.todo, expectedVersion: 1 }, t);
    await must('item.archive', { itemId: items.done2, expectedVersion: 2 }, t);
    const v = await must<{
      completedPoints: number;
      completedItemCount: number;
      carried: unknown[];
    }>('sprint.complete', { sprintId: sprint.sprintId, expectedVersion: version }, t);
    expect(v).toMatchObject({ completedPoints: 3, completedItemCount: 1 });
    expect(v.carried).toHaveLength(2);
    expect((await itemRow(items.todo)).sprint_id).toBe(sprint.sprintId);
    expect((await itemRow(items.done2)).sprint_id).toBe(sprint.sprintId);
  });

  it('refuses bad carry-over entries and changes nothing', async () => {
    const t = await team();
    const other = await team();
    const planned = await createSprint(t, S2);
    const archivedPlanned = await createSprint(t, S3);
    await db.owner.query('update sprints set archived_at = $2 where id = $1', [
      archivedPlanned.sprintId,
      START,
    ]);
    const foreignSprint = await createSprint(other, S2);
    const { sprint, items, version } = await activeSprint(t);
    const foreignItem = await mkItem(other, { points: 1 });
    const stray = await mkItem(t, { points: 1 }); // on this board, not in the sprint
    await must('item.archive', { itemId: items.review, expectedVersion: 1 }, t);
    const doneSprint = await createSprint(t, { startDate: '2027-03-01', endDate: '2027-03-12' });
    await db.owner.query(
      `update sprints set state = 'completed', started_at = now(), completed_at = now(),
              start_no = 1 where id = $1`,
      [doneSprint.sprintId],
    );
    const events = await eventCount(t.id);
    const itemVersions = await Promise.all(Object.values(items).map((id) => itemRow(id)));

    const base = { sprintId: sprint.sprintId, expectedVersion: version };
    const bad: [string, unknown, string, string[]][] = [
      [
        'an unknown item',
        [{ itemId: randomUUID(), to: 'backlog' }],
        'validation_failed',
        ['carryOver.0.itemId'],
      ],
      [
        'an item of another board',
        [{ itemId: foreignItem, to: 'backlog' }],
        'validation_failed',
        ['carryOver.0.itemId'],
      ],
      [
        'an item outside the sprint',
        [{ itemId: stray, to: 'backlog' }],
        'validation_failed',
        ['carryOver.0.itemId'],
      ],
      [
        'an archived item',
        [{ itemId: items.review, to: 'backlog' }],
        'validation_failed',
        ['carryOver.0.itemId'],
      ],
      [
        'a duplicate item',
        [
          { itemId: items.todo, to: 'backlog' },
          { itemId: items.todo, to: planned.sprintId },
        ],
        'validation_failed',
        ['carryOver.1.itemId'],
      ],
      ['an unknown sprint', [{ itemId: items.todo, to: randomUUID() }], 'not_found', []],
      [
        'a sprint of another board',
        [{ itemId: items.todo, to: foreignSprint.sprintId }],
        'not_found',
        [],
      ],
      [
        'an archived sprint',
        [{ itemId: items.todo, to: archivedPlanned.sprintId }],
        'not_found',
        [],
      ],
      ['the sprint itself', [{ itemId: items.todo, to: sprint.sprintId }], 'invalid_state', []],
    ];
    for (const [label, carryOver, code, fields] of bad) {
      const res = await codeOf('sprint.complete', { ...base, carryOver }, user(U.member), t);
      expect({ label, ...res }).toEqual({ label, code, fields });
    }
    // A completed sprint cannot take items either.
    expect(
      (
        await codeOf(
          'sprint.complete',
          { ...base, carryOver: [{ itemId: items.todo, to: doneSprint.sprintId }] },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');

    expect(await eventCount(t.id)).toBe(events);
    expect((await sprintRow(sprint.sprintId)).state).toBe('active');
    expect((await sprintRow(sprint.sprintId)).version).toBe(version);
    const after = await Promise.all(Object.values(items).map((id) => itemRow(id)));
    expect(after.map((i) => [i.sprint_id, i.version])).toEqual(
      itemVersions.map((i) => [i.sprint_id, i.version]),
    );
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(4); // active, planned, archived planned and the completed fixture: nothing was created
  });

  it('rolls everything back when a later write fails (one transaction)', async () => {
    const t = await team();
    const { sprint, items, version } = await activeSprint(t);
    const counter = await scalar<number>(
      'select next_sprint_number as v from board_state where board_id = $1',
      [t.id],
    );
    const events = await eventCount(t.id);
    await db.owner.query(`
      create or replace function sl_fail() returns trigger language plpgsql as $$
      begin
        if new.type = 'sprint.completed' then raise exception 'forced failure'; end if;
        return new;
      end $$`);
    await db.owner.query(
      'create trigger sl_fail_trg before insert on events for each row execute function sl_fail()',
    );
    try {
      const res = await exec(
        'sprint.complete',
        { sprintId: sprint.sprintId, expectedVersion: version },
        user(U.member),
        t.key,
      );
      expect(failure(res).code).toBe('internal');
    } finally {
      await db.owner.query('drop trigger sl_fail_trg on events');
      await db.owner.query('drop function sl_fail()');
    }
    expect(await eventCount(t.id)).toBe(events);
    expect(await sprintRow(sprint.sprintId)).toMatchObject({ state: 'active', version });
    expect((await itemRow(items.todo)).sprint_id).toBe(sprint.sprintId);
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(1);
    expect(
      await scalar<number>('select next_sprint_number as v from board_state where board_id = $1', [
        t.id,
      ]),
    ).toBe(counter);
  });

  it('is only for an active sprint: a planned or completed sprint is invalid_state', async () => {
    const t = await team();
    const planned = await createSprint(t, S1);
    expect(
      (
        await codeOf(
          'sprint.complete',
          { sprintId: planned.sprintId, expectedVersion: 1 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect((await sprintRow(planned.sprintId)).state).toBe('planned');

    await mkItem(t, { sprintId: planned.sprintId, column: 'Done' });
    await must(
      'sprint.start',
      { sprintId: planned.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    const done = await must<{ version: number }>(
      'sprint.complete',
      { sprintId: planned.sprintId, expectedVersion: 2 },
      t,
    );
    const events = await eventCount(t.id);
    expect(
      (
        await codeOf(
          'sprint.complete',
          { sprintId: planned.sprintId, expectedVersion: done.version },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect(await eventCount(t.id)).toBe(events);
    await expectInvariants(t);
  });

  it('answers version_conflict with the current sprint for a stale version', async () => {
    const t = await team();
    const { sprint, items, version } = await activeSprint(t);
    await must(
      'sprint.update',
      { sprintId: sprint.sprintId, expectedVersion: version, goal: 'Changed' },
      t,
    );
    const events = await eventCount(t.id);
    const e = failure(
      await exec(
        'sprint.complete',
        { sprintId: sprint.sprintId, expectedVersion: version },
        user(U.member),
        t.key,
      ),
    );
    expect(e.code).toBe('version_conflict');
    expect(e.current).toMatchObject({ id: sprint.sprintId, goal: 'Changed', version: version + 1 });
    expect(await eventCount(t.id)).toBe(events);
    expect((await itemRow(items.todo)).sprint_id).toBe(sprint.sprintId);
  });

  it('checks the role and the ids: viewer forbidden, stranger not_found, system forbidden', async () => {
    const t = await team();
    const other = await team();
    const { sprint, version } = await activeSprint(t);
    const foreign = await activeSprint(other);
    const input = { sprintId: sprint.sprintId, expectedVersion: version };
    expect((await codeOf('sprint.complete', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('sprint.complete', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await codeOf('sprint.complete', input, system, t)).code).toBe('forbidden');
    for (const sprintId of [foreign.sprint.sprintId, randomUUID()]) {
      expect(
        (await codeOf('sprint.complete', { sprintId, expectedVersion: 2 }, user(U.member), t)).code,
      ).toBe('not_found');
    }
    expect((await sprintRow(foreign.sprint.sprintId)).state).toBe('active');
    expect((await sprintRow(sprint.sprintId)).state).toBe('active');
  });

  it('lets an Owner, an admin and Anson complete a sprint; Anson is recorded on every event', async () => {
    for (const actor of [user(U.owner), admin, anson]) {
      const t = await team();
      const { sprint, version } = await activeSprint(t);
      const { events } = await mustWithCommand(
        'sprint.complete',
        { sprintId: sprint.sprintId, expectedVersion: version },
        t,
        actor,
      );
      expect(events.length).toBeGreaterThan(1);
      expect(new Set(events.map((e) => e.actor_type))).toEqual(new Set([actor.type]));
      if (actor.type === 'anson') {
        expect(new Set(events.map((e) => e.run_id))).toEqual(new Set([runIdOn(t.key, RUN_ID)]));
      }
    }
  });
});

describe('items already Done at the start', () => {
  it('are not committed and not completed (outside the accounting) but stay in the sprint', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const early = await mkItem(t, { points: 5, column: 'Done', sprintId: sprint.sprintId });
    const open = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    clock.advance(3_600_000); // the early item was done before the start
    const v = await must<{ version: number; committedPoints: number; committedItemCount: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    // remaining(d_0) is the open item only, so committed_points equals it (design 10.2).
    expect(v).toMatchObject({ committedPoints: 3, committedItemCount: 1 });
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      committed_points: '3.0',
      committed_item_count: 1,
    });
    expect((await commitments(sprint.sprintId)).map((r) => r.item_id)).toEqual([open]);
    expect((await itemRow(early)).sprint_id).toBe(sprint.sprintId);

    // Pre-done rule (design 10.1): the early item was done before the start, so it counts in no
    // completed total either; only the item finished during the sprint does.
    await must('item.move', { itemId: open, expectedVersion: 1, columnId: t.columns.Done }, t);
    const done = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: v.version },
      t,
    );
    expect(done).toMatchObject({ completedPoints: 3, completedItemCount: 1 });
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      completed_points: '3.0',
      completed_item_count: 1,
    });
    const [completed] = await boardEvents(t.id, 'sprint.completed');
    expect(completed?.payload.after).toMatchObject({ completedPoints: 3, completedItemCount: 1 });
    expect(completed?.payload.before).toEqual({
      state: 'active',
      completedAt: null,
      completedPoints: null,
      completedItemCount: null,
    });
    expect(completed?.payload.extra).toMatchObject({ doneItemCount: 1 });
    expect((await itemRow(early)).sprint_id).toBe(sprint.sprintId);
  });

  it('at the same instant as the start: a pre-done item is neither committed nor completed', async () => {
    // No clock advance anywhere: done_at equals started_at for the pre-done item, and the item
    // moved to Done right after the start has the same timestamp. The commitment set tells them
    // apart: the committed one finished after the start, the pre-done one did not.
    const t = await team();
    const sprint = await createSprint(t, S1);
    const pre = await mkItem(t, { points: 5, column: 'Done', sprintId: sprint.sprintId });
    const open = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    const started = await must<{ version: number; committedPoints: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    expect(started.committedPoints).toBe(3);
    await must('item.move', { itemId: open, expectedVersion: 1, columnId: t.columns.Done }, t);
    expect((await itemRow(open)).done_at).toEqual((await itemRow(pre)).done_at);
    const done = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: started.version },
      t,
    );
    expect(done).toMatchObject({ completedPoints: 3, completedItemCount: 1 });
  });

  it('added to the active sprint already Done: not completed (finished outside the sprint)', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const early = await mkItem(t, { points: 5, column: 'Done' }); // backlog, done at START
    const open = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    clock.advance(3_600_000);
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    clock.advance(3_600_000);
    await must(
      'item.setSprint',
      { itemId: early, expectedVersion: 1, sprintId: sprint.sprintId },
      t,
    );
    await must('item.move', { itemId: open, expectedVersion: 1, columnId: t.columns.Done }, t);
    const done = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: started.version },
      t,
    );
    expect(done).toMatchObject({ completedPoints: 3, completedItemCount: 1 });
    expect((await itemRow(early)).sprint_id).toBe(sprint.sprintId);
  });

  it('count when reopened and finished again during the sprint', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const early = await mkItem(t, { points: 5, column: 'Done', sprintId: sprint.sprintId });
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    clock.advance(3_600_000);
    await must('item.move', { itemId: early, expectedVersion: 1, columnId: t.columns['To Do'] }, t);
    clock.advance(3_600_000);
    await must('item.move', { itemId: early, expectedVersion: 2, columnId: t.columns.Done }, t);
    const done = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: started.version },
      t,
    );
    expect(done).toMatchObject({ completedPoints: 5, completedItemCount: 1 });
  });

  it('count when reopened and left open: carried over, in no completed total', async () => {
    const t = await team();
    const next = await createSprint(t, S2);
    const sprint = await createSprint(t, S1);
    const early = await mkItem(t, { points: 5, column: 'Done', sprintId: sprint.sprintId });
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1, allowEmpty: true },
      t,
    );
    await must('item.move', { itemId: early, expectedVersion: 1, columnId: t.columns['To Do'] }, t);
    const done = await must<{ completedPoints: number; completedItemCount: number }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: started.version },
      t,
    );
    expect(done).toMatchObject({ completedPoints: 0, completedItemCount: 0 });
    expect((await itemRow(early)).sprint_id).toBe(next.sprintId);
  });

  it('make a sprint empty when they are all it holds', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { points: 5, column: 'Done', sprintId: sprint.sprintId });
    const input = { sprintId: sprint.sprintId, expectedVersion: 1 };
    const e = failure(await exec('sprint.start', input, user(U.member), t.key));
    expect(e.code).toBe('validation_failed');
    expect(e.fields?.map((f) => f.path)).toEqual(['allowEmpty']);
    const v = await must<{ committedPoints: number; committedItemCount: number }>(
      'sprint.start',
      { ...input, allowEmpty: true },
      t,
    );
    expect(v).toMatchObject({ committedPoints: 0, committedItemCount: 0 });
    expect(await commitments(sprint.sprintId)).toEqual([]);
  });
});

describe('Parking Lot items', () => {
  /** A board with a Parking Lot column added. */
  async function parkingTeam(): Promise<Team> {
    const t = await team();
    await must(
      'column.create',
      { name: 'Parking Lot', statusGroup: 'parking_lot', position: 4 },
      t,
      user(U.owner),
    );
    const id = await scalar<string>(
      "select id as v from columns where board_id = $1 and name = 'Parking Lot'",
      [t.id],
    );
    return { ...t, columns: { ...t.columns, 'Parking Lot': id } };
  }

  it('are not committed at start (totals and rows) but stay in the sprint', async () => {
    const t = await parkingTeam();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 3, sprintId: sprint.sprintId });
    const parked = await mkItem(t, { points: 8, column: 'Parking Lot', sprintId: sprint.sprintId });
    const v = await must<{ committedPoints: number; committedItemCount: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    expect(v).toMatchObject({ committedPoints: 3, committedItemCount: 1 });
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      committed_points: '3.0',
      committed_item_count: 1,
    });
    expect((await commitments(sprint.sprintId)).map((r) => r.item_id)).toEqual([a]);
    expect((await itemRow(parked)).sprint_id).toBe(sprint.sprintId);
  });

  it('make a sprint empty when they are all it holds', async () => {
    const t = await parkingTeam();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { points: 8, column: 'Parking Lot', sprintId: sprint.sprintId });
    const input = { sprintId: sprint.sprintId, expectedVersion: 1 };
    const e = failure(await exec('sprint.start', input, user(U.member), t.key));
    expect(e.code).toBe('validation_failed');
    expect(e.fields?.map((f) => f.path)).toEqual(['allowEmpty']);
    const v = await must<{ committedItemCount: number }>(
      'sprint.start',
      { ...input, allowEmpty: true },
      t,
    );
    expect(v.committedItemCount).toBe(0);
    expect(await commitments(sprint.sprintId)).toEqual([]);
  });

  it('carry over at completion like other unfinished items and count in no completed total', async () => {
    const t = await parkingTeam();
    const next = await createSprint(t, S2);
    const sprint = await createSprint(t, S1);
    const done = await mkItem(t, { points: 2, sprintId: sprint.sprintId });
    const parked = await mkItem(t, { points: 8, column: 'Parking Lot', sprintId: sprint.sprintId });
    const started = await must<{ version: number }>(
      'sprint.start',
      { sprintId: sprint.sprintId, expectedVersion: 1 },
      t,
    );
    clock.advance(3_600_000);
    await must('item.move', { itemId: done, expectedVersion: 1, columnId: t.columns.Done }, t);
    const { value, events } = await mustWithCommand<{
      completedPoints: number;
      completedItemCount: number;
    }>('sprint.complete', { sprintId: sprint.sprintId, expectedVersion: started.version }, t);
    expect(value).toMatchObject({ completedPoints: 2, completedItemCount: 1 });
    expect((await itemRow(parked)).sprint_id).toBe(next.sprintId);
    expect((await itemRow(done)).sprint_id).toBe(sprint.sprintId);
    const moved = events.filter((e) => e.type === 'item.sprintSet');
    expect(moved.map((e) => e.item_id)).toEqual([parked]);
    expect(moved[0]?.payload.snap).toMatchObject({ group: 'parking_lot', sprintId: next.sprintId });
    expect(events.at(-1)?.payload.extra).toMatchObject({ carriedItemCount: 1, carriedPoints: 8 });
    expect(events.at(-1)?.payload.before).toMatchObject({ completedAt: null });
  });
});

describe('a completed sprint is frozen', () => {
  it('accepts only its notes, takes no items, and cannot be restarted or completed again', async () => {
    const t = await team();
    const { sprint, items, version } = await activeSprint(t);
    const loose = await mkItem(t, { points: 2 });
    const done = await must<{ version: number; carried: { itemId: string }[] }>(
      'sprint.complete',
      { sprintId: sprint.sprintId, expectedVersion: version, defaultCarryOver: 'backlog' },
      t,
    );
    let v = done.version;
    const refused = async (name: string, input: Record<string, unknown>) =>
      (
        await codeOf(
          name,
          { sprintId: sprint.sprintId, expectedVersion: v, ...input },
          user(U.member),
          t,
        )
      ).code;

    expect(await refused('sprint.update', { name: 'Renamed' })).toBe('invalid_state');
    expect(await refused('sprint.update', { goal: 'New goal' })).toBe('invalid_state');
    expect(await refused('sprint.update', { endDate: '2027-01-14' })).toBe('invalid_state');
    expect(await refused('sprint.start', { allowEmpty: true })).toBe('invalid_state');
    expect(await refused('sprint.complete', {})).toBe('invalid_state');
    expect(
      (
        await codeOf(
          'sprint.setCapacity',
          { sprintId: sprint.sprintId, userId: U.member, daysOff: 0, focusFactor: 0.8 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    // Items cannot enter the sprint, and its Done items cannot leave.
    expect(
      (
        await codeOf(
          'item.setSprint',
          { itemId: loose, expectedVersion: 1, sprintId: sprint.sprintId },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect(
      (
        await codeOf(
          'item.setSprint',
          { itemId: items.done1, expectedVersion: 2, sprintId: null },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      state: 'completed',
      version: v,
    });

    // Notes stay editable.
    const edited = await must<{ version: number }>(
      'sprint.update',
      { sprintId: sprint.sprintId, expectedVersion: v, notes: 'Retro: went well' },
      t,
    );
    v = edited.version;
    expect(await sprintRow(sprint.sprintId)).toMatchObject({
      state: 'completed',
      notes: 'Retro: went well',
      completed_points: '5.0',
      version: v,
    });
    await expectInvariants(t);
  });
});

describe('sprint state machine', () => {
  it('only moves planned -> active -> completed, with the invariants after every step', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    await mkItem(t, { sprintId: sprint.sprintId, column: 'Done' });
    const step = async (name: string, expectedVersion: number, extra: object = {}) =>
      exec(name, { sprintId: sprint.sprintId, expectedVersion, ...extra }, user(U.member), t.key);

    // planned: cannot complete.
    expect(failure(await step('sprint.complete', 1)).code).toBe('invalid_state');
    await expectInvariants(t);
    // planned -> active.
    expect((await step('sprint.start', 1, { allowEmpty: true })).ok).toBe(true);
    expect(await sprintRow(sprint.sprintId)).toMatchObject({ state: 'active', start_no: 1 });
    await expectInvariants(t);
    // active: cannot start again.
    expect(failure(await step('sprint.start', 2)).code).toBe('invalid_state');
    await expectInvariants(t);
    // active -> completed.
    expect((await step('sprint.complete', 2)).ok).toBe(true);
    expect(await sprintRow(sprint.sprintId)).toMatchObject({ state: 'completed', start_no: 1 });
    await expectInvariants(t);
    // completed: neither command moves it again.
    expect(failure(await step('sprint.start', 3, { allowEmpty: true })).code).toBe('invalid_state');
    expect(failure(await step('sprint.complete', 3)).code).toBe('invalid_state');
    expect(failure(await step('sprint.update', 3, { name: 'x' })).code).toBe('invalid_state');
    expect(await sprintRow(sprint.sprintId)).toMatchObject({ state: 'completed', version: 3 });
    await expectInvariants(t);
  });

  it('every commitment row is written under the start_no the sprint has at that start', async () => {
    const t = await team();
    const sprint = await createSprint(t, S1);
    const a = await mkItem(t, { points: 1, sprintId: sprint.sprintId });
    await must('sprint.start', { sprintId: sprint.sprintId, expectedVersion: 1 }, t);
    const row = await sprintRow(sprint.sprintId);
    const set = await commitments(sprint.sprintId);
    expect(set).toEqual([{ item_id: a, start_no: row.start_no, points: '1.0' }]);
    expect(row.start_no).toBe(1);
    // A planned sprint never has rows, and the runtime role cannot rewrite or delete them.
    const planned = await createSprint(t, S2);
    expect(await commitments(planned.sprintId)).toEqual([]);
    await expect(
      db.app.query('update sprint_commitments set start_no = 9 where sprint_id = $1', [
        sprint.sprintId,
      ]),
    ).rejects.toThrow();
  });
});
