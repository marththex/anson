import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { executeCommand } from '../../src/server/commands/pipeline';
import { boardCreate, boardUpdate, checkTimezoneInDb } from '../../src/server/commands/board';
import { commandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext, RunContext } from '../../src/server/commands/types';
import { withTx } from '../../src/server/db/tx';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import {
  DEFAULT_BOARD_COLUMNS,
  DEFAULT_BOARD_SETTINGS,
  boardCreateInput,
} from '../../src/shared/commands/boards';
import type { BoardCreateInput } from '../../src/shared/commands/boards';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const U = {
  admin: '11000000-0000-4000-8000-000000000001',
  owner: '11000000-0000-4000-8000-000000000002',
  member: '11000000-0000-4000-8000-000000000003',
  viewer: '11000000-0000-4000-8000-000000000004',
  stranger: '11000000-0000-4000-8000-000000000005',
  otherOwner: '11000000-0000-4000-8000-000000000006',
  inactive: '11000000-0000-4000-8000-000000000007',
};
const RUN_ID = '51000000-0000-4000-8000-000000000001';
const START = new Date('2026-05-06T07:08:09.000Z');

let db: TestDb;
let clock: FakeClock;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const admin = (): Actor => user(U.admin, 'admin');
const anson: Actor = {
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Tidying the board',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

function ctxFor(actor: Actor, boardKey: string): CommandContext {
  return { actor, boardKey, clock, requestId: 'req-board-1', pool: db.app };
}

/** Runs a command of the production registry as the runtime role. */
function exec(name: string, input: unknown, actor: Actor, boardKey = '') {
  return executeCommand(name, input, ctxFor(actor, boardKey), commandRegistry);
}

async function rows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await db.owner.query<T>(sql, values)).rows;
}

async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  const found = await rows<{ v: T }>(sql, values);
  return (found[0] as { v: T }).v;
}

const boardIdOf = (key: string): Promise<string> =>
  scalar<string>('select id as v from boards where key = $1', [key]);
const versionOf = (key: string): Promise<number> =>
  scalar<number>('select version as v from boards where key = $1', [key]);
const columnVersion = (id: string): Promise<number> =>
  scalar<number>('select version as v from columns where id = $1', [id]);
const eventCount = (): Promise<number> => scalar<number>('select count(*)::int as v from events');
const auditCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from audit_log');

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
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

const eventsOf = (boardId: string, type?: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select id::text as id, type, entity_type, entity_id, item_id, entity_version, actor_type,
            actor_id, undoable, command_id, occurred_at, payload
       from events where board_id = $1 and ($2::text is null or type = $2) order by id`,
    [boardId, type ?? null],
  );

const auditsOf = (boardId: string, action: string) =>
  rows<{
    actor_id: string | null;
    target_type: string;
    target_id: string | null;
    details: unknown;
  }>(
    `select actor_id, target_type, target_id, details from audit_log
      where board_id = $1 and action = $2 order by id`,
    [boardId, action],
  );

interface ColumnInfo {
  id: string;
  name: string;
  status_group: string;
  rank: string;
  wip_limit: number | null;
  archived: boolean;
  version: number;
}

const columnsOf = (boardId: string): Promise<ColumnInfo[]> =>
  rows<ColumnInfo>(
    `select id, name, status_group, rank, wip_limit, archived_at is not null as archived, version
       from columns where board_id = $1 order by rank collate "C", id`,
    [boardId],
  );

const activeNames = async (boardId: string): Promise<string[]> =>
  (await columnsOf(boardId)).filter((c) => !c.archived).map((c) => c.name);

function boardInput(key: string, extra: Partial<BoardCreateInput> = {}): BoardCreateInput {
  return {
    name: `Board ${key}`,
    key,
    timezone: 'Europe/Berlin',
    ...DEFAULT_BOARD_SETTINGS,
    columns: [...DEFAULT_BOARD_COLUMNS],
    ...extra,
  };
}

/** Creates a board through `board.create` as `actor` and returns its id. A key that already exists
 * (a parameterised test reusing its fixture) returns the existing board. */
async function makeBoard(
  key: string,
  actor: Actor = user(U.owner),
  extra: Partial<BoardCreateInput> = {},
): Promise<string> {
  const existing = await rows<{ id: string }>('select id from boards where key = $1', [key]);
  if (existing[0] !== undefined) return existing[0].id;
  const res = await exec('board.create', boardInput(key, extra), actor);
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  return boardIdOf(key);
}

async function addMember(boardId: string, userId: string, role: string): Promise<void> {
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)
     on conflict (board_id, user_id) do update set role = excluded.role, removed_at = null`,
    [boardId, userId, role, U.owner],
  );
}

/** A board with the standard team: Owner (creator), member, viewer. */
async function teamBoard(key: string): Promise<string> {
  const id = await makeBoard(key);
  await addMember(id, U.member, 'member');
  await addMember(id, U.viewer, 'viewer');
  return id;
}

async function addItem(
  boardId: string,
  columnId: string,
  number: number,
  extra: { archived?: boolean; points?: number; doneAt?: Date | null } = {},
): Promise<string> {
  const key = (await scalar<string>('select key as v from boards where id = $1', [boardId])) ?? '';
  const res = await db.owner.query<{ id: string }>(
    `insert into items (board_id, number, key, type, title, column_id, rank, created_by, points,
                        done_at, archived_at)
     values ($1, $2, $3, 'story', $4, $5, $6, $7, $8, $9, $10) returning id`,
    [
      boardId,
      number,
      `${key}-${number}`,
      `Item ${number}`,
      columnId,
      `V${number}`,
      U.owner,
      extra.points ?? null,
      extra.doneAt ?? null,
      extra.archived === true ? START : null,
    ],
  );
  return (res.rows[0] as { id: string }).id;
}

const itemRow = (id: string) =>
  rows<{ column_id: string; version: number; done_at: Date | null; rank: string }>(
    'select column_id, version, done_at, rank from items where id = $1',
    [id],
  ).then((r) => r[0] as { column_id: string; version: number; done_at: Date | null; rank: string });

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user', active = true) =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  await insertUser(U.admin, 'bc-admin', 'admin');
  await insertUser(U.owner, 'bc-owner', 'user');
  await insertUser(U.member, 'bc-member', 'user');
  await insertUser(U.viewer, 'bc-viewer', 'user');
  await insertUser(U.stranger, 'bc-stranger', 'user');
  await insertUser(U.otherOwner, 'bc-other-owner', 'user');
  await insertUser(U.inactive, 'bc-inactive', 'user', false);
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

describe('production registry', () => {
  it('registers the board and column commands with the flags of design 4.2 and 4.3', () => {
    const flags = (name: string) => {
      const def = commandRegistry.get(name);
      if (def === undefined) throw new Error(`${name} is not registered`);
      return {
        scope: def.scope,
        minRole: def.minRole,
        requiresAdmin: def.requiresAdmin,
        allowsArchivedBoard: def.allowsArchivedBoard,
        ansonAllowed: def.ansonAllowed,
        versioned: def.versioned,
      };
    };
    const owner = {
      scope: 'board',
      minRole: 'owner',
      requiresAdmin: false,
      allowsArchivedBoard: false,
      ansonAllowed: false,
    };
    expect(flags('board.create')).toMatchObject({ scope: 'new_board', ansonAllowed: false });
    expect(flags('board.update')).toEqual({ ...owner, versioned: true });
    expect(flags('board.archive')).toEqual({ ...owner, versioned: true });
    expect(flags('board.restore')).toEqual({
      ...owner,
      requiresAdmin: true,
      allowsArchivedBoard: true,
      versioned: true,
    });
    expect(flags('column.create')).toEqual({ ...owner, versioned: false });
    expect(flags('column.update')).toEqual({ ...owner, versioned: true });
    expect(flags('column.reorder')).toEqual({ ...owner, versioned: true });
    expect(flags('column.archive')).toEqual({ ...owner, versioned: true });
  });

  it('declares the composite column foreign key of column.archive', () => {
    expect(commandRegistry.get('column.archive')?.constraintErrors).toEqual({
      items_column_fkey: 'invalid_parent',
    });
  });
});

