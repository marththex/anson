import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { commentAdd, commentArchive, commentEdit } from '../../src/server/commands/comments';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import {
  sprintCreate,
  sprintSetCapacity,
  sprintUpdate,
} from '../../src/server/commands/sprint-planning';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';

const U = {
  admin: '15000000-0000-4000-8000-000000000001',
  owner: '15000000-0000-4000-8000-000000000002',
  member: '15000000-0000-4000-8000-000000000003',
  member2: '15000000-0000-4000-8000-000000000004',
  viewer: '15000000-0000-4000-8000-000000000005',
  stranger: '15000000-0000-4000-8000-000000000006',
  gone: '15000000-0000-4000-8000-000000000007',
  inactive: '15000000-0000-4000-8000-000000000008',
};
const RUN_ID = '55000000-0000-4000-8000-000000000001';
const START = new Date('2026-12-22T10:00:00.000Z');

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
  reason: 'Planning the next sprint',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

async function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock,
    requestId: 'req-plan',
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
  entity_version, actor_type, actor_id, undoable, command_id, payload`;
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
}

interface TeamOptions {
  timezone?: string;
  workingDays?: number[];
  sprintLengthDays?: number;
}

async function addMember(boardId: string, userId: string, role: string) {
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)
     on conflict (board_id, user_id) do update set role = excluded.role, removed_at = null`,
    [boardId, userId, role, U.owner],
  );
}

/** A fresh board with its Owner, two members and a viewer; Anson is a member from `board.create`. */
async function team(options: TeamOptions = {}): Promise<Team> {
  const key = `SP${++boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Board ${key}`,
      key,
      ...DEFAULT_BOARD_SETTINGS,
      timezone: options.timezone ?? 'Europe/Berlin',
      workingDays: options.workingDays ?? DEFAULT_BOARD_SETTINGS.workingDays,
      sprintLengthDays: options.sprintLengthDays ?? DEFAULT_BOARD_SETTINGS.sprintLengthDays,
      columns: [...DEFAULT_BOARD_COLUMNS],
    },
    user(U.owner),
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  await addMember(id, U.member, 'member');
  await addMember(id, U.member2, 'member');
  await addMember(id, U.viewer, 'viewer');
  return { key, id };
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
  name: string;
  startDate: string;
  endDate: string;
  version: number;
}

const createSprint = (t: Team, input: Record<string, unknown>, actor: Actor = user(U.member)) =>
  must<SprintValue>('sprint.create', input, t, actor);

