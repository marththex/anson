import { randomUUID } from 'node:crypto';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { INTERNAL_UNDO_COMMANDS } from '../../src/server/commands/undo-commands';
import { BOARD_WRITERS, ROUTE_REGISTRY, routeKey } from '../../src/server/api/registry';
import { systemClock } from '../../src/shared/clock';
import { commandError } from '../../src/shared/errors';
import { err, ok } from '../../src/shared/result';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { ensureRun, seedProposal } from '../support/proposals';
import type { TestDb } from '../support/db';
import {
  addUser,
  boardDigest,
  call,
  comparable,
  errorOf,
  makeApi,
  newBoardInput,
  signIn,
} from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';

// A module-boundary spy: the real pipeline runs unless a test overrides one call.
jest.mock('../../src/server/commands/pipeline', () => {
  const actual = jest.requireActual<typeof import('../../src/server/commands/pipeline')>(
    '../../src/server/commands/pipeline',
  );
  return { ...actual, executeCommand: jest.fn(actual.executeCommand) };
});
const executeSpy = executeCommand as unknown as jest.Mock;

const U = {
  admin: '14000000-0000-4000-8000-000000000001',
  owner: '14000000-0000-4000-8000-000000000002',
  member: '14000000-0000-4000-8000-000000000003',
  viewer: '14000000-0000-4000-8000-000000000004',
  stranger: '14000000-0000-4000-8000-000000000005',
  joiner: '14000000-0000-4000-8000-000000000006',
};
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';

let db: TestDb;
let api: ApiHarness;
let admin: Session;
let owner: Session;
let member: Session;
let viewer: Session;
let stranger: Session;
let boardCounter = 0;