describe('board.create', () => {
  it('creates the board, state, memberships and default columns in one transaction', async () => {
    const eventsBefore = await eventCount();
    const res = await exec('board.create', boardInput('ALPHA'), user(U.owner));
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    const id = await boardIdOf('ALPHA');

    const [board] = await rows<{
      name: string;
      timezone: string;
      working_days: number[];
      sprint_length_days: number;
      sprint_start_dow: number;
      autonomy_mode: string;
      autonomy_custom: boolean;
      stale_days: number;
      created_by: string;
      created_at: Date;
      archived_at: Date | null;
      version: number;
    }>('select * from boards where id = $1', [id]);
    expect(board).toMatchObject({
      name: 'Board ALPHA',
      timezone: 'Europe/Berlin',
      working_days: [1, 2, 3, 4, 5],
      sprint_length_days: 14,
      sprint_start_dow: 1,
      autonomy_mode: 'autopilot',
      autonomy_custom: false,
      stale_days: 3,
      created_by: U.owner,
      archived_at: null,
      version: 1,
    });
    expect(board?.created_at).toEqual(START);

    expect(
      await rows(
        'select next_item_number, next_sprint_number, anson_paused, drafting_warmup from board_state where board_id = $1',
        [id],
      ),
    ).toEqual([
      { next_item_number: 1, next_sprint_number: 1, anson_paused: false, drafting_warmup: true },
    ]);

    const members = await rows<{ user_id: string; role: string; added_by: string }>(
      'select user_id, role, added_by from board_members where board_id = $1 order by role',
      [id],
    );
    expect(members).toEqual([
      { user_id: ANSON_USER_ID, role: 'member', added_by: U.owner },
      { user_id: U.owner, role: 'owner', added_by: U.owner },
    ]);

    const columns = await columnsOf(id);
    expect(columns.map((c) => [c.name, c.status_group, c.wip_limit, c.version])).toEqual([
      ['To Do', 'todo', null, 1],
      ['In Progress', 'in_progress', 5, 1],
      ['Review', 'review', 3, 1],
      ['Done', 'done', null, 1],
    ]);
    expect(new Set(columns.map((c) => c.rank)).size).toBe(4);

    // Event and audit row, written with the board.
    const events = await eventsOf(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'board.created',
      entity_type: 'board',
      entity_id: id,
      entity_version: 1,
      actor_type: 'user',
      actor_id: U.owner,
      undoable: false,
      occurred_at: START,
    });
    expect(events[0]?.payload.extra).toEqual({ columnIds: columns.map((c) => c.id) });
    expect(await eventCount()).toBe(eventsBefore + 1);
    const audits = await auditsOf(id, 'board.created');
    expect(audits).toEqual([
      {
        actor_id: U.owner,
        target_type: 'board',
        target_id: id,
        details: { boardId: id, columnCount: 4 },
      },
    ]);
  });

  it('accepts the shared defaults and stores custom columns, sorted days and a parking lot', async () => {
    expect(boardCreateInput.safeParse(boardInput('ZZZ')).success).toBe(true);
    const id = await makeBoard('CUSTOM', user(U.member), {
      workingDays: [5, 1, 3],
      sprintLengthDays: 7,
      sprintStartDow: 3,
      autonomyMode: 'supervised',
      columns: [
        { name: 'Backlog', statusGroup: 'todo' },
        { name: 'Parked', statusGroup: 'parking_lot', wipLimit: 999 },
        { name: 'Shipped', statusGroup: 'done' },
      ],
    });
    const [board] = await rows<{ working_days: number[]; autonomy_mode: string }>(
      'select working_days, autonomy_mode from boards where id = $1',
      [id],
    );
    expect(board).toEqual({ working_days: [1, 3, 5], autonomy_mode: 'supervised' });
    const columns = await columnsOf(id);
    expect(columns.map((c) => [c.name, c.status_group, c.wip_limit])).toEqual([
      ['Backlog', 'todo', null],
      ['Parked', 'parking_lot', 999],
      ['Shipped', 'done', null],
    ]);
    expect(
      await scalar<number>(
        'select count(*)::int as v from board_members where board_id = $1 and user_id = $2',
        [id, U.member],
      ),
    ).toBe(1);
  });

  it('lets any signed-in user create a board and then act as its Owner', async () => {
    const id = await makeBoard('OWNS', user(U.viewer));
    expect(
      await exec(
        'column.create',
        { name: 'Extra', statusGroup: 'todo', position: 0 },
        user(U.viewer),
        'OWNS',
      ),
    ).toMatchObject({ ok: true });
    expect((await columnsOf(id)).length).toBe(5);
  });

  it('returns 409 key_taken for a duplicate key and changes nothing', async () => {
    await makeBoard('TAKEN');
    const boards = await scalar<number>('select count(*)::int as v from boards');
    const events = await eventCount();
    const audits = await auditCount();
    const res = await exec('board.create', boardInput('TAKEN', { name: 'Second' }), user(U.member));
    expect(res).toMatchObject({ ok: false, error: { code: 'key_taken' } });
    expect(JSON.stringify(res)).not.toMatch(/boards_key_unique/);
    expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);
    expect(await eventCount()).toBe(events);
    expect(await auditCount()).toBe(audits);
    // The first board is untouched.
    expect(await scalar<string>('select name as v from boards where key = $1', ['TAKEN'])).toBe(
      'Board TAKEN',
    );
  });

  it('lets exactly one of two concurrent creates win a key', async () => {
    const [a, b] = await Promise.all([
      exec('board.create', boardInput('RACE', { name: 'A' }), user(U.owner)),
      exec('board.create', boardInput('RACE', { name: 'B' }), user(U.member)),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    const loser = a.ok ? b : a;
    expect(loser).toMatchObject({ ok: false, error: { code: 'key_taken' } });
    const id = await boardIdOf('RACE');
    expect(await columnsOf(id)).toHaveLength(4);
    expect(await eventsOf(id)).toHaveLength(1);
    expect(
      await scalar<number>('select count(*)::int as v from board_state where board_id = $1', [id]),
    ).toBe(1);
  });

  it.each([
    ['a lower-case key', { key: 'abc' }, 'key'],
    ['a key that is too long', { key: 'ABCDEFG' }, 'key'],
    ['a key starting with a digit', { key: '1ABC' }, 'key'],
    ['an unknown time zone', { timezone: 'Mars/Olympus' }, 'timezone'],
    ['a sprint length of 10', { sprintLengthDays: 10 }, 'sprintLengthDays'],
    ['no working days', { workingDays: [] }, 'workingDays'],
    ['a duplicate working day', { workingDays: [1, 1] }, 'workingDays'],
    ['an empty name', { name: '' }, 'name'],
    ['an unknown autonomy mode', { autonomyMode: 'wild' }, 'autonomyMode'],
    [
      'no Done column',
      {
        columns: [
          { name: 'A', statusGroup: 'todo' },
          { name: 'B', statusGroup: 'review' },
        ],
      },
      'columns',
    ],
    [
      'no To Do column',
      {
        columns: [
          { name: 'A', statusGroup: 'in_progress' },
          { name: 'B', statusGroup: 'done' },
        ],
      },
      'columns',
    ],
    ['an unknown key', { extra: 1 }, 'extra'],
  ])('rejects %s with validation_failed and creates nothing', async (_label, patch, path) => {
    const boards = await scalar<number>('select count(*)::int as v from boards');
    const res = await exec('board.create', { ...boardInput('BAD'), ...patch }, user(U.owner));
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    if (!res.ok) expect(res.error.fields?.map((f) => f.path)).toContain(path);
    expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);
  });

  it('refuses an inactive user, Anson and the system actor, and creates nothing', async () => {
    const boards = await scalar<number>('select count(*)::int as v from boards');
    expect(await exec('board.create', boardInput('NOPE1'), user(U.inactive))).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    });
    expect(await exec('board.create', boardInput('NOPE2'), user(randomUUID()))).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    });
    expect(await exec('board.create', boardInput('NOPE3'), anson)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await exec('board.create', boardInput('NOPE4'), system)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);
  });
});