/** A sprint inserted directly, in any state (the lifecycle commands arrive in P2-11). */
async function insertSprint(
  t: Team,
  state: 'planned' | 'active' | 'completed',
  startDate: string,
  endDate: string,
  archived = false,
): Promise<string> {
  const number = await scalar<number>(
    'select coalesce(max(number), 0)::int + 1 as v from sprints where board_id = $1',
    [t.id],
  );
  const res = await rows<{ id: string }>(
    `insert into sprints (board_id, number, name, state, start_date, end_date, started_at,
                          completed_at, archived_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [
      t.id,
      number,
      `Sprint ${number}`,
      state,
      startDate,
      endDate,
      state === 'planned' ? null : START,
      state === 'completed' ? START : null,
      archived ? START : null,
    ],
  );
  await db.owner.query(
    'update board_state set next_sprint_number = greatest(next_sprint_number, $2) where board_id = $1',
    [t.id, number + 1],
  );
  return (res[0] as { id: string }).id;
}

interface SprintRow {
  number: number;
  name: string;
  goal: string;
  state: string;
  start_date: string;
  end_date: string;
  notes: string;
  version: number;
}
const sprintRow = (id: string): Promise<SprintRow> =>
  rows<SprintRow>(
    `select number, name, goal, state, start_date::text, end_date::text, notes, version
       from sprints where id = $1`,
    [id],
  ).then((r) => r[0] as SprintRow);

async function item(t: Team, actor: Actor = user(U.member)): Promise<string> {
  const v = await must<{ itemId: string }>(
    'item.create',
    { type: 'story', title: 'Story' },
    t,
    actor,
  );
  return v.itemId;
}

interface CommentRow {
  id: string;
  item_id: string;
  author_id: string;
  body: string;
  edited_at: Date | null;
  archived_at: Date | null;
  version: number;
}
const commentRow = (id: string): Promise<CommentRow> =>
  rows<CommentRow>(
    'select id, item_id, author_id, body, edited_at, archived_at, version from comments where id = $1',
    [id],
  ).then((r) => r[0] as CommentRow);

async function comment(
  t: Team,
  itemId: string,
  body = 'A comment',
  actor: Actor = user(U.member),
): Promise<string> {
  const v = await must<{ commentId: string }>('comment.add', { itemId, body }, t, actor);
  return v.commentId;
}

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user', active = true) =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  await insertUser(U.admin, 'sp-admin', 'admin');
  await insertUser(U.owner, 'sp-owner', 'user');
  await insertUser(U.member, 'sp-member', 'user');
  await insertUser(U.member2, 'sp-member2', 'user');
  await insertUser(U.viewer, 'sp-viewer', 'user');
  await insertUser(U.stranger, 'sp-stranger', 'user');
  await insertUser(U.gone, 'sp-gone', 'user');
  await insertUser(U.inactive, 'sp-inactive', 'user', false);
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

describe('registry entries', () => {
  it('registers the six commands with the right roles, versions and Anson access', () => {
    const expected: [string, boolean, boolean][] = [
      ['comment.add', false, true],
      ['comment.edit', true, true],
      ['comment.archive', true, false],
      ['sprint.create', false, true],
      ['sprint.update', true, true],
      ['sprint.setCapacity', false, true],
    ];
    for (const [name, versioned, ansonAllowed] of expected) {
      const def = commandRegistry.get(name);
      expect({
        name,
        minRole: def?.minRole,
        versioned: def?.versioned,
        ansonAllowed: def?.ansonAllowed,
      }).toEqual({
        name,
        minRole: 'member',
        versioned,
        ansonAllowed,
      });
    }
  });

  it('reports the autonomy action types of design 4.3', () => {
    const sprint = (state: string) => ({
      sprint: {
        id: 'x',
        number: 1,
        name: 'S',
        goal: '',
        state,
        startDate: '2027-01-04',
        endDate: '2027-01-15',
        notes: '',
        version: 1,
      },
    });
    expect(commentAdd.actionTypes({ itemId: 'x', body: 'b' }, undefined)).toEqual(['comment']);
    expect(commentEdit.actionTypes({}, undefined)).toEqual(['comment']);
    expect(commentArchive.actionTypes({}, undefined)).toEqual(['comment']);
    expect(sprintCreate.actionTypes({}, undefined)).toEqual(['plan_sprint']);
    expect(sprintSetCapacity.actionTypes({}, undefined)).toEqual(['plan_sprint']);
    expect(sprintUpdate.actionTypes({ goal: 'new' }, sprint('planned'))).toEqual(['plan_sprint']);
    expect(sprintUpdate.actionTypes({ endDate: '2027-01-20' }, sprint('planned'))).toEqual([
      'plan_sprint',
    ]);
    expect(sprintUpdate.actionTypes({ goal: 'new' }, sprint('active'))).toEqual(['plan_sprint']);
    expect(sprintUpdate.actionTypes({ endDate: '2027-01-20' }, sprint('active'))).toEqual([
      'change_scope_active',
    ]);
    expect(sprintUpdate.actionTypes({ startDate: '2027-01-05' }, sprint('active'))).toEqual([
      'change_scope_active',
    ]);
    // Dates sent but equal to the stored ones change nothing.
    expect(sprintUpdate.actionTypes({ endDate: '2027-01-15' }, sprint('active'))).toEqual([
      'plan_sprint',
    ]);
    expect(sprintUpdate.actionTypes({ notes: 'n' }, sprint('completed'))).toEqual(['plan_sprint']);
  });
});

describe('comment.add', () => {
  it('lets a member, an owner and an admin comment and records the event', async () => {
    const t = await team();
    const itemId = await item(t);
    const before = await boardVersion(t.key);
    const events = await eventCount(t.id);

    const v = await must<{ commentId: string; itemId: string; version: number }>(
      'comment.add',
      { itemId, body: '  Indented\n\tbody ' },
      t,
      user(U.member),
    );
    expect(v).toMatchObject({ itemId, version: 1 });
    const row = await commentRow(v.commentId);
    expect(row).toMatchObject({
      item_id: itemId,
      author_id: U.member,
      body: '  Indented\n\tbody ',
      edited_at: null,
      archived_at: null,
      version: 1,
    });

    const [ev] = await boardEvents(t.id, 'comment.added');
    expect(ev).toMatchObject({
      entity_type: 'comment',
      entity_id: v.commentId,
      item_id: itemId,
      entity_version: 1,
      actor_type: 'user',
      actor_id: U.member,
      undoable: true,
    });
    expect(ev?.payload).toEqual({ after: { itemId, body: '  Indented\n\tbody ' } });
    expect(await eventCount(t.id)).toBe(events + 1);
    expect(await boardVersion(t.key)).toBe(before);

    await must('comment.add', { itemId, body: 'By the owner' }, t, user(U.owner));
    const byAdmin = await must<{ commentId: string }>(
      'comment.add',
      { itemId, body: 'By an admin' },
      t,
      admin,
    );
    expect((await commentRow(byAdmin.commentId)).author_id).toBe(U.admin);
  });

  it('refuses a viewer, a stranger and the system', async () => {
    const t = await team();
    const itemId = await item(t);
    const input = { itemId, body: 'Hello' };
    expect((await codeOf('comment.add', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('comment.add', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await codeOf('comment.add', input, system, t)).code).toBe('forbidden');
    expect(
      await scalar<number>('select count(*)::int as v from comments where board_id = $1', [t.id]),
    ).toBe(0);
  });

  it('validates the body: blank, control characters, lone surrogates and the 5000 limit', async () => {
    const t = await team();
    const itemId = await item(t);
    for (const body of ['', '   \n\t', 'bad\u0000text', 'x'.repeat(5001), 'lone\ud800half']) {
      const r = await codeOf('comment.add', { itemId, body }, user(U.member), t);
      expect({ body: body.slice(0, 8), ...r }).toEqual({
        body: body.slice(0, 8),
        code: 'validation_failed',
        fields: ['body'],
      });
    }
    const id = await comment(t, itemId, 'x'.repeat(5000));
    expect((await commentRow(id)).body).toHaveLength(5000);
    expect((await commentRow(await comment(t, itemId, '😀 tab\tok'))).body).toBe('😀 tab\tok');
  });

  it('answers not_found for an item of another board and invalid_state for an archived item', async () => {
    const a = await team();
    const b = await team();
    const itemA = await item(a);
    expect(
      (await codeOf('comment.add', { itemId: itemA, body: 'x' }, user(U.member), b)).code,
    ).toBe('not_found');
    expect(
      (await codeOf('comment.add', { itemId: randomUUID(), body: 'x' }, user(U.member), a)).code,
    ).toBe('not_found');
    await must('item.archive', { itemId: itemA, expectedVersion: 1 }, a);
    expect(
      (await codeOf('comment.add', { itemId: itemA, body: 'x' }, user(U.member), a)).code,
    ).toBe('invalid_state');
  });

  it('lets Anson comment as itself and marks the item as touched by Anson', async () => {
    const t = await team();
    const itemId = await item(t);
    const id = await comment(t, itemId, 'From Anson', anson);
    expect((await commentRow(id)).author_id).toBe(ANSON_USER_ID);
    const [ev] = await boardEvents(t.id, 'comment.added');
    expect(ev).toMatchObject({ actor_type: 'anson', actor_id: ANSON_USER_ID });
    expect(
      await scalar<string>('select last_anson_event_id::text as v from items where id = $1', [
        itemId,
      ]),
    ).toBe(ev?.id);
  });
});

describe('comment.edit', () => {
  it('lets only the author edit, bumps the version by 1 and keeps the earlier text in the event', async () => {
    const t = await team();
    const itemId = await item(t);
    const id = await comment(t, itemId, 'First');
    const boardBefore = await boardVersion(t.key);

    clock.set(new Date('2026-12-22T12:00:00.000Z'));
    const v = await must<{ commentId: string; version: number }>(
      'comment.edit',
      { commentId: id, expectedVersion: 1, body: 'Second' },
      t,
      user(U.member),
    );
    expect(v).toEqual({ commentId: id, version: 2 });
    const row = await commentRow(id);
    expect(row).toMatchObject({ body: 'Second', version: 2, archived_at: null });
    expect(row.edited_at?.toISOString()).toBe('2026-12-22T12:00:00.000Z');

    await must(
      'comment.edit',
      { commentId: id, expectedVersion: 2, body: 'Third' },
      t,
      user(U.member),
    );
    const evs = await boardEvents(t.id, 'comment.edited');
    expect(evs.map((e) => e.payload)).toEqual([
      { before: { body: 'First' }, after: { body: 'Second' } },
      { before: { body: 'Second' }, after: { body: 'Third' } },
    ]);
    expect(evs[0]).toMatchObject({
      entity_type: 'comment',
      entity_id: id,
      item_id: itemId,
      entity_version: 2,
      undoable: true,
    });
    expect(evs[1]?.entity_version).toBe(3);
    expect(await boardVersion(t.key)).toBe(boardBefore);
  });

  it('refuses everyone but the author: another member, the owner, an admin, a viewer', async () => {
    const t = await team();
    const id = await comment(t, await item(t), 'Mine');
    const input = { commentId: id, expectedVersion: 1, body: 'Hijacked' };
    for (const who of [user(U.member2), user(U.owner), admin]) {
      expect((await codeOf('comment.edit', input, who, t)).code).toBe('forbidden');
    }
    expect((await codeOf('comment.edit', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('comment.edit', input, user(U.stranger), t)).code).toBe('not_found');
    // A stale version from a stranger to the comment is still forbidden, not a conflict.
    expect(
      (await codeOf('comment.edit', { ...input, expectedVersion: 9 }, user(U.member2), t)).code,
    ).toBe('forbidden');
    expect((await commentRow(id)).body).toBe('Mine');
  });

  it('answers version_conflict with the current comment for a stale version', async () => {
    const t = await team();
    const id = await comment(t, await item(t), 'One');
    await must('comment.edit', { commentId: id, expectedVersion: 1, body: 'Two' }, t);
    const res = failure(
      await exec(
        'comment.edit',
        { commentId: id, expectedVersion: 1, body: 'Three' },
        user(U.member),
        t.key,
      ),
    );
    expect(res.code).toBe('version_conflict');
    expect(res.current).toMatchObject({ id, body: 'Two', version: 2, archived: false });
    expect((await commentRow(id)).body).toBe('Two');
  });

  it('treats the same text as a no-op, refuses a removed comment and validates the body', async () => {
    const t = await team();
    const id = await comment(t, await item(t), 'Same');
    const events = await eventCount(t.id);
    const same = await must<{ version: number }>(
      'comment.edit',
      { commentId: id, expectedVersion: 1, body: 'Same' },
      t,
    );
    expect(same.version).toBe(1);
    expect(await eventCount(t.id)).toBe(events);
    expect((await commentRow(id)).edited_at).toBeNull();

    expect(
      (
        await codeOf(
          'comment.edit',
          { commentId: id, expectedVersion: 1, body: '  ' },
          user(U.member),
          t,
        )
      ).fields,
    ).toEqual(['body']);

    await must('comment.archive', { commentId: id, expectedVersion: 1 }, t);
    expect(
      (
        await codeOf(
          'comment.edit',
          { commentId: id, expectedVersion: 2, body: 'Late' },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('invalid_state');
  });

  it('still edits and archives comments of an archived item (comments are history)', async () => {
    const t = await team();
    const itemId = await item(t);
    const mine = await comment(t, itemId, 'Before archive');
    const other = await comment(t, itemId, 'Moderate me', user(U.member2));
    await must('item.archive', { itemId, expectedVersion: 1 }, t);
    expect((await codeOf('comment.add', { itemId, body: 'New' }, user(U.member), t)).code).toBe(
      'invalid_state',
    );
    const edited = await must<{ version: number }>(
      'comment.edit',
      { commentId: mine, expectedVersion: 1, body: 'Fixed after archive' },
      t,
    );
    expect(edited.version).toBe(2);
    await must('comment.archive', { commentId: other, expectedVersion: 1 }, t, user(U.owner));
    expect(await commentRow(mine)).toMatchObject({ body: 'Fixed after archive' });
    expect((await commentRow(other)).archived_at).not.toBeNull();
  });

  it('answers not_found for a comment of another board; Anson edits only its own', async () => {
    const a = await team();
    const b = await team();
    const idA = await comment(a, await item(a), 'In A');
    expect(
      (
        await codeOf(
          'comment.edit',
          { commentId: idA, expectedVersion: 1, body: 'x' },
          user(U.member),
          b,
        )
      ).code,
    ).toBe('not_found');

    const itemId = await item(a);
    const own = await comment(a, itemId, 'Anson says', anson);
    const edited = await must<{ version: number }>(
      'comment.edit',
      { commentId: own, expectedVersion: 1, body: 'Anson corrects' },
      a,
      anson,
    );
    expect(edited.version).toBe(2);
    expect(
      (await codeOf('comment.edit', { commentId: idA, expectedVersion: 1, body: 'x' }, anson, a))
        .code,
    ).toBe('forbidden');
    const humans = await comment(a, itemId, 'Human');
    expect(
      (await codeOf('comment.edit', { commentId: humans, expectedVersion: 1, body: 'x' }, anson, a))
        .code,
    ).toBe('forbidden');
  });
});

describe('comment.archive', () => {
  it('lets the author, an owner and an admin archive; the comment stays', async () => {
    const t = await team();
    const itemId = await item(t);
    const boardBefore = await boardVersion(t.key);
    for (const who of [user(U.member), user(U.owner), admin]) {
      const id = await comment(t, itemId, `By ${who.type}`);
      clock.set(new Date('2026-12-22T13:00:00.000Z'));
      const v = await must<{ version: number }>(
        'comment.archive',
        { commentId: id, expectedVersion: 1 },
        t,
        who,
      );
      expect(v.version).toBe(2);
      const row = await commentRow(id);
      expect(row.archived_at?.toISOString()).toBe('2026-12-22T13:00:00.000Z');
      expect(row.body).toMatch(/^By /);
    }
    const evs = await boardEvents(t.id, 'comment.archived');
    expect(evs).toHaveLength(3);
    expect(evs[0]).toMatchObject({
      entity_type: 'comment',
      item_id: itemId,
      entity_version: 2,
      undoable: true,
    });
    expect(evs[0]?.payload).toEqual({ before: { archived: false }, after: { archived: true } });
    expect(
      await scalar<number>('select count(*)::int as v from comments where board_id = $1', [t.id]),
    ).toBe(3);
    expect(await boardVersion(t.key)).toBe(boardBefore);
  });

  it('refuses another member, a viewer and Anson; a stranger sees not_found', async () => {
    const t = await team();
    const id = await comment(t, await item(t), 'Keep');
    const input = { commentId: id, expectedVersion: 1 };
    expect((await codeOf('comment.archive', input, user(U.member2), t)).code).toBe('forbidden');
    expect((await codeOf('comment.archive', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('comment.archive', input, anson, t)).code).toBe('forbidden');
    expect((await codeOf('comment.archive', input, system, t)).code).toBe('forbidden');
    expect((await codeOf('comment.archive', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await commentRow(id)).archived_at).toBeNull();
  });

  it('answers version_conflict, invalid_state for a removed comment and not_found across boards', async () => {
    const a = await team();
    const b = await team();
    const id = await comment(a, await item(a), 'Once');
    const stale = failure(
      await exec('comment.archive', { commentId: id, expectedVersion: 5 }, user(U.member), a.key),
    );
    expect(stale.code).toBe('version_conflict');
    expect(stale.current).toMatchObject({ id, version: 1, archived: false });
    expect(
      (await codeOf('comment.archive', { commentId: id, expectedVersion: 1 }, user(U.owner), b))
        .code,
    ).toBe('not_found');

    await must('comment.archive', { commentId: id, expectedVersion: 1 }, a);
    expect(
      (await codeOf('comment.archive', { commentId: id, expectedVersion: 2 }, user(U.member), a))
        .code,
    ).toBe('invalid_state');
  });

  it('never deletes a comment: the runtime role has no DELETE', async () => {
    const t = await team();
    const id = await comment(t, await item(t), 'Permanent');
    await expect(db.app.query('delete from comments where id = $1', [id])).rejects.toThrow(
      /permission denied/,
    );
    expect(await commentRow(id)).toMatchObject({ body: 'Permanent' });
  });
});

describe('sprint.create', () => {
  it('names the sprint "Sprint N" from the counter, records the event and leaves the board version', async () => {
    const t = await team();
    const boardBefore = await boardVersion(t.key);
    const one = await createSprint(t, { startDate: '2026-12-21' });
    expect(one).toMatchObject({ number: 1, name: 'Sprint 1', version: 1 });
    const two = await createSprint(t, {
      name: '  Named  ',
      goal: 'Ship it',
      startDate: '2027-01-04',
    });
    expect(two).toMatchObject({ number: 2, name: 'Named' });
    expect(await createSprint(t, { startDate: '2027-02-01' })).toMatchObject({
      number: 3,
      name: 'Sprint 3',
    });

    expect(await sprintRow(two.sprintId)).toMatchObject({
      number: 2,
      name: 'Named',
      goal: 'Ship it',
      state: 'planned',
      notes: '',
      version: 1,
    });
    expect(
      await scalar<number>('select next_sprint_number as v from board_state where board_id = $1', [
        t.id,
      ]),
    ).toBe(4);
    expect(await boardVersion(t.key)).toBe(boardBefore);

    const evs = await boardEvents(t.id, 'sprint.created');
    expect(evs).toHaveLength(3);
    expect(evs[1]).toMatchObject({
      entity_type: 'sprint',
      entity_id: two.sprintId,
      sprint_id: two.sprintId,
      item_id: null,
      entity_version: 1,
      undoable: true,
    });
    expect(evs[1]?.payload).toEqual({
      after: {
        number: 2,
        name: 'Named',
        goal: 'Ship it',
        state: 'planned',
        startDate: '2027-01-04',
        endDate: '2027-01-15',
      },
    });
  });

  it('keeps counting after a sprint is archived: numbers are never reused', async () => {
    const t = await team();
    const first = await createSprint(t, { startDate: '2026-12-21' });
    await db.owner.query('update sprints set archived_at = now() where id = $1', [first.sprintId]);
    expect(await createSprint(t, { startDate: '2026-12-21' })).toMatchObject({
      number: 2,
      name: 'Sprint 2',
    });
  });

  it('a failed create does not use up a number', async () => {
    const t = await team();
    await createSprint(t, { startDate: '2026-12-21' });
    expect(
      (await codeOf('sprint.create', { startDate: '2026-12-28' }, user(U.member), t)).code,
    ).toBe('validation_failed');
    expect(await createSprint(t, { startDate: '2027-01-04' })).toMatchObject({ number: 2 });
  });

  it('checks the role: viewer forbidden, stranger not_found, system forbidden; Anson and admin may', async () => {
    const t = await team();
    const input = { startDate: '2026-12-21' };
    expect((await codeOf('sprint.create', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('sprint.create', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await codeOf('sprint.create', input, system, t)).code).toBe('forbidden');
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(0);
    await createSprint(t, input, anson);
    const [ev] = await boardEvents(t.id, 'sprint.created');
    expect(ev).toMatchObject({ actor_type: 'anson', actor_id: ANSON_USER_ID });
    await createSprint(t, { startDate: '2027-01-04' }, admin);
    await createSprint(t, { startDate: '2027-02-01' }, user(U.owner));
  });

  it('limits the goal to 300 characters and refuses control characters', async () => {
    const t = await team();
    expect(
      await codeOf(
        'sprint.create',
        { startDate: '2026-12-21', goal: 'x'.repeat(301) },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['goal'] });
    expect(
      await codeOf(
        'sprint.create',
        { startDate: '2026-12-21', goal: 'a\u0000b' },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['goal'] });
    const ok = await createSprint(t, { startDate: '2026-12-21', goal: 'x'.repeat(300) });
    expect((await sprintRow(ok.sprintId)).goal).toHaveLength(300);
  });

  it('bounds an explicit sprint to 90 days and the dates to the years 2000 to 2999', async () => {
    const t = await team();
    const create = (startDate: string, endDate?: string) =>
      codeOf(
        'sprint.create',
        endDate === undefined ? { startDate } : { startDate, endDate },
        user(U.member),
        t,
      );
    expect(await create('2027-01-01', '2027-04-02')).toEqual({
      code: 'validation_failed',
      fields: ['endDate'],
    });
    expect(await create('0100-01-01', '9999-12-31')).toEqual({
      code: 'validation_failed',
      fields: ['startDate', 'endDate'],
    });
    expect(await create('1999-12-20', '1999-12-31')).toEqual({
      code: 'validation_failed',
      fields: ['startDate', 'endDate'],
    });
    // 90 days, first and last day counted.
    expect(await createSprint(t, { startDate: '2027-01-01', endDate: '2027-03-31' })).toMatchObject(
      {
        endDate: '2027-03-31',
      },
    );
    expect(
      await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
    ).toBe(1);
  });

  it('refuses a default end date that would leave the supported years, with a clear field', async () => {
    const t = await team();
    expect(await codeOf('sprint.create', { startDate: '2999-12-25' }, user(U.member), t)).toEqual({
      code: 'validation_failed',
      fields: ['startDate'],
    });
    expect(await codeOf('sprint.create', { startDate: '9999-12-25' }, user(U.member), t)).toEqual({
      code: 'validation_failed',
      fields: ['startDate'],
    });
    // The last start whose default end (a Friday, 2999-12-31 is a Tuesday) still fits.
    expect(await createSprint(t, { startDate: '2999-12-16' })).toMatchObject({
      endDate: '2999-12-27',
    });
    expect(
      await scalar<number>('select next_sprint_number as v from board_state where board_id = $1', [
        t.id,
      ]),
    ).toBe(2);
  });

  it('refuses an end before the start and bad dates', async () => {
    const t = await team();
    expect(
      await codeOf(
        'sprint.create',
        { startDate: '2027-01-10', endDate: '2027-01-09' },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['endDate'] });
    expect(
      await codeOf(
        'sprint.create',
        { startDate: '2027-02-30', endDate: '2027-03-09' },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['startDate'] });
    // A one-day sprint is fine.
    expect(await createSprint(t, { startDate: '2027-01-10', endDate: '2027-01-10' })).toMatchObject(
      {
        endDate: '2027-01-10',
      },
    );
  });

  describe('overlap', () => {
    const OVERLAP = { code: 'validation_failed', fields: ['startDate'] };

    it('rejects any overlap with a planned sprint, edges included, and allows the days around it', async () => {
      const t = await team();
      await createSprint(t, { startDate: '2027-01-04', endDate: '2027-01-15' });
      const clash: [string, string][] = [
        ['2026-12-28', '2027-01-04'], // ends on the first day
        ['2027-01-15', '2027-01-29'], // starts on the last day
        ['2027-01-04', '2027-01-15'], // identical
        ['2027-01-06', '2027-01-08'], // inside
        ['2026-12-20', '2027-02-01'], // around it
        ['2027-01-10', '2027-01-25'], // partial, later
        ['2026-12-20', '2027-01-05'], // partial, earlier
      ];
      for (const [startDate, endDate] of clash) {
        expect({
          range: [startDate, endDate],
          ...(await codeOf('sprint.create', { startDate, endDate }, user(U.member), t)),
        }).toEqual({
          range: [startDate, endDate],
          ...OVERLAP,
        });
      }
      // Default end dates are checked too: Dec 28 + 14 days would end on Jan 8.
      expect(await codeOf('sprint.create', { startDate: '2026-12-28' }, user(U.member), t)).toEqual(
        OVERLAP,
      );
      expect(
        await createSprint(t, { startDate: '2026-12-21', endDate: '2027-01-03' }),
      ).toMatchObject({ endDate: '2027-01-03' });
      expect(
        await createSprint(t, { startDate: '2027-01-16', endDate: '2027-01-29' }),
      ).toMatchObject({ startDate: '2027-01-16' });
    });

    it('rejects an overlap with the active sprint', async () => {
      const t = await team();
      await insertSprint(t, 'active', '2027-01-04', '2027-01-15');
      expect(
        await codeOf(
          'sprint.create',
          { startDate: '2027-01-15', endDate: '2027-01-22' },
          user(U.member),
          t,
        ),
      ).toEqual(OVERLAP);
    });

    it('ignores completed and archived sprints', async () => {
      const t = await team();
      await insertSprint(t, 'completed', '2027-01-04', '2027-01-15');
      await insertSprint(t, 'planned', '2027-02-01', '2027-02-12', true);
      expect(
        await createSprint(t, { startDate: '2027-01-05', endDate: '2027-01-14' }),
      ).toMatchObject({ number: 3 });
      expect(
        await createSprint(t, { startDate: '2027-02-02', endDate: '2027-02-11' }),
      ).toMatchObject({ number: 4 });
    });

    it('does not compare against sprints of another board', async () => {
      const a = await team();
      const b = await team();
      await createSprint(a, { startDate: '2027-01-04', endDate: '2027-01-15' });
      await createSprint(b, { startDate: '2027-01-04', endDate: '2027-01-15' });
    });

    it('lets exactly one of two parallel overlapping creates win', async () => {
      const t = await team();
      const results = await Promise.all(
        ['a', 'b', 'c'].map((name) =>
          exec(
            'sprint.create',
            { name, startDate: '2027-03-01', endDate: '2027-03-12' },
            user(U.member),
            t.key,
          ),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(
        await scalar<number>('select count(*)::int as v from sprints where board_id = $1', [t.id]),
      ).toBe(1);
    });
  });

  describe('default end date', () => {
    const create = async (t: Team, startDate: string) =>
      (await createSprint(t, { startDate })).endDate;

    it('adds the sprint length and ends on a working day (Monday to Friday, 14 days)', async () => {
      const t = await team();
      // Monday to the Friday of the second week.
      expect(await create(t, '2026-12-21')).toBe('2027-01-01');
      // Wednesday start: day 14 is a Tuesday.
      expect(await create(t, '2027-01-06')).toBe('2027-01-19');
      // Friday start: day 14 is a Thursday.
      expect(await create(t, '2027-01-22')).toBe('2027-02-04');
      // Saturday start: day 14 is a Friday.
      expect(await create(t, '2027-02-13')).toBe('2027-02-26');
      // Sunday start: day 14 is a Saturday, rolls back to Friday.
      expect(await create(t, '2027-02-28')).toBe('2027-03-12');
    });

    it('rolls a weekend end back over the weekend and across month and year edges', async () => {
      const t = await team();
      expect(await create(t, '2027-01-04')).toBe('2027-01-15');
      // A leap day end: Monday 2028-02-14 + 14 days = Sunday 02-27 -> Friday 02-25.
      expect(await create(t, '2028-02-14')).toBe('2028-02-25');
      // Crosses the leap day: Monday 2028-02-28 + 14 days = Sunday 03-12 -> Friday 03-10.
      expect(await create(t, '2028-02-28')).toBe('2028-03-10');
      expect(await create(await team(), '2028-02-21')).toBe('2028-03-03');
    });

    it('uses the board sprint length and working days', async () => {
      const week = await team({ sprintLengthDays: 7 });
      expect(await create(week, '2026-12-21')).toBe('2026-12-25');
      expect(await create(week, '2026-12-30')).toBe('2027-01-05');
      const triple = await team({ sprintLengthDays: 21 });
      expect(await create(triple, '2026-12-21')).toBe('2027-01-08');
      const month = await team({ sprintLengthDays: 28 });
      expect(await create(month, '2026-12-21')).toBe('2027-01-15');
      // A Sunday to Thursday week: Monday start, 14 days ends on Sunday, a working day.
      const gulf = await team({ workingDays: [7, 1, 2, 3, 4] });
      expect(await create(gulf, '2026-12-21')).toBe('2027-01-03');
      // Monday to Thursday: the raw end (a Sunday) rolls back to Thursday.
      const four = await team({ workingDays: [1, 2, 3, 4] });
      expect(await create(four, '2026-12-21')).toBe('2026-12-31');
    });

    it('is the same plain date in every time zone, whatever the instant the command runs at', async () => {
      const zones = [
        'Pacific/Kiritimati',
        'Pacific/Pago_Pago',
        'America/Los_Angeles',
        'Asia/Kolkata',
        'UTC',
      ];
      // Instants just before and after UTC midnight on a Sunday and a Monday, and around a DST change.
      const instants = [
        '2026-12-20T23:59:59.000Z',
        '2026-12-21T00:00:01.000Z',
        '2027-03-14T09:59:59.000Z',
        '2027-03-28T00:59:59.000Z',
      ];
      for (const timezone of zones) {
        for (const instant of instants) {
          const t = await team({ timezone });
          clock.set(new Date(instant));
          expect({ timezone, instant, end: await create(t, '2027-03-08') }).toEqual({
            timezone,
            instant,
            end: '2027-03-19',
          });
          // A start that falls on the spring DST change (US) and the European one.
          expect(await create(t, '2027-03-22')).toBe('2027-04-02');
          expect(await create(t, '2027-04-05')).toBe('2027-04-16');
        }
      }
    });

    it('uses the board settings of the moment: board.update changes only future sprints', async () => {
      const t = await team();
      const first = await createSprint(t, { startDate: '2026-12-21' });
      expect(first.endDate).toBe('2027-01-01');
      await must(
        'board.update',
        {
          expectedVersion: await boardVersion(t.key),
          sprintLengthDays: 7,
          workingDays: [1, 2, 3, 4],
        },
        t,
        user(U.owner),
      );
      expect((await sprintRow(first.sprintId)).end_date).toBe('2027-01-01');
      expect(await create(t, '2027-01-04')).toBe('2027-01-07');
    });

    it('keeps an explicit end date as given, even on a weekend', async () => {
      const t = await team();
      expect(
        (await createSprint(t, { startDate: '2026-12-21', endDate: '2027-01-03' })).endDate,
      ).toBe('2027-01-03');
    });
  });
});

describe('sprint.update', () => {
  it('edits the goal, name and notes of a planned sprint, bumping the version by 1', async () => {
    const t = await team();
    const s = await createSprint(t, { startDate: '2027-01-04' });
    const boardBefore = await boardVersion(t.key);
    const v = await must<{ sprintId: string; version: number }>(
      'sprint.update',
      { sprintId: s.sprintId, expectedVersion: 1, goal: 'Land the planning view', name: ' Alpha ' },
      t,
    );
    expect(v).toEqual({ sprintId: s.sprintId, version: 2 });
    expect(await sprintRow(s.sprintId)).toMatchObject({
      goal: 'Land the planning view',
      name: 'Alpha',
      version: 2,
    });
    await must('sprint.update', { sprintId: s.sprintId, expectedVersion: 2, notes: 'Notes' }, t);

    const evs = await boardEvents(t.id, 'sprint.updated');
    expect(evs).toHaveLength(2);
    expect(evs[0]).toMatchObject({
      entity_type: 'sprint',
      entity_id: s.sprintId,
      sprint_id: s.sprintId,
      entity_version: 2,
      undoable: true,
    });
    expect(evs[0]?.payload).toEqual({
      before: { name: 'Sprint 1', goal: '' },
      after: { name: 'Alpha', goal: 'Land the planning view' },
      extra: { fields: ['name', 'goal'] },
    });
    expect(evs[1]?.payload).toEqual({
      before: { notes: '' },
      after: { notes: 'Notes' },
      extra: { fields: ['notes'] },
    });
    expect(await boardVersion(t.key)).toBe(boardBefore);
  });

  it('answers version_conflict with the current sprint for a stale version', async () => {
    const t = await team();
    const s = await createSprint(t, { startDate: '2027-01-04' });
    await must('sprint.update', { sprintId: s.sprintId, expectedVersion: 1, goal: 'One' }, t);
    const res = failure(
      await exec(
        'sprint.update',
        { sprintId: s.sprintId, expectedVersion: 1, goal: 'Two' },
        user(U.member),
        t.key,
      ),
    );
    expect(res.code).toBe('version_conflict');
    expect(res.current).toMatchObject({
      id: s.sprintId,
      goal: 'One',
      version: 2,
      state: 'planned',
    });
    expect((await sprintRow(s.sprintId)).goal).toBe('One');
  });

  it('limits the goal to 300 characters, allows clearing it and ignores unchanged values', async () => {
    const t = await team();
    const s = await createSprint(t, { startDate: '2027-01-04', goal: 'Start' });
    expect(
      await codeOf(
        'sprint.update',
        { sprintId: s.sprintId, expectedVersion: 1, goal: 'x'.repeat(301) },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['goal'] });
    expect(
      (
        await codeOf(
          'sprint.update',
          { sprintId: s.sprintId, expectedVersion: 1 },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('validation_failed');
    const events = await eventCount(t.id);
    expect(
      await must('sprint.update', { sprintId: s.sprintId, expectedVersion: 1, goal: 'Start' }, t),
    ).toEqual({ sprintId: s.sprintId, version: 1 });
    expect(await eventCount(t.id)).toBe(events);
    expect((await sprintRow(s.sprintId)).version).toBe(1);
    await must('sprint.update', { sprintId: s.sprintId, expectedVersion: 1, goal: '' }, t);
    expect((await sprintRow(s.sprintId)).goal).toBe('');
    await must(
      'sprint.update',
      { sprintId: s.sprintId, expectedVersion: 2, goal: 'y'.repeat(300) },
      t,
    );
  });

  it('keeps the goal editable on an active sprint, and the dates too', async () => {
    const t = await team();
    const id = await insertSprint(t, 'active', '2027-01-04', '2027-01-15');
    await must('sprint.update', { sprintId: id, expectedVersion: 1, goal: 'Mid-sprint pivot' }, t);
    await must(
      'sprint.update',
      { sprintId: id, expectedVersion: 2, endDate: '2027-01-14', startDate: '2027-01-05' },
      t,
    );
    expect(await sprintRow(id)).toMatchObject({
      goal: 'Mid-sprint pivot',
      start_date: '2027-01-05',
      end_date: '2027-01-14',
      state: 'active',
      version: 3,
    });
  });

  it('freezes a completed sprint except for its notes', async () => {
    const t = await team();
    const id = await insertSprint(t, 'completed', '2027-01-04', '2027-01-15');
    for (const change of [
      { goal: 'Late' },
      { name: 'Late' },
      { endDate: '2027-01-16' },
      { startDate: '2027-01-03' },
      { goal: 'Late', notes: 'ok' },
    ]) {
      expect(
        (
          await codeOf(
            'sprint.update',
            { sprintId: id, expectedVersion: 1, ...change },
            user(U.member),
            t,
          )
        ).code,
      ).toBe('invalid_state');
    }
    await must('sprint.update', { sprintId: id, expectedVersion: 1, notes: 'Retro notes' }, t);
    expect(await sprintRow(id)).toMatchObject({
      notes: 'Retro notes',
      state: 'completed',
      version: 2,
    });
    // A stale version still wins over the state check.
    expect(
      (
        await codeOf(
          'sprint.update',
          { sprintId: id, expectedVersion: 1, goal: 'x' },
          user(U.member),
          t,
        )
      ).code,
    ).toBe('version_conflict');
  });

  it('checks the overlap of changed dates, excluding the sprint itself, completed and archived ones', async () => {
    const t = await team();
    const a = await createSprint(t, { startDate: '2027-01-04', endDate: '2027-01-15' });
    const b = await createSprint(t, { startDate: '2027-01-18', endDate: '2027-01-29' });
    await insertSprint(t, 'completed', '2027-02-01', '2027-02-12');
    await insertSprint(t, 'planned', '2027-03-01', '2027-03-12', true);
    const clash = { code: 'validation_failed', fields: ['startDate'] };

    // Stretching A over B's first day, by one day (touching), is a clash.
    expect(
      await codeOf(
        'sprint.update',
        { sprintId: a.sprintId, expectedVersion: 1, endDate: '2027-01-18' },
        user(U.member),
        t,
      ),
    ).toEqual(clash);
    expect(
      await codeOf(
        'sprint.update',
        { sprintId: b.sprintId, expectedVersion: 1, startDate: '2027-01-15' },
        user(U.member),
        t,
      ),
    ).toEqual(clash);
    // The day between them is fine, and so is moving A inside its own old range.
    await must(
      'sprint.update',
      { sprintId: a.sprintId, expectedVersion: 1, endDate: '2027-01-17' },
      t,
    );
    await must(
      'sprint.update',
      { sprintId: a.sprintId, expectedVersion: 2, startDate: '2027-01-05' },
      t,
    );
    // Over the completed and the archived sprint: allowed.
    await must(
      'sprint.update',
      { sprintId: b.sprintId, expectedVersion: 1, endDate: '2027-03-10' },
      t,
    );
    expect((await sprintRow(b.sprintId)).end_date).toBe('2027-03-10');
    // End before start.
    expect(
      await codeOf(
        'sprint.update',
        { sprintId: a.sprintId, expectedVersion: 3, endDate: '2027-01-01' },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['endDate'] });
    expect(
      await codeOf(
        'sprint.update',
        { sprintId: a.sprintId, expectedVersion: 3, startDate: '2027-01-18' },
        user(U.member),
        t,
      ),
    ).toEqual({ code: 'validation_failed', fields: ['endDate'] });
  });

  it('applies the same bounds to changed dates: 90 days and the years 2000 to 2999', async () => {
    const t = await team();
    const s = await createSprint(t, { startDate: '2027-01-04', endDate: '2027-01-15' });
    const change = (version: number, c: Record<string, string>) =>
      codeOf(
        'sprint.update',
        { sprintId: s.sprintId, expectedVersion: version, ...c },
        user(U.member),
        t,
      );
    expect(await change(1, { endDate: '2027-04-05' })).toEqual({
      code: 'validation_failed',
      fields: ['endDate'],
    });
    expect(await change(1, { startDate: '2026-10-01' })).toEqual({
      code: 'validation_failed',
      fields: ['endDate'],
    });
    expect(await change(1, { endDate: '3000-01-01' })).toEqual({
      code: 'validation_failed',
      fields: ['endDate'],
    });
    expect(await change(1, { startDate: '1999-12-31' })).toEqual({
      code: 'validation_failed',
      fields: ['startDate'],
    });
    await must(
      'sprint.update',
      { sprintId: s.sprintId, expectedVersion: 1, endDate: '2027-04-03' },
      t,
    );
    expect(await sprintRow(s.sprintId)).toMatchObject({ end_date: '2027-04-03', version: 2 });
  });

  it('does not block a rename because of an older overlap', async () => {
    const t = await team();
    const a = await insertSprint(t, 'planned', '2027-01-04', '2027-01-15');
    await insertSprint(t, 'planned', '2027-01-10', '2027-01-20');
    await must('sprint.update', { sprintId: a, expectedVersion: 1, name: 'Renamed' }, t);
    // The same dates sent again are not a change either.
    await must('sprint.update', { sprintId: a, expectedVersion: 2, startDate: '2027-01-04' }, t);
    expect((await sprintRow(a)).version).toBe(2);
  });

  it('checks the role and the ids: viewer forbidden, archived, foreign and unknown sprints not_found', async () => {
    const a = await team();
    const b = await team();
    const s = await createSprint(a, { startDate: '2027-01-04' });
    const input = { sprintId: s.sprintId, expectedVersion: 1, goal: 'x' };
    expect((await codeOf('sprint.update', input, user(U.viewer), a)).code).toBe('forbidden');
    expect((await codeOf('sprint.update', input, user(U.stranger), a)).code).toBe('not_found');
    expect((await codeOf('sprint.update', input, system, a)).code).toBe('forbidden');
    expect((await codeOf('sprint.update', input, user(U.member), b)).code).toBe('not_found');
    expect(
      (await codeOf('sprint.update', { ...input, sprintId: randomUUID() }, user(U.member), a)).code,
    ).toBe('not_found');
    const archived = await insertSprint(a, 'planned', '2027-05-03', '2027-05-14', true);
    expect(
      (await codeOf('sprint.update', { ...input, sprintId: archived }, user(U.member), a)).code,
    ).toBe('not_found');
    await must('sprint.update', input, a, anson);
    const [ev] = await boardEvents(a.id, 'sprint.updated');
    expect(ev).toMatchObject({ actor_type: 'anson', actor_id: ANSON_USER_ID });
    await must('sprint.update', { ...input, expectedVersion: 2, goal: 'y' }, a, admin);
  });
});

describe('sprint.setCapacity', () => {
  // 2027-01-04 (Monday) to 2027-01-15 (Friday): 10 working days on a Monday to Friday board.
  async function sprintWithTeam(options: TeamOptions = {}) {
    const t = await team(options);
    const s = await createSprint(t, { startDate: '2027-01-04', endDate: '2027-01-15' });
    return { t, s };
  }
  interface CapRow {
    days_off: string;
    focus_factor: string;
    updated_at: Date;
  }
  const capRow = (sprintId: string, userId: string) =>
    rows<CapRow>(
      'select days_off::text, focus_factor::text, updated_at from sprint_capacity where sprint_id = $1 and user_id = $2',
      [sprintId, userId],
    ).then((r) => r[0]);

  it('stores the capacity, reports available and capacity days and writes the event', async () => {
    const { t, s } = await sprintWithTeam();
    const boardBefore = await boardVersion(t.key);
    const v = await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 1.5, focusFactor: 0.7 },
      t,
    );
    expect(v).toEqual({
      sprintId: s.sprintId,
      userId: U.member2,
      daysOff: 1.5,
      focusFactor: 0.7,
      availableDays: 8.5,
      capacityDays: 5.95,
    });
    expect(await capRow(s.sprintId, U.member2)).toMatchObject({
      days_off: '1.5',
      focus_factor: '0.70',
    });
    expect(await boardVersion(t.key)).toBe(boardBefore);
    expect((await sprintRow(s.sprintId)).version).toBe(1);

    const [ev] = await boardEvents(t.id, 'sprint.capacitySet');
    expect(ev).toMatchObject({
      entity_type: 'sprint',
      entity_id: s.sprintId,
      sprint_id: s.sprintId,
      entity_version: 1,
      undoable: true,
      actor_id: U.member,
    });
    expect(ev?.payload).toEqual({
      before: { daysOff: 0, focusFactor: 0.8 },
      after: { daysOff: 1.5, focusFactor: 0.7 },
      extra: { userId: U.member2, created: true },
    });

    // Changing it again keeps the earlier values in `before`.
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 2, focusFactor: 1 },
      t,
      user(U.owner),
    );
    const second = (await boardEvents(t.id, 'sprint.capacitySet'))[1];
    expect(second?.payload).toEqual({
      before: { daysOff: 1.5, focusFactor: 0.7 },
      after: { daysOff: 2, focusFactor: 1 },
      extra: { userId: U.member2 },
    });
    expect(await capRow(s.sprintId, U.member2)).toMatchObject({
      days_off: '2.0',
      focus_factor: '1.00',
    });
  });

  it('uses 0.8 as the stored default focus factor and treats the same values as a no-op', async () => {
    const { t, s } = await sprintWithTeam();
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 0, focusFactor: 0.8 },
      t,
    );
    expect(await capRow(s.sprintId, U.member)).toMatchObject({
      days_off: '0.0',
      focus_factor: '0.80',
    });
    const events = await eventCount(t.id);
    const again = await must<{ capacityDays: number }>(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 0, focusFactor: 0.8 },
      t,
    );
    expect(again.capacityDays).toBe(8);
    expect(await eventCount(t.id)).toBe(events);
    // The column default of a row written without a focus factor is 0.8 as well.
    await db.owner.query(
      'insert into sprint_capacity (board_id, sprint_id, user_id) values ($1, $2, $3)',
      [t.id, s.sprintId, U.owner],
    );
    expect((await capRow(s.sprintId, U.owner))?.focus_factor).toBe('0.80');
  });

  it('bounds days off to 0.5 steps within the sprint working days', async () => {
    const { t, s } = await sprintWithTeam();
    const set = (daysOff: number, focusFactor = 0.8) =>
      codeOf(
        'sprint.setCapacity',
        { sprintId: s.sprintId, userId: U.member, daysOff, focusFactor },
        user(U.member),
        t,
      );
    for (const ok of [0, 0.5, 1, 9.5, 10]) {
      const v = await must<{ daysOff: number }>(
        'sprint.setCapacity',
        { sprintId: s.sprintId, userId: U.member, daysOff: ok, focusFactor: 0.8 },
        t,
      );
      expect(v.daysOff).toBe(ok);
    }
    for (const bad of [10.5, 11, 31]) {
      expect(await set(bad)).toEqual({ code: 'validation_failed', fields: ['daysOff'] });
    }
    for (const bad of [-0.5, 0.25, 0.75, 32]) {
      expect(await set(bad)).toEqual({ code: 'validation_failed', fields: ['daysOff'] });
    }
    expect((await capRow(s.sprintId, U.member))?.days_off).toBe('10.0');
  });

  it('counts the sprint working days of the board: a four-day week and a short sprint', async () => {
    const { t, s } = await sprintWithTeam({ workingDays: [1, 2, 3, 4] });
    const set = (sprintId: string, daysOff: number) =>
      codeOf(
        'sprint.setCapacity',
        { sprintId, userId: U.member, daysOff, focusFactor: 0.8 },
        user(U.member),
        t,
      );
    expect(await set(s.sprintId, 8.5)).toEqual({ code: 'validation_failed', fields: ['daysOff'] });
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 8, focusFactor: 0.8 },
      t,
    );
    // Saturday and Sunday only: no working day, so no days off.
    const weekend = await createSprint(t, { startDate: '2027-02-06', endDate: '2027-02-07' });
    expect(await set(weekend.sprintId, 0.5)).toEqual({
      code: 'validation_failed',
      fields: ['daysOff'],
    });
    await must(
      'sprint.setCapacity',
      { sprintId: weekend.sprintId, userId: U.member, daysOff: 0, focusFactor: 0.8 },
      t,
    );
  });

  it('bounds the focus factor to 0.1 to 1.0 with at most two decimals', async () => {
    const { t, s } = await sprintWithTeam();
    const set = (focusFactor: number) =>
      codeOf(
        'sprint.setCapacity',
        { sprintId: s.sprintId, userId: U.member, daysOff: 0, focusFactor },
        user(U.member),
        t,
      );
    for (const ok of [0.1, 0.35, 0.8, 1]) {
      const v = await must<{ focusFactor: number }>(
        'sprint.setCapacity',
        { sprintId: s.sprintId, userId: U.member, daysOff: 0, focusFactor: ok },
        t,
      );
      expect(v.focusFactor).toBe(ok);
    }
    for (const bad of [0, 0.09, 1.01, 2, -0.5, 0.333]) {
      expect(await set(bad)).toEqual({ code: 'validation_failed', fields: ['focusFactor'] });
    }
    expect((await capRow(s.sprintId, U.member))?.focus_factor).toBe('1.00');
  });

  it('accepts only live owners and members as the person: not a viewer, Anson or a stranger', async () => {
    const { t, s } = await sprintWithTeam();
    await db.owner.query(
      `insert into board_members (board_id, user_id, role, added_by, removed_at)
       values ($1, $2, 'member', $3, now())`,
      [t.id, U.gone, U.owner],
    );
    await addMember(t.id, U.inactive, 'member');
    const target = (userId: string) =>
      codeOf(
        'sprint.setCapacity',
        { sprintId: s.sprintId, userId, daysOff: 0, focusFactor: 0.8 },
        user(U.member),
        t,
      );
    for (const userId of [U.viewer, ANSON_USER_ID, U.stranger, U.gone, U.inactive, randomUUID()]) {
      expect({ userId, ...(await target(userId)) }).toEqual({
        userId,
        code: 'validation_failed',
        fields: ['userId'],
      });
    }
    // An admin who is not a member of this board is no one to plan for either.
    expect(await target(U.admin)).toEqual({ code: 'validation_failed', fields: ['userId'] });
    expect(
      await scalar<number>('select count(*)::int as v from sprint_capacity where sprint_id = $1', [
        s.sprintId,
      ]),
    ).toBe(0);
    // Owners and members are fine, whoever asks.
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.owner, daysOff: 1, focusFactor: 0.6 },
      t,
    );
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 1, focusFactor: 0.6 },
      t,
      admin,
    );
  });

  it('checks the role and the sprint: viewer forbidden, foreign, archived, completed', async () => {
    const { t, s } = await sprintWithTeam();
    const other = await team();
    const input = { sprintId: s.sprintId, userId: U.member, daysOff: 1, focusFactor: 0.8 };
    expect((await codeOf('sprint.setCapacity', input, user(U.viewer), t)).code).toBe('forbidden');
    expect((await codeOf('sprint.setCapacity', input, user(U.stranger), t)).code).toBe('not_found');
    expect((await codeOf('sprint.setCapacity', input, system, t)).code).toBe('forbidden');
    expect((await codeOf('sprint.setCapacity', input, user(U.member), other)).code).toBe(
      'not_found',
    );
    expect(
      (await codeOf('sprint.setCapacity', { ...input, sprintId: randomUUID() }, user(U.member), t))
        .code,
    ).toBe('not_found');
    const archived = await insertSprint(t, 'planned', '2027-05-03', '2027-05-14', true);
    expect(
      (await codeOf('sprint.setCapacity', { ...input, sprintId: archived }, user(U.member), t))
        .code,
    ).toBe('not_found');
    const done = await insertSprint(t, 'completed', '2027-06-07', '2027-06-18');
    expect(
      (await codeOf('sprint.setCapacity', { ...input, sprintId: done }, user(U.member), t)).code,
    ).toBe('invalid_state');
    const active = await insertSprint(t, 'active', '2027-07-05', '2027-07-16');
    await must('sprint.setCapacity', { ...input, sprintId: active }, t);
    expect(await capRow(archived, U.member)).toBeUndefined();
  });

  it('lets Anson set capacity and records it as Anson', async () => {
    const { t, s } = await sprintWithTeam();
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 2, focusFactor: 0.9 },
      t,
      anson,
    );
    const [ev] = await boardEvents(t.id, 'sprint.capacitySet');
    expect(ev).toMatchObject({ actor_type: 'anson', actor_id: ANSON_USER_ID });
  });

  it('keeps the capacity of each person and sprint apart', async () => {
    const { t, s } = await sprintWithTeam();
    const s2 = await createSprint(t, { startDate: '2027-01-18', endDate: '2027-01-29' });
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member, daysOff: 1, focusFactor: 0.5 },
      t,
    );
    await must(
      'sprint.setCapacity',
      { sprintId: s2.sprintId, userId: U.member, daysOff: 3, focusFactor: 0.9 },
      t,
    );
    await must(
      'sprint.setCapacity',
      { sprintId: s.sprintId, userId: U.member2, daysOff: 2, focusFactor: 0.6 },
      t,
    );
    expect(await capRow(s.sprintId, U.member)).toMatchObject({
      days_off: '1.0',
      focus_factor: '0.50',
    });
    expect(await capRow(s2.sprintId, U.member)).toMatchObject({
      days_off: '3.0',
      focus_factor: '0.90',
    });
    expect(await capRow(s.sprintId, U.member2)).toMatchObject({
      days_off: '2.0',
      focus_factor: '0.60',
    });
  });
});