beforeAll(async () => {
  db = await createTestDb();
  await addUser(db, U.admin, 'admin14', 'admin');
  await addUser(db, U.owner, 'owner14');
  await addUser(db, U.member, 'member14');
  await addUser(db, U.viewer, 'viewer14');
  await addUser(db, U.stranger, 'stranger14');
  await addUser(db, U.joiner, 'joiner14');
  api = makeApi(db);
  await api.app.ready();
  admin = await signIn(db, U.admin);
  owner = await signIn(db, U.owner);
  member = await signIn(db, U.member);
  viewer = await signIn(db, U.viewer);
  stranger = await signIn(db, U.stranger);
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

beforeEach(() => {
  executeSpy.mockClear();
});

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(api.app, s, 'POST', url, body);
const command = (s: Session | undefined, key: string, name: string, input: unknown): Promise<Res> =>
  post(s, `/api/boards/${key}/commands/${name}`, { input });

interface Team {
  key: string;
  id: string;
}

/** A board made over HTTP by the owner, with the member and the viewer added. */
async function team(): Promise<Team> {
  boardCounter += 1;
  const key = `AC${boardCounter}`;
  const created = await post(owner, '/api/boards', { input: newBoardInput(key) });
  expect(created.statusCode).toBe(201);
  const { boardId } = created.json<{ value: { boardId: string } }>().value;
  await ansonMayDoAnything(db, boardId);
  for (const [userId, role] of [
    [U.member, 'member'],
    [U.viewer, 'viewer'],
  ] as const) {
    const added = await command(owner, key, 'member.add', { userId, role });
    expect(added.statusCode).toBe(200);
  }
  // The setup calls above are not what the tests count.
  executeSpy.mockClear();
  return { key, id: boardId };
}

const newItem = async (t: Team, title = 'First'): Promise<{ id: string; key: string }> => {
  const res = await command(member, t.key, 'item.create', { type: 'story', title });
  expect(res.statusCode).toBe(200);
  const value = res.json<{ value: { itemId: string; key: string } }>().value;
  return { id: value.itemId, key: value.key };
};

/** A pending proposal to retitle a new item, written straight into the table. */
const pendingProposal = async (t: Team): Promise<string> => {
  const item = await newItem(t, 'To retitle');
  return seedProposal(db, {
    boardId: t.id,
    command: 'item.update',
    input: { itemId: item.id, expectedVersion: 1, changes: { title: 'Retitled' } },
    actionTypes: ['edit_text'],
    decidingActionType: 'edit_text',
    itemId: item.id,
    baseVersion: 1,
    preview: [{ field: 'title', from: 'To retitle', to: 'Retitled' }],
  });
};

const keysOf = (res: Res): string[] =>
  res.json<{ items: { key: string }[] }>().items.map((b) => b.key);

describe('POST /api/boards', () => {
  it('runs board.create for any signed-in user and answers 201 with the pipeline outcome', async () => {
    const res = await post(stranger, '/api/boards', { input: newBoardInput('NEWB') });
    expect(res.statusCode).toBe(201);
    const body = res.json<{
      status: string;
      value: { boardId: string; key: string; version: number; columnIds: string[] };
      eventIds: number[];
    }>();
    expect(body.status).toBe('applied');
    expect(body.value).toMatchObject({ key: 'NEWB', version: 1 });
    expect(body.value.columnIds).toHaveLength(4);
    expect(body.eventIds.length).toBeGreaterThan(0);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect((executeSpy.mock.calls[0] as unknown[] | undefined)?.[0]).toBe('board.create');
    // The creator is its Owner and Anson is a member.
    const members = await get(stranger, '/api/boards/NEWB/members');
    const roles = members.json<{ items: { userId: string; role: string }[] }>().items;
    expect(roles.find((m) => m.userId === U.stranger)?.role).toBe('owner');
    expect(roles.find((m) => m.userId === ANSON_ID)?.role).toBe('member');
  });

  it('answers 409 key_taken without naming a constraint', async () => {
    await post(owner, '/api/boards', { input: newBoardInput('DUPK') });
    const res = await post(stranger, '/api/boards', { input: newBoardInput('DUPK') });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('key_taken');
    expect(res.body).not.toMatch(/boards_key|constraint|violates|SELECT|INSERT/i);
  });

  it('answers 422 with field paths for a bad input and creates nothing', async () => {
    const before = await boardDigest(db);
    const bad = await post(owner, '/api/boards', { input: { ...newBoardInput('BADX'), key: 'x' } });
    expect(bad.statusCode).toBe(422);
    expect(errorOf(bad).code).toBe('validation_failed');
    expect(errorOf(bad).fields?.map((f) => f.path)).toContain('key');
    for (const body of [undefined, {}, [], { input: newBoardInput('ENVX'), extra: 1 }]) {
      const res = await post(owner, '/api/boards', body);
      expect(res.statusCode).toBe(422);
      expect(errorOf(res).code).toBe('validation_failed');
    }
    expect(await boardDigest(db)).toEqual(before);
  });

  it('needs the CSRF token and a session', async () => {
    const noToken = await call(
      api.app,
      owner,
      'POST',
      '/api/boards',
      { input: {} },
      { csrf: false },
    );
    expect(noToken.statusCode).toBe(403);
    expect(errorOf(noToken).code).toBe('csrf_failed');
    const anonymous = await post(undefined, '/api/boards', { input: newBoardInput('ANON') });
    expect(anonymous.statusCode).toBe(401);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});

describe('GET /api/boards', () => {
  it('lists the boards the caller belongs to, never anyone else’s', async () => {
    const t = await team();
    const mine = await get(member, '/api/boards');
    expect(mine.statusCode).toBe(200);
    const body = mine.json<{
      items: { id: string; key: string; name: string; role: string; archived: boolean }[];
      nextCursor: string | null;
    }>();
    expect(body.nextCursor).toBeNull();
    expect(body.items.find((b) => b.key === t.key)).toMatchObject({
      id: t.id,
      name: `Board ${t.key}`,
      role: 'member',
      archived: false,
    });
    expect(keysOf(await get(viewer, '/api/boards'))).toContain(t.key);
    expect(keysOf(await get(stranger, '/api/boards'))).not.toContain(t.key);
    // An Admin who is not a member does not see it either, until ?all=1.
    expect(keysOf(await get(admin, '/api/boards'))).not.toContain(t.key);
    expect(keysOf(await get(admin, '/api/boards?all=1'))).toContain(t.key);
  });

  it('lets only an Admin pass ?all=1, which lists every board, archived ones included', async () => {
    const t = await team();
    const forbidden = await get(member, '/api/boards?all=1');
    expect(forbidden.statusCode).toBe(403);
    expect(errorOf(forbidden).code).toBe('forbidden');
    expect((await get(member, '/api/boards?all=2')).statusCode).toBe(422);
    // `?all=0` is the same as no flag.
    expect((await get(member, '/api/boards?all=0')).statusCode).toBe(200);

    const archived = await command(owner, t.key, 'board.archive', { expectedVersion: 1 });
    expect(archived.statusCode).toBe(200);
    expect(keysOf(await get(owner, '/api/boards'))).not.toContain(t.key);
    const all = await get(admin, '/api/boards?all=1');
    const entry = all
      .json<{
        items: { key: string; archived: boolean; role: string; membershipRole: unknown }[];
      }>()
      .items.find((b) => b.key === t.key);
    expect(entry).toMatchObject({ archived: true, role: 'owner', membershipRole: null });
  });
});

describe('GET /api/boards/:key and /members', () => {
  it('shows the board, its columns, the caller’s role, the sprint and Anson’s state', async () => {
    const t = await team();
    const res = await get(viewer, `/api/boards/${t.key}`);
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      board: { id: string; key: string; timezone: string; workingDays: number[]; version: number };
      columns: { id: string; name: string; statusGroup: string; wipLimit: number | null }[];
      role: string;
      membershipRole: string;
      sprint: unknown;
      anson: { userId: string; paused: boolean };
    }>();
    expect(body.board).toMatchObject({
      id: t.id,
      key: t.key,
      timezone: 'Europe/Berlin',
      workingDays: [1, 2, 3, 4, 5],
      version: 1,
    });
    // The autonomy mode belongs to the Owner-only autonomy route (design 5.2), not the board view.
    expect(body.board).not.toHaveProperty('autonomyMode');
    expect(res.body).not.toMatch(/autonomy/i);
    expect(body.columns.map((c) => [c.name, c.statusGroup, c.wipLimit])).toEqual([
      ['To Do', 'todo', null],
      ['In Progress', 'in_progress', 5],
      ['Review', 'review', 3],
      ['Done', 'done', null],
    ]);
    expect(body).toMatchObject({ role: 'viewer', membershipRole: 'viewer', sprint: null });
    expect(body.anson).toEqual({ userId: ANSON_ID, paused: false });
    const adminView = await get(admin, `/api/boards/${t.key}`);
    expect(adminView.json<{ role: string; membershipRole: unknown }>()).toMatchObject({
      role: 'owner',
      membershipRole: null,
    });
  });

  it('answers a non-member exactly like an unknown board', async () => {
    const t = await team();
    const hidden = await get(stranger, `/api/boards/${t.key}`);
    const missing = await get(stranger, '/api/boards/NOSUCH');
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    // The status, the whole body (minus the request id) and the headers (minus x-request-id, date
    // and content-length) are identical.
    expect(comparable(hidden)).toEqual(comparable(missing));
    // Odd keys are plain 404s, never a 500.
    for (const key of ['%00', 'a%20b', 'lower', 'X', 'TOOLONGKEY1']) {
      expect((await get(owner, `/api/boards/${key}`)).statusCode).toBe(404);
    }
    const members = await get(stranger, `/api/boards/${t.key}/members`);
    expect(members.statusCode).toBe(404);
    expect(comparable(members)).toEqual(
      comparable(await get(stranger, '/api/boards/NOSUCH/members')),
    );
  });

  it('lists members with roles, Anson last, and the capacity of the current sprint', async () => {
    const t = await team();
    const empty = await get(member, `/api/boards/${t.key}/members`);
    const first = empty.json<{
      items: { userId: string; kind: string; role: string; capacity: unknown }[];
      sprint: unknown;
    }>();
    expect(first.sprint).toBeNull();
    expect(first.items.map((m) => [m.userId, m.kind, m.role])).toEqual(
      expect.arrayContaining([
        [U.owner, 'human', 'owner'],
        [U.member, 'human', 'member'],
        [U.viewer, 'human', 'viewer'],
        [ANSON_ID, 'anson', 'member'],
      ]),
    );
    expect(first.items.at(-1)?.userId).toBe(ANSON_ID);
    expect(first.items.every((m) => m.capacity === null)).toBe(true);
    expect(JSON.stringify(first)).not.toContain('email');

    const sprint = await command(member, t.key, 'sprint.create', {
      startDate: '2027-03-01',
      endDate: '2027-03-12',
    });
    expect(sprint.statusCode).toBe(200);
    const sprintId = sprint.json<{ value: { sprintId: string } }>().value.sprintId;
    const cap = await command(member, t.key, 'sprint.setCapacity', {
      sprintId,
      userId: U.member,
      daysOff: 1.5,
      focusFactor: 0.7,
    });
    expect(cap.statusCode).toBe(200);
    const withCap = (await get(viewer, `/api/boards/${t.key}/members`)).json<{
      items: { userId: string; capacity: { daysOff: number; focusFactor: number } | null }[];
      sprint: { id: string; state: string };
    }>();
    expect(withCap.sprint).toMatchObject({ id: sprintId, state: 'planned' });
    expect(withCap.items.find((m) => m.userId === U.member)?.capacity).toEqual({
      daysOff: 1.5,
      focusFactor: 0.7,
    });
    expect(withCap.items.find((m) => m.userId === U.owner)?.capacity).toBeNull();
    // The board view carries the same sprint.
    const board = await get(viewer, `/api/boards/${t.key}`);
    expect(board.json<{ sprint: { id: string; startDate: string } }>().sprint).toMatchObject({
      id: sprintId,
      startDate: '2027-03-01',
    });
  });
});

describe('POST /api/boards/:key/commands/:name', () => {
  it('answers 200 applied with the value and the event ids', async () => {
    const t = await team();
    const res = await command(member, t.key, 'item.create', { type: 'story', title: 'Hello' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      status: string;
      value: { itemId: string; key: string; version: number };
      eventIds: number[];
    }>();
    expect(body.status).toBe('applied');
    expect(body.value.key).toBe(`${t.key}-1`);
    expect(body.eventIds).toHaveLength(1);
    expect(typeof body.eventIds[0]).toBe('number');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const [name, , ctx] = executeSpy.mock.calls[0] as [
      string,
      unknown,
      { actor: unknown; boardKey: string },
    ];
    expect(name).toBe('item.create');
    expect(ctx.boardKey).toBe(t.key);
    expect(ctx.actor).toEqual({ type: 'user', userId: U.member, instanceRole: 'user' });
  });

  it('answers 202 proposed when the pipeline proposes (Anson proposals arrive in Phase 3)', async () => {
    const t = await team();
    const proposalId = randomUUID();
    executeSpy.mockResolvedValueOnce(ok({ status: 'proposed', proposalId }));
    const res = await command(member, t.key, 'item.create', { type: 'story', title: 'x' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'proposed', proposalId });
  });

  it('maps error codes to their statuses and the standard body', async () => {
    const t = await team();
    const item = await newItem(t);
    // forbidden: a Viewer
    const forbidden = await command(viewer, t.key, 'item.create', { type: 'story', title: 'no' });
    expect(forbidden.statusCode).toBe(403);
    expect(errorOf(forbidden).code).toBe('forbidden');
    expect(errorOf(forbidden).requestId).toBe(forbidden.headers['x-request-id']);
    // validation_failed: 422 with paths
    const invalid = await command(member, t.key, 'item.create', { type: 'nope', title: '' });
    expect(invalid.statusCode).toBe(422);
    expect([...new Set(errorOf(invalid).fields?.map((f) => f.path))].sort()).toEqual([
      'title',
      'type',
    ]);
    const unknownKey = await command(member, t.key, 'item.create', {
      type: 'story',
      title: 'x',
      zzz: 1,
    });
    expect(unknownKey.statusCode).toBe(422);
    const noInput = await post(member, `/api/boards/${t.key}/commands/item.create`, {});
    expect(noInput.statusCode).toBe(422);
    // A missing input is refused by the envelope itself, at path `input`.
    expect(errorOf(noInput).fields?.map((f) => f.path)).toEqual(['input']);
    const extra = await post(member, `/api/boards/${t.key}/commands/item.create`, {
      input: {},
      x: 1,
    });
    expect(extra.statusCode).toBe(422);
    // version_conflict: 409 with the current values, nothing written
    const changed = await command(member, t.key, 'item.update', {
      itemId: item.id,
      expectedVersion: 1,
      changes: { title: 'Second' },
    });
    expect(changed.statusCode).toBe(200);
    const stale = await command(member, t.key, 'item.update', {
      itemId: item.id,
      expectedVersion: 1,
      changes: { title: 'Third' },
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).code).toBe('version_conflict');
    expect(errorOf(stale).current).toMatchObject({ version: 2, title: 'Second' });
    // not_found: another board's id on this board's route
    const other = await team();
    const foreign = await command(member, other.key, 'item.update', {
      itemId: item.id,
      expectedVersion: 1,
      changes: { title: 'Hijack' },
    });
    expect(foreign.statusCode).toBe(404);
    // last_owner: demoting the only Owner
    const lastOwner = await command(owner, other.key, 'member.setRole', {
      userId: U.owner,
      role: 'member',
    });
    expect(lastOwner.statusCode).toBe(409);
    expect(errorOf(lastOwner).code).toBe('last_owner');
    // invalid_state: archived board
    const archived = await command(owner, t.key, 'board.archive', { expectedVersion: 1 });
    expect(archived.statusCode).toBe(200);
    const late = await command(member, t.key, 'item.create', { type: 'story', title: 'late' });
    expect(late.statusCode).toBe(409);
    expect(errorOf(late).code).toBe('invalid_state');
  });

  it('answers 409 undo_conflict with its fields', async () => {
    const t = await team();
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const created = await executeCommand(
      'item.create',
      { type: 'story', title: 'Draft' },
      {
        actor: {
          type: 'anson',
          runId,
          trigger: { type: 'request', ref: 'msg-1' },
          reason: 'Doing what was asked',
        },
        boardKey: t.key,
        clock: systemClock,
        requestId: 'req-ac',
        pool: db.app,
      },
    );
    expect(created.ok).toBe(true);
    const itemId = created.ok ? (created.value as { value: { itemId: string } }).value.itemId : '';
    expect(
      (await command(member, t.key, 'item.archive', { itemId, expectedVersion: 1 })).statusCode,
    ).toBe(200);
    const res = await command(member, t.key, 'undo.run', { runId });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('undo_conflict');
    expect(errorOf(res).fields?.[0]?.path).toMatch(/^events\.\d+$/);
    // Nothing to undo: still undo_conflict.
    const nothing = await command(member, t.key, 'undo.run', { runId: randomUUID() });
    expect(nothing.statusCode).toBe(409);
    expect(errorOf(nothing).code).toBe('undo_conflict');
  });

  it('keeps unexpected failures to a code and the request id', async () => {
    const t = await team();
    executeSpy.mockResolvedValueOnce(
      err(commandError('internal', 'duplicate key value violates unique constraint "items_pkey"')),
    );
    const res = await command(member, t.key, 'item.create', { type: 'story', title: 'x' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'internal', requestId: res.headers['x-request-id'] },
    });
    executeSpy.mockRejectedValueOnce(new Error('select * from secrets'));
    const thrown = await command(member, t.key, 'item.create', { type: 'story', title: 'x' });
    expect(thrown.statusCode).toBe(500);
    expect(thrown.body).not.toMatch(/secrets|select/i);
    expect(errorOf(thrown).requestId).toBe(thrown.headers['x-request-id']);
  });

  it('checks the registry first: unknown, internal-only, system-only and board.create names are 404', async () => {
    const t = await team();
    const names = [
      'nope.nothing',
      'item',
      'ITEM.CREATE',
      '..%2f..',
      'rank.rebalance', // system only
      'board.create', // has its own route
      ...INTERNAL_UNDO_COMMANDS.map((d) => d.name),
    ];
    expect(INTERNAL_UNDO_COMMANDS.length).toBeGreaterThan(0);
    for (const name of names) {
      for (const who of [owner, admin, stranger]) {
        const res = await command(who, t.key, name, {});
        expect([name, res.statusCode]).toEqual([name, 404]);
        expect(errorOf(res).code).toBe('not_found');
      }
    }
    expect(executeSpy).not.toHaveBeenCalled();
    // The internal inverses really are not registered.
    for (const def of INTERNAL_UNDO_COMMANDS) {
      expect(commandRegistry.get(def.name)).toBeUndefined();
    }
  });

  it('answers a non-member 404 whatever the input, before validating it', async () => {
    const t = await team();
    for (const body of [undefined, {}, { input: {} }, { input: { type: 'x' } }, { junk: 1 }, []]) {
      const res = await post(stranger, `/api/boards/${t.key}/commands/item.create`, body);
      expect(res.statusCode).toBe(404);
      expect(errorOf(res).code).toBe('not_found');
      const missing = await post(stranger, '/api/boards/NOSUCH/commands/item.create', body);
      expect(missing.statusCode).toBe(404);
      expect(comparable(missing)).toEqual(comparable(res));
    }
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('needs a session and the CSRF token', async () => {
    const t = await team();
    const url = `/api/boards/${t.key}/commands/item.create`;
    const body = { input: { type: 'story', title: 'x' } };
    const noToken = await call(api.app, member, 'POST', url, body, { csrf: false });
    expect(noToken.statusCode).toBe(403);
    expect(errorOf(noToken).code).toBe('csrf_failed');
    const wrong = await call(api.app, member, 'POST', url, body, {
      csrf: false,
      headers: { 'x-csrf-token': 'wrong' },
    });
    expect(wrong.statusCode).toBe(403);
    const anonymous = await command(undefined, t.key, 'item.create', { type: 'story', title: 'x' });
    expect(anonymous.statusCode).toBe(401);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});

describe('the route registry', () => {
  interface Row {
    method: string;
    url: string;
  }
  const routeRows = (): Row[] =>
    api.routes
      .flatMap((r) =>
        (Array.isArray(r.method) ? r.method : [r.method]).map((m) => ({
          method: String(m).toUpperCase(),
          url: r.url,
        })),
      )
      // Fastify mirrors every GET as a HEAD; the static SPA routes are not under /api.
      .filter((r) => r.method !== 'HEAD' && (r.url === '/api' || r.url.startsWith('/api/')));

  it('has an entry for every /api route and a route for every entry', () => {
    const keys = routeRows().map((r) => routeKey(r.method, r.url));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => ROUTE_REGISTRY[k] === undefined)).toEqual([]);
    expect(Object.keys(ROUTE_REGISTRY).filter((k) => !keys.includes(k))).toEqual([]);
    // The stream route is in the table because the harness gave the app a hub.
    expect(keys).toContain('GET /api/boards/:key/stream');
  });

  it('marks every state-changing method mutates:true and every read mutates:false', () => {
    for (const row of routeRows()) {
      const entry = ROUTE_REGISTRY[routeKey(row.method, row.url)];
      expect([row.method, entry?.mutates]).toEqual([row.method, row.method !== 'GET']);
    }
  });

  it('names its allow-listed writers, and only the invite accept and join use them', () => {
    const allowlisted = Object.entries(ROUTE_REGISTRY).filter(
      ([, e]) => e.mutates && e.writes === 'allowlisted',
    );
    expect(allowlisted.map(([k]) => k).sort()).toEqual([
      'POST /api/invites/:token/accept',
      'POST /api/invites/:token/join',
    ]);
    for (const [, entry] of allowlisted) {
      expect(entry.mutates && entry.writes === 'allowlisted' && entry.writer).toBe(
        'invites.joinBoard',
      );
    }
    expect(Object.keys(BOARD_WRITERS)).toEqual(['invites.joinBoard']);
  });

  it('sends every writes:command route through executeCommand', async () => {
    const t = await team();
    const toAccept = await pendingProposal(t);
    const toReject = await pendingProposal(t);
    const commandRoutes = Object.entries(ROUTE_REGISTRY)
      .filter(([, e]) => e.mutates && e.writes === 'command')
      .map(([k]) => k)
      .sort();
    // One caller per route: a new writes:command route fails here until it is exercised.
    const callers: Record<string, () => Promise<Res>> = {
      'POST /api/boards': () => post(owner, '/api/boards', { input: newBoardInput('SPYB') }),
      'POST /api/boards/:key/commands/:name': () =>
        command(member, t.key, 'item.create', { type: 'task', title: 'spy' }),
      'POST /api/boards/:key/proposals/accept-batch': async () =>
        post(member, `/api/boards/${t.key}/proposals/accept-batch`, {
          input: { proposalIds: [toAccept] },
        }),
      'POST /api/boards/:key/proposals/reject-batch': async () =>
        post(member, `/api/boards/${t.key}/proposals/reject-batch`, {
          input: { proposalIds: [toReject] },
        }),
    };
    expect(Object.keys(callers).sort()).toEqual(commandRoutes);
    for (const key of commandRoutes) {
      executeSpy.mockClear();
      const res = await (callers[key] as () => Promise<Res>)();
      expect([key, res.statusCode < 300]).toEqual([key, true]);
      expect([key, executeSpy.mock.calls.length]).toEqual([key, 1]);
    }
  });

  it('keeps invite joins outside executeCommand, inside the named writer', async () => {
    const t = await team();
    const created = await post(owner, `/api/boards/${t.key}/invites`, { role: 'member' });
    expect(created.statusCode).toBe(201);
    const token = created.json<{ link: string }>().link.split('/invite/')[1] ?? '';
    const joiner = await signIn(db, U.joiner);
    executeSpy.mockClear();
    const joined = await post(joiner, `/api/invites/${token}/join`, {});
    expect(joined.statusCode).toBe(200);
    expect(executeSpy).not.toHaveBeenCalled();
    const { rows } = await db.owner.query(
      'select 1 from board_members where board_id = $1 and user_id = $2 and removed_at is null',
      [t.id, U.joiner],
    );
    expect(rows).toHaveLength(1);
  });

  it('leaves the board data tables alone on every mutates:false route', async () => {
    const t = await team();
    await newItem(t);
    const fill = (url: string): string =>
      url
        .replace(':key', t.key)
        .replace(/:(id|token)/g, randomUUID())
        .replace(/:[A-Za-z]+/g, 'x');
    const reads = routeRows().filter(
      (r) => ROUTE_REGISTRY[routeKey(r.method, r.url)]?.mutates === false,
    );
    expect(reads.length).toBeGreaterThan(8);
    const before = await boardDigest(db);
    for (const who of [admin, owner, member, viewer, stranger, undefined]) {
      for (const row of reads) {
        // The SSE stream stays open for a member; it is read-only by construction and its own
        // behaviour is covered in sse.int.test.ts. A non-member's 404 is checked in isolation.
        if (row.url.endsWith('/stream')) continue;
        const res = await get(who, fill(row.url));
        expect([row.url, res.statusCode < 500]).toEqual([row.url, true]);
      }
    }
    expect(await boardDigest(db)).toEqual(before);
  });
});