describe('board.update', () => {
  it('changes the settings, bumps the version by exactly 1 and writes event and audit', async () => {
    const id = await teamBoard('UPD');
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'board.update',
      {
        expectedVersion: 1,
        name: 'Renamed',
        timezone: 'UTC',
        workingDays: [6, 1, 2],
        sprintLengthDays: 21,
        sprintStartDow: 2,
        staleDays: 7,
      },
      user(U.owner),
      'UPD',
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(await versionOf('UPD')).toBe(2);
    const [board] = await rows(
      `select name, timezone, working_days, sprint_length_days, sprint_start_dow, stale_days
         from boards where id = $1`,
      [id],
    );
    expect(board).toEqual({
      name: 'Renamed',
      timezone: 'UTC',
      working_days: [1, 2, 6],
      sprint_length_days: 21,
      sprint_start_dow: 2,
      stale_days: 7,
    });

    const updated = (await eventsOf(id, 'board.updated'))[0] as EventRow;
    expect((await eventsOf(id)).length).toBe(events + 1);
    expect(updated).toMatchObject({
      entity_type: 'board',
      entity_id: id,
      entity_version: 2,
      undoable: false,
      actor_id: U.owner,
    });
    expect(updated.payload.before).toEqual({
      name: 'Board UPD',
      timezone: 'Europe/Berlin',
      workingDays: [1, 2, 3, 4, 5],
      sprintLengthDays: 14,
      sprintStartDow: 1,
      staleDays: 3,
    });
    expect(updated.payload.after).toEqual({
      name: 'Renamed',
      timezone: 'UTC',
      workingDays: [1, 2, 6],
      sprintLengthDays: 21,
      sprintStartDow: 2,
      staleDays: 7,
    });
    expect(await auditsOf(id, 'board.updated')).toEqual([
      {
        actor_id: U.owner,
        target_type: 'board',
        target_id: id,
        details: { boardId: id, fieldCount: 6 },
      },
    ]);
  });

  it('records only the fields that changed', async () => {
    const id = await teamBoard('UPDB');
    await exec(
      'board.update',
      { expectedVersion: 1, name: 'Same', staleDays: 3 },
      user(U.owner),
      'UPDB',
    );
    const updated = (await eventsOf(id, 'board.updated'))[0] as EventRow;
    expect(updated.payload.before).toEqual({ name: 'Board UPDB' });
    expect(updated.payload.after).toEqual({ name: 'Same' });
    expect((await auditsOf(id, 'board.updated'))[0]?.details).toEqual({
      boardId: id,
      fieldCount: 1,
    });
  });

  it('applies to future sprints only: existing sprints keep their dates and version', async () => {
    const id = await teamBoard('FUT');
    await db.owner.query(
      `insert into sprints (board_id, number, name, state, start_date, end_date)
       values ($1, 1, 'S1', 'planned', '2026-06-01', '2026-06-14')`,
      [id],
    );
    const snapshot = () =>
      rows(
        `select number, state, to_char(start_date, 'YYYY-MM-DD') as start, to_char(end_date, 'YYYY-MM-DD') as "end", version
           from sprints where board_id = $1`,
        [id],
      );
    const before = await snapshot();
    const res = await exec(
      'board.update',
      { expectedVersion: 1, sprintLengthDays: 28, sprintStartDow: 4, workingDays: [1, 2] },
      user(U.owner),
      'FUT',
    );
    expect(res.ok).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(
      await scalar<number>('select sprint_length_days as v from boards where id = $1', [id]),
    ).toBe(28);
  });

  it('rejects a stale expectedVersion with version_conflict and the current values', async () => {
    const id = await teamBoard('STALE');
    expect(
      (await exec('board.update', { expectedVersion: 1, name: 'One' }, user(U.owner), 'STALE')).ok,
    ).toBe(true);
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'board.update',
      { expectedVersion: 1, name: 'Two' },
      user(U.owner),
      'STALE',
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { name: 'One', version: 2 } },
    });
    expect(await versionOf('STALE')).toBe(2);
    expect(await scalar<string>('select name as v from boards where id = $1', [id])).toBe('One');
    expect((await eventsOf(id)).length).toBe(events);
    // A version from the future conflicts too.
    expect(
      await exec('board.update', { expectedVersion: 9, name: 'Three' }, user(U.owner), 'STALE'),
    ).toMatchObject({ ok: false, error: { code: 'version_conflict' } });
  });

  it('treats a request that changes nothing as a no-op: no bump, no event, no audit row', async () => {
    const id = await teamBoard('NOOP');
    const events = (await eventsOf(id)).length;
    const audits = await auditCount();
    const res = await exec(
      'board.update',
      { expectedVersion: 1, name: 'Board NOOP', workingDays: [5, 4, 3, 2, 1] },
      user(U.owner),
      'NOOP',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1, changed: [] } } });
    expect(await versionOf('NOOP')).toBe(1);
    expect((await eventsOf(id)).length).toBe(events);
    expect(await auditCount()).toBe(audits);
  });

  it.each([
    ['an unknown time zone', { timezone: 'Nowhere/City' }],
    ['no change at all', {}],
    ['stale days 0', { staleDays: 0 }],
    ['a sprint length of 15', { sprintLengthDays: 15 }],
    ['an unknown key', { key: 'NEW' }],
  ])('rejects %s with validation_failed', async (_label, patch) => {
    await teamBoard('VAL');
    const res = await exec('board.update', { expectedVersion: 1, ...patch }, user(U.owner), 'VAL');
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(await versionOf('VAL')).toBe(1);
  });

  it('answers not_found to a stranger and a non-member Owner, forbidden to member, viewer and Anson', async () => {
    const id = await teamBoard('PERM');
    await makeBoard('OTHERP', user(U.otherOwner));
    const patch = { expectedVersion: 1, name: 'Nope' };
    for (const actor of [user(U.stranger), user(U.otherOwner), user(U.inactive)]) {
      expect(await exec('board.update', patch, actor, 'PERM')).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    }
    for (const actor of [user(U.member), user(U.viewer), anson, system]) {
      expect(await exec('board.update', patch, actor, 'PERM')).toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
    }
    expect(await versionOf('PERM')).toBe(1);
    expect(await eventsOf(id, 'board.updated')).toHaveLength(0);
  });

  it('lets an instance Admin act as Owner without being a member', async () => {
    await teamBoard('ADM');
    const res = await exec(
      'board.update',
      { expectedVersion: 1, name: 'By admin' },
      admin(),
      'ADM',
    );
    expect(res.ok).toBe(true);
    expect(await versionOf('ADM')).toBe(2);
    expect((await auditsOf(await boardIdOf('ADM'), 'board.updated'))[0]?.actor_id).toBe(U.admin);
  });
});

describe('board.archive and board.restore', () => {
  it('archives as Owner: version +1, archived_at, event and audit row with ids only', async () => {
    const id = await teamBoard('ARC');
    const res = await exec('board.archive', { expectedVersion: 1 }, user(U.owner), 'ARC');
    expect(res.ok).toBe(true);
    expect(await versionOf('ARC')).toBe(2);
    expect(await scalar<Date>('select archived_at as v from boards where id = $1', [id])).toEqual(
      START,
    );
    expect(await eventsOf(id, 'board.archived')).toMatchObject([
      {
        entity_type: 'board',
        entity_id: id,
        entity_version: 2,
        undoable: false,
        actor_id: U.owner,
      },
    ]);
    expect(await auditsOf(id, 'board.archived')).toEqual([
      { actor_id: U.owner, target_type: 'board', target_id: id, details: { boardId: id } },
    ]);
  });

  it('rejects every write on an archived board with invalid_state, for every caller', async () => {
    const id = await teamBoard('ARCW');
    const columns = await columnsOf(id);
    const first = columns[0] as ColumnInfo;
    expect((await exec('board.archive', { expectedVersion: 1 }, user(U.owner), 'ARCW')).ok).toBe(
      true,
    );
    const events = (await eventsOf(id)).length;
    const audits = await auditCount();
    const writes: [string, unknown][] = [
      ['board.update', { expectedVersion: 2, name: 'x' }],
      ['board.archive', { expectedVersion: 2 }],
      ['column.create', { name: 'x', statusGroup: 'todo', position: 0 }],
      ['column.update', { columnId: first.id, expectedVersion: 1, name: 'x' }],
      ['column.reorder', { columnId: first.id, expectedVersion: 1, position: 2 }],
      ['column.archive', { columnId: first.id, expectedVersion: 1 }],
    ];
    for (const [name, input] of writes) {
      for (const actor of [user(U.owner), user(U.member), admin(), anson]) {
        expect(await exec(name, input, actor, 'ARCW')).toMatchObject({
          ok: false,
          error: { code: 'invalid_state' },
        });
      }
    }
    expect(await versionOf('ARCW')).toBe(2);
    expect((await eventsOf(id)).length).toBe(events);
    expect(await auditCount()).toBe(audits);
    expect((await columnsOf(id)).map((c) => c.version)).toEqual(columns.map((c) => c.version));
  });

  it('rejects a stale expectedVersion on archive and restore with version_conflict', async () => {
    const id = await teamBoard('ARCV');
    expect(
      await exec('board.archive', { expectedVersion: 5 }, user(U.owner), 'ARCV'),
    ).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: 1 } },
    });
    expect(await versionOf('ARCV')).toBe(1);
    await exec('board.archive', { expectedVersion: 1 }, user(U.owner), 'ARCV');
    expect(await exec('board.restore', { expectedVersion: 1 }, admin(), 'ARCV')).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: 2 } },
    });
    expect(
      await scalar<boolean>('select archived_at is not null as v from boards where id = $1', [id]),
    ).toBe(true);
  });

  it('lets only an Admin restore: version +1, board writable again, event and audit row', async () => {
    const id = await teamBoard('RES');
    await exec('board.archive', { expectedVersion: 1 }, user(U.owner), 'RES');
    const denied = { ok: false, error: { code: 'forbidden' } };
    for (const actor of [user(U.owner), user(U.member), user(U.viewer), anson, system]) {
      expect(await exec('board.restore', { expectedVersion: 2 }, actor, 'RES')).toMatchObject(
        denied,
      );
    }
    for (const actor of [user(U.stranger), user(U.otherOwner)]) {
      expect(await exec('board.restore', { expectedVersion: 2 }, actor, 'RES')).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    }
    expect(await versionOf('RES')).toBe(2);

    clock.advance(60_000);
    const res = await exec('board.restore', { expectedVersion: 2 }, admin(), 'RES');
    expect(res.ok).toBe(true);
    expect(await versionOf('RES')).toBe(3);
    expect(
      await scalar<Date | null>('select archived_at as v from boards where id = $1', [id]),
    ).toBeNull();
    expect(await eventsOf(id, 'board.restored')).toMatchObject([
      { entity_id: id, entity_version: 3, undoable: false, actor_id: U.admin },
    ]);
    expect(await auditsOf(id, 'board.restored')).toEqual([
      { actor_id: U.admin, target_type: 'board', target_id: id, details: { boardId: id } },
    ]);
    expect(
      (await exec('board.update', { expectedVersion: 3, name: 'Back' }, user(U.owner), 'RES')).ok,
    ).toBe(true);
  });

  it('refuses to restore a board that is not archived and archive by member or viewer', async () => {
    await teamBoard('RESB');
    expect(await exec('board.restore', { expectedVersion: 1 }, admin(), 'RESB')).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    for (const actor of [user(U.member), user(U.viewer), anson]) {
      expect(await exec('board.archive', { expectedVersion: 1 }, actor, 'RESB')).toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
    }
    expect(
      await exec('board.archive', { expectedVersion: 1 }, user(U.stranger), 'RESB'),
    ).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await versionOf('RESB')).toBe(1);
  });

  it('lets an Admin archive any board as Owner', async () => {
    await teamBoard('ARCA');
    expect((await exec('board.archive', { expectedVersion: 1 }, admin(), 'ARCA')).ok).toBe(true);
    expect(await versionOf('ARCA')).toBe(2);
  });
});

describe('column.create', () => {
  it('inserts at a position among the active columns with version 1 and an event', async () => {
    const id = await teamBoard('CC');
    const base = await versionOf('CC');
    const first = await exec(
      'column.create',
      { name: 'Backlog', statusGroup: 'todo', wipLimit: 9, position: 0 },
      user(U.owner),
      'CC',
    );
    expect(first).toMatchObject({ ok: true, value: { value: { version: 1, position: 0 } } });
    await exec(
      'column.create',
      { name: 'QA', statusGroup: 'review', position: 3 },
      user(U.owner),
      'CC',
    );
    await exec(
      'column.create',
      { name: 'Last', statusGroup: 'done', position: 1000 },
      user(U.owner),
      'CC',
    );
    await exec(
      'column.create',
      { name: 'Lane', statusGroup: 'parking_lot', position: 1 },
      user(U.owner),
      'CC',
    );
    expect(await activeNames(id)).toEqual([
      'Backlog',
      'Lane',
      'To Do',
      'In Progress',
      'QA',
      'Review',
      'Done',
      'Last',
    ]);
    const created = (await columnsOf(id)).find((c) => c.name === 'Backlog') as ColumnInfo;
    expect(created).toMatchObject({
      status_group: 'todo',
      wip_limit: 9,
      version: 1,
      archived: false,
    });
    expect(await versionOf('CC')).toBe(base);

    const events = await eventsOf(id, 'board.columnCreated');
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      entity_type: 'column',
      entity_id: created.id,
      entity_version: 1,
      undoable: false,
      actor_id: U.owner,
    });
    expect(events[0]?.payload.after).toEqual({
      name: 'Backlog',
      statusGroup: 'todo',
      wipLimit: 9,
      position: 0,
    });
  });

  it('keeps the other columns unchanged when one is inserted', async () => {
    const id = await teamBoard('CCU');
    const before = await columnsOf(id);
    await exec(
      'column.create',
      { name: 'Mid', statusGroup: 'todo', position: 2 },
      user(U.owner),
      'CCU',
    );
    const after = await columnsOf(id);
    for (const column of before) expect(after).toContainEqual(column);
  });

  it('limits a board to 20 active columns', async () => {
    const id = await teamBoard('CC20');
    for (let i = 0; i < 16; i += 1) {
      const res = await exec(
        'column.create',
        { name: `C${i}`, statusGroup: 'in_progress', position: 1000 },
        user(U.owner),
        'CC20',
      );
      expect(res.ok).toBe(true);
    }
    expect(await activeNames(id)).toHaveLength(20);
    const events = (await eventsOf(id)).length;
    expect(
      await exec(
        'column.create',
        { name: 'One more', statusGroup: 'todo', position: 0 },
        user(U.owner),
        'CC20',
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    expect((await eventsOf(id)).length).toBe(events);
    // An archived column does not count.
    const victim = (await columnsOf(id)).find((c) => c.name === 'C0') as ColumnInfo;
    await exec(
      'column.archive',
      { columnId: victim.id, expectedVersion: 1 },
      user(U.owner),
      'CC20',
    );
    expect(
      (
        await exec(
          'column.create',
          { name: 'Fits', statusGroup: 'todo', position: 0 },
          user(U.owner),
          'CC20',
        )
      ).ok,
    ).toBe(true);
  });

  it.each([
    ['an unknown status group', { statusGroup: 'blocked' }],
    ['a WIP limit of 0', { wipLimit: 0 }],
    ['a long name', { name: 'x'.repeat(61) }],
    ['a negative position', { position: -1 }],
    ['an unknown key', { rank: 'V' }],
  ])('rejects %s with validation_failed', async (_label, patch) => {
    const id = await teamBoard('CCV');
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'column.create',
      { name: 'X', statusGroup: 'todo', position: 0, ...patch },
      user(U.owner),
      'CCV',
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect((await eventsOf(id)).length).toBe(events);
  });
});

describe('column.update', () => {
  it('renames and sets or clears the WIP limit, bumping the version by exactly 1', async () => {
    const id = await teamBoard('CU');
    const [todo] = (await columnsOf(id)) as [ColumnInfo];
    const renamed = await exec(
      'column.update',
      { columnId: todo.id, expectedVersion: 1, name: 'Ready', wipLimit: 4 },
      user(U.owner),
      'CU',
    );
    expect(renamed).toMatchObject({
      ok: true,
      value: { value: { columnId: todo.id, version: 2 } },
    });
    expect(await columnVersion(todo.id)).toBe(2);
    const cleared = await exec(
      'column.update',
      { columnId: todo.id, expectedVersion: 2, wipLimit: null },
      user(U.owner),
      'CU',
    );
    expect(cleared.ok).toBe(true);
    const row = (await columnsOf(id)).find((c) => c.id === todo.id) as ColumnInfo;
    expect(row).toMatchObject({
      name: 'Ready',
      wip_limit: null,
      version: 3,
      status_group: 'todo',
      rank: todo.rank,
    });

    const events = await eventsOf(id, 'board.columnUpdated');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      entity_type: 'column',
      entity_id: todo.id,
      entity_version: 2,
    });
    expect(events[0]?.payload).toEqual({
      before: { name: 'To Do', wipLimit: null },
      after: { name: 'Ready', wipLimit: 4 },
    });
    expect(events[1]?.payload).toEqual({ before: { wipLimit: 4 }, after: { wipLimit: null } });
  });

  it('changes no stored status group when every column is renamed', async () => {
    const id = await teamBoard('CUG');
    const before = await columnsOf(id);
    for (const column of before) {
      const res = await exec(
        'column.update',
        { columnId: column.id, expectedVersion: 1, name: `Renamed ${column.name}` },
        user(U.owner),
        'CUG',
      );
      expect(res.ok).toBe(true);
    }
    const after = await columnsOf(id);
    expect(after.map((c) => [c.id, c.status_group, c.rank])).toEqual(
      before.map((c) => [c.id, c.status_group, c.rank]),
    );
    expect(after.every((c) => c.version === 2 && c.name.startsWith('Renamed '))).toBe(true);
  });

  it('refuses to change the status group: it is not part of the input', async () => {
    const id = await teamBoard('CUS');
    const [todo] = (await columnsOf(id)) as [ColumnInfo];
    const res = await exec(
      'column.update',
      { columnId: todo.id, expectedVersion: 1, statusGroup: 'done' },
      user(U.owner),
      'CUS',
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(await columnVersion(todo.id)).toBe(1);
  });

  it('rejects a stale expectedVersion with version_conflict and the current column', async () => {
    const id = await teamBoard('CUV');
    const [todo] = (await columnsOf(id)) as [ColumnInfo];
    await exec(
      'column.update',
      { columnId: todo.id, expectedVersion: 1, name: 'First' },
      user(U.owner),
      'CUV',
    );
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'column.update',
      { columnId: todo.id, expectedVersion: 1, name: 'Second' },
      user(U.owner),
      'CUV',
    );
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'version_conflict',
        current: { id: todo.id, name: 'First', statusGroup: 'todo', version: 2 },
      },
    });
    expect(await columnVersion(todo.id)).toBe(2);
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('treats a request that changes nothing as a no-op', async () => {
    const id = await teamBoard('CUN');
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'column.update',
      { columnId: progress.id, expectedVersion: 1, name: 'In Progress', wipLimit: 5 },
      user(U.owner),
      'CUN',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1 } } });
    expect(await columnVersion(progress.id)).toBe(1);
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('answers not_found for a column of another board or an archived column', async () => {
    const id = await teamBoard('CUX');
    const other = await makeBoard('CUY', user(U.otherOwner));
    const foreign = (await columnsOf(other))[0] as ColumnInfo;
    const events = (await eventsOf(other)).length;
    expect(
      await exec(
        'column.update',
        { columnId: foreign.id, expectedVersion: 1, name: 'Hijack' },
        user(U.owner),
        'CUX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(
      await exec(
        'column.update',
        { columnId: randomUUID(), expectedVersion: 1, name: 'Ghost' },
        user(U.owner),
        'CUX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await columnVersion(foreign.id)).toBe(1);
    expect((await eventsOf(other)).length).toBe(events);

    const review = (await columnsOf(id))[2] as ColumnInfo;
    await exec('column.archive', { columnId: review.id, expectedVersion: 1 }, user(U.owner), 'CUX');
    expect(
      await exec(
        'column.update',
        { columnId: review.id, expectedVersion: 2, name: 'Zombie' },
        user(U.owner),
        'CUX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('column.reorder', () => {
  it('moves one column by changing one row, and bumps only its version by 1', async () => {
    const id = await teamBoard('CR');
    const before = await columnsOf(id);
    const done = before[3] as ColumnInfo;
    const res = await exec(
      'column.reorder',
      { columnId: done.id, expectedVersion: 1, position: 0 },
      user(U.owner),
      'CR',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 2, position: 0 } } });
    expect(await activeNames(id)).toEqual(['Done', 'To Do', 'In Progress', 'Review']);
    const after = await columnsOf(id);
    for (const column of before.filter((c) => c.id !== done.id))
      expect(after).toContainEqual(column);
    expect(after.find((c) => c.id === done.id)).toMatchObject({ version: 2, status_group: 'done' });

    const events = await eventsOf(id, 'board.columnReordered');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entity_type: 'column',
      entity_id: done.id,
      entity_version: 2,
    });
    expect(events[0]?.payload).toEqual({ before: { position: 3 }, after: { position: 0 } });
  });

  it('places a column in the middle, at the end, and past the end', async () => {
    const id = await teamBoard('CRM');
    const [todo, progress, review, done] = (await columnsOf(id)) as [
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
    ];
    const move = (c: ColumnInfo, position: number, expectedVersion: number) =>
      exec('column.reorder', { columnId: c.id, expectedVersion, position }, user(U.owner), 'CRM');
    expect((await move(todo, 2, 1)).ok).toBe(true);
    expect(await activeNames(id)).toEqual(['In Progress', 'Review', 'To Do', 'Done']);
    expect((await move(progress, 1000, 1)).ok).toBe(true);
    expect(await activeNames(id)).toEqual(['Review', 'To Do', 'Done', 'In Progress']);
    expect((await move(done, 1, 1)).ok).toBe(true);
    expect(await activeNames(id)).toEqual(['Review', 'Done', 'To Do', 'In Progress']);
    expect((await move(review, 3, 1)).ok).toBe(true);
    expect(await activeNames(id)).toEqual(['Done', 'To Do', 'In Progress', 'Review']);
  });

  it('keeps the order through many moves and ranks stay valid and distinct', async () => {
    const id = await teamBoard('CRN');
    const [todo] = (await columnsOf(id)) as [ColumnInfo];
    let version = 1;
    for (let i = 0; i < 12; i += 1) {
      const res = await exec(
        'column.reorder',
        { columnId: todo.id, expectedVersion: version, position: i % 2 === 0 ? 1 : 0 },
        user(U.owner),
        'CRN',
      );
      expect(res.ok).toBe(true);
      version += 1;
    }
    const columns = await columnsOf(id);
    expect(new Set(columns.map((c) => c.rank)).size).toBe(4);
    expect(columns.find((c) => c.id === todo.id)?.version).toBe(13);
    expect(await activeNames(id)).toHaveLength(4);
  });

  it('treats a move to the place the column already has as a no-op', async () => {
    const id = await teamBoard('CRO');
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    const events = (await eventsOf(id)).length;
    const res = await exec(
      'column.reorder',
      { columnId: progress.id, expectedVersion: 1, position: 1 },
      user(U.owner),
      'CRO',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1, position: 1 } } });
    expect(await columnVersion(progress.id)).toBe(1);
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('rejects a stale expectedVersion, a column of another board and an archived column', async () => {
    const id = await teamBoard('CRV');
    const other = await makeBoard('CRW', user(U.otherOwner));
    const [todo] = (await columnsOf(id)) as [ColumnInfo];
    const foreign = (await columnsOf(other))[0] as ColumnInfo;
    await exec(
      'column.reorder',
      { columnId: todo.id, expectedVersion: 1, position: 3 },
      user(U.owner),
      'CRV',
    );
    expect(
      await exec(
        'column.reorder',
        { columnId: todo.id, expectedVersion: 1, position: 0 },
        user(U.owner),
        'CRV',
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { id: todo.id, version: 2 } },
    });
    expect(await columnVersion(todo.id)).toBe(2);
    expect(
      await exec(
        'column.reorder',
        { columnId: foreign.id, expectedVersion: 1, position: 0 },
        user(U.owner),
        'CRV',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await columnVersion(foreign.id)).toBe(1);
    const progress = (await columnsOf(id)).find((c) => c.name === 'In Progress') as ColumnInfo;
    await exec(
      'column.archive',
      { columnId: progress.id, expectedVersion: 1 },
      user(U.owner),
      'CRV',
    );
    expect(
      await exec(
        'column.reorder',
        { columnId: progress.id, expectedVersion: 2, position: 0 },
        user(U.owner),
        'CRV',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('column.archive', () => {
  it('archives an empty column: version +1, archived_at, one event, items untouched elsewhere', async () => {
    const id = await teamBoard('CA');
    const columns = await columnsOf(id);
    const review = columns[2] as ColumnInfo;
    const res = await exec(
      'column.archive',
      { columnId: review.id, expectedVersion: 1 },
      user(U.owner),
      'CA',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 2, movedItemCount: 0 } } });
    const row = (await columnsOf(id)).find((c) => c.id === review.id) as ColumnInfo;
    expect(row).toMatchObject({
      archived: true,
      version: 2,
      status_group: 'review',
      name: 'Review',
    });
    expect(
      await scalar<Date>('select archived_at as v from columns where id = $1', [review.id]),
    ).toEqual(START);
    expect(await activeNames(id)).toEqual(['To Do', 'In Progress', 'Done']);
    const events = await eventsOf(id, 'board.columnArchived');
    expect(events).toMatchObject([
      { entity_type: 'column', entity_id: review.id, entity_version: 2 },
    ]);
    expect(await eventsOf(id, 'item.moved')).toHaveLength(0);
  });

  it('needs moveItemsTo when the column has items, archived items included', async () => {
    const id = await teamBoard('CAI');
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    await addItem(id, progress.id, 1);
    const events = (await eventsOf(id)).length;
    expect(
      await exec(
        'column.archive',
        { columnId: progress.id, expectedVersion: 1 },
        user(U.owner),
        'CAI',
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_state', fields: [{ path: 'moveItemsTo' }] },
    });
    expect(await columnVersion(progress.id)).toBe(1);
    expect((await eventsOf(id)).length).toBe(events);

    const quiet = (await columnsOf(id))[2] as ColumnInfo;
    await addItem(id, quiet.id, 2, { archived: true });
    expect(
      await exec(
        'column.archive',
        { columnId: quiet.id, expectedVersion: 1 },
        user(U.owner),
        'CAI',
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
  });

  it('moves every item to the named column with its rank, a version bump and an event each', async () => {
    const id = await teamBoard('CAM');
    const [todo, progress, review] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo, ColumnInfo];
    const a = await addItem(id, progress.id, 1, { points: 3 });
    const b = await addItem(id, progress.id, 2, { archived: true });
    const c = await addItem(id, progress.id, 3);
    const stay = await addItem(id, todo.id, 4);
    const ranks = await Promise.all([a, b, c, stay].map((i) => itemRow(i).then((r) => r.rank)));

    clock.advance(5000);
    const res = await exec(
      'column.archive',
      { columnId: progress.id, expectedVersion: 1, moveItemsTo: review.id },
      user(U.owner),
      'CAM',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 2, movedItemCount: 3 } } });

    for (const [item, rank] of [
      [a, ranks[0]],
      [b, ranks[1]],
      [c, ranks[2]],
    ] as const) {
      expect(await itemRow(item)).toMatchObject({ column_id: review.id, version: 2, rank });
    }
    expect(await itemRow(stay)).toMatchObject({ column_id: todo.id, version: 1 });

    const columnEvent = (await eventsOf(id, 'board.columnArchived'))[0] as EventRow;
    expect(columnEvent.payload.extra).toEqual({ movedItemCount: 3, moveItemsTo: review.id });
    const moves = await eventsOf(id, 'item.moved');
    expect(moves.map((m) => m.item_id).sort()).toEqual([a, b, c].sort());
    for (const move of moves) {
      expect(move).toMatchObject({
        entity_type: 'item',
        entity_version: 2,
        undoable: false,
        command_id: columnEvent.command_id,
        actor_id: U.owner,
      });
      expect(move.payload.before).toEqual({ columnId: progress.id });
      expect(move.payload.after).toEqual({ columnId: review.id });
      expect(move.payload.snap).toMatchObject({ group: 'review', columnId: review.id });
    }
    const first = moves.find((m) => m.item_id === a) as EventRow;
    expect(first.payload.snap).toEqual({
      group: 'review',
      points: 3,
      sprintId: null,
      archived: false,
      columnId: review.id,
    });
    expect((moves.find((m) => m.item_id === b) as EventRow).payload.snap).toMatchObject({
      archived: true,
      points: null,
    });
    // The column event comes first and all share one command id.
    expect(BigInt(columnEvent.id)).toBeLessThan(BigInt((moves[0] as EventRow).id));
  });

  it('sets done_at when items enter a Done column and clears it when they leave one', async () => {
    const id = await teamBoard('CAD');
    const [, progress, , done] = (await columnsOf(id)) as [
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
    ];
    const entering = await addItem(id, progress.id, 1);
    await exec(
      'column.archive',
      { columnId: progress.id, expectedVersion: 1, moveItemsTo: done.id },
      user(U.owner),
      'CAD',
    );
    expect((await itemRow(entering)).done_at).toEqual(START);

    const second = await makeBoard('CADB');
    const [, , , done2] = (await columnsOf(second)) as [
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
    ];
    // A second Done column, so the first can be archived and its items move out of Done.
    await exec(
      'column.create',
      { name: 'Shipped', statusGroup: 'done', position: 1000 },
      user(U.owner),
      'CADB',
    );
    const shipped = (await columnsOf(second)).find((c) => c.name === 'Shipped') as ColumnInfo;
    const finished = await addItem(second, done2.id, 1, {
      doneAt: new Date('2026-05-01T00:00:00Z'),
    });
    await exec(
      'column.archive',
      { columnId: done2.id, expectedVersion: 1, moveItemsTo: shipped.id },
      user(U.owner),
      'CADB',
    );
    // Done to Done keeps the original time.
    expect((await itemRow(finished)).done_at).toEqual(new Date('2026-05-01T00:00:00Z'));

    const third = await makeBoard('CADC', user(U.owner), {
      columns: [
        { name: 'Open', statusGroup: 'todo' },
        { name: 'Open too', statusGroup: 'todo' },
        { name: 'Closed', statusGroup: 'done' },
        { name: 'Closed too', statusGroup: 'done' },
      ],
    });
    const cols = await columnsOf(third);
    const closed = cols[2] as ColumnInfo;
    const open = cols[0] as ColumnInfo;
    const leaving = await addItem(third, closed.id, 1, { doneAt: START });
    // Archive Closed (the other Done column stays), moving to an open column clears done_at.
    await exec(
      'column.archive',
      { columnId: closed.id, expectedVersion: 1, moveItemsTo: open.id },
      user(U.owner),
      'CADC',
    );
    expect((await itemRow(leaving)).done_at).toBeNull();
  });

  it('keeps one To Do and one Done column, even when the column is empty', async () => {
    const id = await teamBoard('CAG');
    const [todo, , , done] = (await columnsOf(id)) as [
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
      ColumnInfo,
    ];
    const events = (await eventsOf(id)).length;
    for (const column of [todo, done]) {
      expect(
        await exec(
          'column.archive',
          { columnId: column.id, expectedVersion: 1 },
          user(U.owner),
          'CAG',
        ),
      ).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    }
    expect((await eventsOf(id)).length).toBe(events);
    // With a second To Do column, the first can go.
    await exec(
      'column.create',
      { name: 'Ready', statusGroup: 'todo', position: 0 },
      user(U.owner),
      'CAG',
    );
    expect(
      (
        await exec(
          'column.archive',
          { columnId: todo.id, expectedVersion: 1 },
          user(U.owner),
          'CAG',
        )
      ).ok,
    ).toBe(true);
    // The new one is now the last To Do.
    const ready = (await columnsOf(id)).find((c) => c.name === 'Ready') as ColumnInfo;
    expect(
      await exec(
        'column.archive',
        { columnId: ready.id, expectedVersion: 1 },
        user(U.owner),
        'CAG',
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
  });

  it('rejects moveItemsTo that is the column itself or an archived column, and moves nothing', async () => {
    const id = await teamBoard('CAV');
    const [, progress, review] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo, ColumnInfo];
    const item = await addItem(id, progress.id, 1);
    await exec('column.archive', { columnId: review.id, expectedVersion: 1 }, user(U.owner), 'CAV');
    const events = (await eventsOf(id)).length;
    for (const moveItemsTo of [progress.id, review.id]) {
      expect(
        await exec(
          'column.archive',
          { columnId: progress.id, expectedVersion: 1, moveItemsTo },
          user(U.owner),
          'CAV',
        ),
      ).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'moveItemsTo' }] },
      });
    }
    expect(await itemRow(item)).toMatchObject({ column_id: progress.id, version: 1 });
    expect((await columnsOf(id)).find((c) => c.id === progress.id)?.archived).toBe(false);
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('answers not_found for a column or a moveItemsTo of another board and changes nothing', async () => {
    const id = await teamBoard('CAX');
    const other = await makeBoard('CAY', user(U.otherOwner));
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    const foreign = (await columnsOf(other))[1] as ColumnInfo;
    const mine = await addItem(id, progress.id, 1);
    const theirs = await addItem(other, foreign.id, 1);
    const events = (await eventsOf(id)).length;
    const otherEvents = (await eventsOf(other)).length;

    expect(
      await exec(
        'column.archive',
        { columnId: progress.id, expectedVersion: 1, moveItemsTo: foreign.id },
        user(U.owner),
        'CAX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(
      await exec(
        'column.archive',
        { columnId: foreign.id, expectedVersion: 1, moveItemsTo: progress.id },
        user(U.owner),
        'CAX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    // Without items the foreign target is still refused rather than ignored.
    const review = (await columnsOf(id))[2] as ColumnInfo;
    expect(
      await exec(
        'column.archive',
        { columnId: review.id, expectedVersion: 1, moveItemsTo: foreign.id },
        user(U.owner),
        'CAX',
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });

    expect(await itemRow(mine)).toMatchObject({ column_id: progress.id, version: 1 });
    expect(await itemRow(theirs)).toMatchObject({ column_id: foreign.id, version: 1 });
    expect(await columnVersion(foreign.id)).toBe(1);
    expect(await columnVersion(progress.id)).toBe(1);
    expect((await eventsOf(id)).length).toBe(events);
    expect((await eventsOf(other)).length).toBe(otherEvents);
  });

  it('rejects a stale expectedVersion with version_conflict and changes nothing', async () => {
    const id = await teamBoard('CAS');
    const [, progress, review] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo, ColumnInfo];
    const item = await addItem(id, progress.id, 1);
    await exec(
      'column.update',
      { columnId: progress.id, expectedVersion: 1, name: 'Doing' },
      user(U.owner),
      'CAS',
    );
    const events = (await eventsOf(id)).length;
    expect(
      await exec(
        'column.archive',
        { columnId: progress.id, expectedVersion: 1, moveItemsTo: review.id },
        user(U.owner),
        'CAS',
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { id: progress.id, name: 'Doing', version: 2 } },
    });
    expect(await columnVersion(progress.id)).toBe(2);
    expect(await itemRow(item)).toMatchObject({ column_id: progress.id, version: 1 });
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('backs the not_found pre-check with a composite foreign key on (board_id, column_id)', async () => {
    // The pre-check makes the violation unreachable through the command; this proves the key the
    // command declares in constraintErrors exists and names the constraint.
    const id = await teamBoard('CAF');
    const other = await makeBoard('CAG2', user(U.otherOwner));
    const foreign = (await columnsOf(other))[0] as ColumnInfo;
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    const item = await addItem(id, progress.id, 1);
    await expect(
      db.owner.query('update items set column_id = $1 where id = $2', [foreign.id, item]),
    ).rejects.toMatchObject({ code: '23503', constraint: 'items_column_fkey' });
  });
});

describe('permissions of the column commands', () => {
  const calls = (columnId: string): [string, unknown][] => [
    ['column.create', { name: 'New', statusGroup: 'todo', position: 0 }],
    ['column.update', { columnId, expectedVersion: 1, name: 'Nope' }],
    ['column.reorder', { columnId, expectedVersion: 1, position: 2 }],
    ['column.archive', { columnId, expectedVersion: 1 }],
  ];

  it('answers not_found to non-members and forbidden to member, viewer, Anson and system', async () => {
    const id = await teamBoard('CP');
    await makeBoard('CPO', user(U.otherOwner));
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    const before = await columnsOf(id);
    const events = (await eventsOf(id)).length;
    for (const [name, input] of calls(progress.id)) {
      for (const actor of [user(U.stranger), user(U.otherOwner), user(U.inactive)]) {
        expect(await exec(name, input, actor, 'CP')).toMatchObject({
          ok: false,
          error: { code: 'not_found' },
        });
      }
      for (const actor of [user(U.member), user(U.viewer), anson, system]) {
        expect(await exec(name, input, actor, 'CP')).toMatchObject({
          ok: false,
          error: { code: 'forbidden' },
        });
      }
    }
    expect(await columnsOf(id)).toEqual(before);
    expect((await eventsOf(id)).length).toBe(events);
  });

  it('lets an instance Admin who is not a member act as Owner', async () => {
    const id = await teamBoard('CPA');
    const [, progress] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo];
    expect(
      (
        await exec(
          'column.update',
          { columnId: progress.id, expectedVersion: 1, name: 'By admin' },
          admin(),
          'CPA',
        )
      ).ok,
    ).toBe(true);
    expect((await eventsOf(id, 'board.columnUpdated'))[0]?.actor_id).toBe(U.admin);
  });
});

describe('input hygiene (P2-06 review A)', () => {
  it('stores trimmed board and column names and rejects blank ones', async () => {
    const id = await makeBoard('TRIM', user(U.owner), {
      name: '  Spaced name  ',
      columns: [
        { name: '  Open ', statusGroup: 'todo' },
        { name: ' Closed', statusGroup: 'done' },
      ],
    });
    expect(await scalar<string>('select name as v from boards where id = $1', [id])).toBe(
      'Spaced name',
    );
    expect(await activeNames(id)).toEqual(['Open', 'Closed']);

    expect(
      (await exec('board.update', { expectedVersion: 1, name: '  Neat  ' }, user(U.owner), 'TRIM'))
        .ok,
    ).toBe(true);
    expect(await scalar<string>('select name as v from boards where id = $1', [id])).toBe('Neat');
    const created = await exec(
      'column.create',
      { name: '\t Review \n', statusGroup: 'review', position: 1 },
      user(U.owner),
      'TRIM',
    );
    expect(created.ok).toBe(true);
    const [open] = (await columnsOf(id)) as [ColumnInfo];
    expect(
      (
        await exec(
          'column.update',
          { columnId: open.id, expectedVersion: 1, name: ' Ready ' },
          user(U.owner),
          'TRIM',
        )
      ).ok,
    ).toBe(true);
    expect(await activeNames(id)).toEqual(['Ready', 'Review', 'Closed']);

    const events = (await eventsOf(id)).length;
    const versions = [await versionOf('TRIM'), await columnVersion(open.id)];
    for (const blank of ['', '   ', '\t\n ']) {
      for (const [name, input] of [
        ['board.update', { expectedVersion: 2, name: blank }],
        ['column.create', { name: blank, statusGroup: 'todo', position: 0 }],
        ['column.update', { columnId: open.id, expectedVersion: 2, name: blank }],
      ] as const) {
        const res = await exec(name, input, user(U.owner), 'TRIM');
        expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      }
      expect(
        await exec('board.create', boardInput('BLANK', { name: blank }), user(U.owner)),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    }
    expect((await eventsOf(id)).length).toBe(events);
    expect([await versionOf('TRIM'), await columnVersion(open.id)]).toEqual(versions);
  });

  it.each([
    ['an offset +01:00', '+01:00'],
    ['an offset -0530', '-0530'],
    ['an offset +0100', '+0100'],
    ['lower case', 'europe/berlin'],
    ['upper case', 'EUROPE/BERLIN'],
    ['a lower-case utc', 'utc'],
    ['an unknown zone', 'Mars/Olympus'],
    ['a name with a space', 'Europe/ Berlin'],
  ])('rejects a time zone given as %s', async (_label, timezone) => {
    const boards = await scalar<number>('select count(*)::int as v from boards');
    expect(
      await exec('board.create', boardInput('TZBAD', { timezone }), user(U.owner)),
    ).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'timezone' }] },
    });
    expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);
    await teamBoard('TZUPD');
    expect(
      await exec('board.update', { expectedVersion: 1, timezone }, user(U.owner), 'TZUPD'),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(await versionOf('TZUPD')).toBe(1);
  });

  /** Local time as `Intl` writes it, in the form of the PostgreSQL query below. */
  function intlLocal(zone: string, instant: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(instant);
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  }

  const SUMMER = new Date('2026-07-15T12:00:00Z');
  const WINTER = new Date('2026-01-15T12:00:00Z');

  it.each([
    ['Europe/Berlin', '2026-07-15T14:00', '2026-01-15T13:00'],
    ['US/Eastern', '2026-07-15T08:00', '2026-01-15T07:00'],
    ['Australia/Sydney', '2026-07-15T22:00', '2026-01-15T23:00'],
    ['Asia/Kolkata', '2026-07-15T17:30', '2026-01-15T17:30'],
    ['UTC', '2026-07-15T12:00', '2026-01-15T12:00'],
    ['Etc/GMT+5', '2026-07-15T07:00', '2026-01-15T07:00'],
  ])(
    'stores %s and PostgreSQL AT TIME ZONE agrees with Intl, summer and winter',
    async (timezone, summer, winter) => {
      const key = `Z${timezone.replace(/[^A-Za-z]/g, '').slice(0, 5)}`.toUpperCase();
      const id = await makeBoard(key, user(U.owner), { timezone });
      expect(await scalar<string>('select timezone as v from boards where id = $1', [id])).toBe(
        timezone,
      );
      const pgLocal = async (instant: Date): Promise<string> =>
        scalar<string>(
          `select to_char($1::timestamptz at time zone b.timezone, 'YYYY-MM-DD"T"HH24:MI') as v
             from boards b where b.id = $2`,
          [instant.toISOString(), id],
        );
      expect(await pgLocal(SUMMER)).toBe(summer);
      expect(await pgLocal(WINTER)).toBe(winter);
      expect(intlLocal(timezone, SUMMER)).toBe(summer);
      expect(intlLocal(timezone, WINTER)).toBe(winter);
    },
  );

  it.each(['CET', 'EET', 'MET', 'WET', 'EST', 'MST', 'HST', 'US/Pacific-New'])(
    'refuses the zone %s that Intl takes and PostgreSQL reads differently or not at all',
    async (timezone) => {
      const boards = await scalar<number>('select count(*)::int as v from boards');
      expect(
        await exec('board.create', boardInput('TZDENY', { timezone }), user(U.owner)),
      ).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'timezone' }] },
      });
      expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);
      await teamBoard('TZDEN2');
      expect(
        await exec('board.update', { expectedVersion: 1, timezone }, user(U.owner), 'TZDEN2'),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      expect(await versionOf('TZDEN2')).toBe(1);
    },
  );

  it('checks the zone against the database, as the last line of defence', async () => {
    const check = (tz: string) => withTx(db.app, (tx) => checkTimezoneInDb(tx, tz));
    for (const ok of ['UTC', 'GMT', 'Europe/Berlin', 'US/Eastern', 'Etc/GMT+5', 'Asia/Kolkata']) {
      expect(await check(ok)).toEqual({ ok: true, value: undefined });
    }
    for (const bad of [
      'CET',
      'EET',
      'MET',
      'WET',
      'EST',
      'US/Pacific-New',
      'Mars/Olympus',
      'utc',
    ]) {
      expect(await check(bad)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'timezone' }] },
      });
    }
  });

  it('refuses such a zone inside board.create and board.update even when the schema is bypassed', async () => {
    const id = await teamBoard('TZRAW');
    const boards = await scalar<number>('select count(*)::int as v from boards');
    const created = await withTx(db.app, (tx) =>
      boardCreate.run(
        tx,
        {} as unknown as RunContext,
        { ...boardInput('TZRAW2'), timezone: 'CET' },
        undefined,
      ),
    );
    expect(created).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'timezone' }] },
    });
    expect(await scalar<number>('select count(*)::int as v from boards')).toBe(boards);

    const ctx = { board: { id } } as unknown as RunContext;
    const input = { expectedVersion: 1, timezone: 'CET' };
    const updated = await withTx(db.app, async (tx) => {
      const state = await boardUpdate.load(tx, ctx, input);
      if (!state.ok) return state;
      return boardUpdate.run(tx, ctx, input, state.value);
    });
    expect(updated).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'timezone' }] },
    });
    expect(await versionOf('TZRAW')).toBe(1);
  });
});

describe('column ranks that tie are rebalanced (P2-06 review B-L5)', () => {
  /** Gives two columns the same rank, as a manual edit could. */
  async function tie(a: string, b: string): Promise<void> {
    await db.owner.query(
      'update columns set rank = (select rank from columns where id = $2) where id = $1',
      [a, b],
    );
  }

  it('column.reorder places a column between two tied neighbours and gives the board even ranks', async () => {
    const id = await teamBoard('TIER');
    const before = await columnsOf(id);
    const [, progress, review, done] = before as [ColumnInfo, ColumnInfo, ColumnInfo, ColumnInfo];
    await tie(progress.id, review.id);
    const tied = await columnsOf(id);
    const rest = tied.filter((c) => c.id !== done.id).map((c) => c.name);

    const res = await exec(
      'column.reorder',
      { columnId: done.id, expectedVersion: 1, position: 2 },
      user(U.owner),
      'TIER',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 2, position: 2 } } });
    expect(await activeNames(id)).toEqual([rest[0], rest[1], 'Done', rest[2]]);
    const after = await columnsOf(id);
    expect(new Set(after.map((c) => c.rank)).size).toBe(4);
    // The three others were renumbered (version + 1 each), the moved column bumped once.
    for (const c of after) {
      expect(c.version).toBe(2);
    }
    const events = await eventsOf(id);
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['board.columnReordered', 'board.columnsRebalanced']),
    );
    expect(events.find((e) => e.type === 'board.columnsRebalanced')?.payload.extra).toEqual({
      count: 3,
    });
  });

  it('column.create places a column between two tied neighbours', async () => {
    const id = await teamBoard('TIEC');
    const [, progress, review] = (await columnsOf(id)) as [ColumnInfo, ColumnInfo, ColumnInfo];
    await tie(progress.id, review.id);
    const names = (await columnsOf(id)).map((c) => c.name);

    const res = await exec(
      'column.create',
      { name: 'Between', statusGroup: 'in_progress', position: 2 },
      user(U.owner),
      'TIEC',
    );
    expect(res).toMatchObject({ ok: true, value: { value: { version: 1, position: 2 } } });
    expect(await activeNames(id)).toEqual([names[0], names[1], 'Between', names[2], names[3]]);
    expect(new Set((await columnsOf(id)).map((c) => c.rank)).size).toBe(5);
    expect(await eventsOf(id, 'board.columnsRebalanced')).toHaveLength(1);
  });

  it('does not rebalance when the neighbours have room', async () => {
    const id = await teamBoard('TIEN');
    await exec(
      'column.create',
      { name: 'Plain', statusGroup: 'todo', position: 1 },
      user(U.owner),
      'TIEN',
    );
    expect(await eventsOf(id, 'board.columnsRebalanced')).toHaveLength(0);
    expect((await columnsOf(id)).every((c) => c.version === 1)).toBe(true);
  });
});

describe('board.create lock order (AGENTS.md: users, then the new board)', () => {
  it('writes nothing, and holds no transaction id, while it waits for the acting user lock', async () => {
    const holder = await db.owner.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [U.owner]);
      const pending = exec('board.create', boardInput('LOCKO'), user(U.owner));

      const end = Date.now() + 5000;
      let waiter: { xid: string | null; query: string } | undefined;
      while (waiter === undefined) {
        const found = await rows<{ xid: string | null; query: string }>(
          `select backend_xid::text as xid, query from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        );
        waiter = found[0];
        if (waiter === undefined) {
          if (Date.now() > end) throw new Error('board.create never waited for the user lock');
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      // Waiting on the users row, with no write done yet: no transaction id is assigned until the
      // first INSERT, so the board (and its lock) come after the users lock.
      expect(waiter.query).toMatch(/FROM users/i);
      expect(waiter.xid).toBeNull();

      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ ok: true });
    } finally {
      holder.release();
    }
    const id = await boardIdOf('LOCKO');
    expect(await eventsOf(id, 'board.created')).toHaveLength(1);
  });
});
