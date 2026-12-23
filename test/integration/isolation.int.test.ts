import { randomUUID } from 'node:crypto';
import { isHttpCommand } from '../../src/server/api/commands';
import { ROUTE_REGISTRY, routeKey } from '../../src/server/api/registry';
import { COMMAND_DEFINITIONS } from '../../src/server/commands/definitions';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { boardDataTables } from '../support/board-tables';
import {
  addUser,
  boardDigest,
  call,
  errorOf,
  makeApi,
  newBoardInput,
  signIn,
} from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';

// REQ-BRD-04#4: a signed-in user who is not a member gets 404 from every command and every
// board read route, whatever the input, and a member of one board never sees another board's ids.

const U = {
  admin: '15000000-0000-4000-8000-000000000001',
  oa: '15000000-0000-4000-8000-000000000002',
  ma: '15000000-0000-4000-8000-000000000003',
  ob: '15000000-0000-4000-8000-000000000004',
  mb: '15000000-0000-4000-8000-000000000005',
  nobody: '15000000-0000-4000-8000-000000000006',
};

let db: TestDb;
let api: ApiHarness;
const S = {} as Record<keyof typeof U, Session>;

/** Everything board A holds that a stranger must never learn. */
interface BoardA {
  key: string;
  id: string;
  columnIds: string[];
  items: { id: string; key: string }[];
  commentId: string;
  linkId: string;
  sprintId: string;
  sprint2Id: string;
  eventId: number;
  /** Strings that must not appear in any response meant for someone outside board A. */
  secrets: string[];
}
let A: BoardA;
let B: { key: string; id: string };

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(api.app, s, 'POST', url, body);
const command = (s: Session | undefined, key: string, name: string, input: unknown): Promise<Res> =>
  post(s, `/api/boards/${key}/commands/${name}`, { input });

/** Runs a command that must succeed and returns its value. */
async function applied<T>(s: Session, key: string, name: string, input: unknown): Promise<T> {
  const res = await command(s, key, name, input);
  if (res.statusCode !== 200) throw new Error(`${name}: ${res.statusCode} ${res.body}`);
  return res.json<{ value: T }>().value;
}

beforeAll(async () => {
  db = await createTestDb();
  await addUser(db, U.admin, 'admin15', 'admin');
  await addUser(db, U.oa, 'owner-alpha');
  await addUser(db, U.ma, 'member-alpha');
  await addUser(db, U.ob, 'owner-bravo');
  await addUser(db, U.mb, 'member-bravo');
  await addUser(db, U.nobody, 'nobody15');
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);

  // Board A: items, a comment, a link, two sprints, capacity and an event to undo.
  const created = await post(S.oa, '/api/boards', {
    input: newBoardInput('ISOA', 'Alpha Secret Board'),
  });
  const made = created.json<{ value: { boardId: string; columnIds: string[] } }>().value;
  await applied(S.oa, 'ISOA', 'member.add', { userId: U.ma, role: 'member' });
  const one = await applied<{ itemId: string; key: string }>(S.ma, 'ISOA', 'item.create', {
    type: 'story',
    title: 'alpha-confidential-title-one',
  });
  const two = await applied<{ itemId: string; key: string }>(S.ma, 'ISOA', 'item.create', {
    type: 'story',
    title: 'alpha-confidential-title-two',
  });
  const comment = await applied<{ commentId: string }>(S.ma, 'ISOA', 'comment.add', {
    itemId: one.itemId,
    body: 'alpha-confidential-comment',
  });
  const link = await applied<{ linkId: string }>(S.ma, 'ISOA', 'item.link', {
    fromItemId: one.itemId,
    toItemId: two.itemId,
    type: 'relates',
  });
  const sprint = await applied<{ sprintId: string }>(S.ma, 'ISOA', 'sprint.create', {
    name: 'alpha-confidential-sprint',
    startDate: '2027-03-01',
    endDate: '2027-03-12',
  });
  const sprint2 = await applied<{ sprintId: string }>(S.ma, 'ISOA', 'sprint.create', {
    name: 'alpha-confidential-next',
    startDate: '2027-03-15',
    endDate: '2027-03-26',
  });
  await applied(S.ma, 'ISOA', 'sprint.setCapacity', {
    sprintId: sprint.sprintId,
    userId: U.ma,
    daysOff: 1,
    focusFactor: 0.5,
  });
  const { rows } = await db.owner.query<{ id: string }>(
    "select max(id)::text as id from events where board_id = $1 and type = 'item.created'",
    [made.boardId],
  );
  A = {
    key: 'ISOA',
    id: made.boardId,
    columnIds: made.columnIds,
    items: [
      { id: one.itemId, key: one.key },
      { id: two.itemId, key: two.key },
    ],
    commentId: comment.commentId,
    linkId: link.linkId,
    sprintId: sprint.sprintId,
    sprint2Id: sprint2.sprintId,
    eventId: Number(rows[0]?.id),
    secrets: [],
  };
  A.secrets = [
    A.id,
    ...A.columnIds,
    ...A.items.flatMap((i) => [i.id, i.key]),
    A.commentId,
    A.linkId,
    A.sprintId,
    A.sprint2Id,
    'ISOA',
    'Alpha Secret',
    'alpha-confidential',
    U.oa,
    U.ma,
    'owner-alpha',
    'member-alpha',
  ];

  // Board B: its own people and an item.
  const b = await post(S.ob, '/api/boards', { input: newBoardInput('ISOB', 'Bravo Board') });
  B = { key: 'ISOB', id: b.json<{ value: { boardId: string } }>().value.boardId };
  await applied(S.ob, 'ISOB', 'member.add', { userId: U.mb, role: 'member' });
  await applied(S.mb, 'ISOB', 'item.create', { type: 'story', title: 'bravo item' });
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

/** Valid-looking input for each HTTP-reachable command, built from board A's real ids. */
const INPUTS: Record<string, (a: BoardA) => unknown> = {
  'board.update': () => ({ expectedVersion: 1, name: 'Renamed' }),
  'board.archive': () => ({ expectedVersion: 1 }),
  'board.restore': () => ({ expectedVersion: 1 }),
  'column.create': () => ({ name: 'Extra', statusGroup: 'todo', position: 0 }),
  'column.update': (a) => ({ columnId: a.columnIds[0], expectedVersion: 1, name: 'Renamed' }),
  'column.reorder': (a) => ({ columnId: a.columnIds[0], expectedVersion: 1, position: 1 }),
  'column.archive': (a) => ({
    columnId: a.columnIds[1],
    expectedVersion: 1,
    moveItemsTo: a.columnIds[0],
  }),
  'member.add': () => ({ userId: U.nobody, role: 'member' }),
  'member.setRole': () => ({ userId: U.ma, role: 'viewer' }),
  'member.remove': () => ({ userId: U.ma }),
  'item.create': (a) => ({ type: 'story', title: 'Planted', sprintId: a.sprintId }),
  'item.update': (a) => ({
    itemId: a.items[0]?.id,
    expectedVersion: 1,
    changes: { title: 'Hijacked' },
  }),
  'item.toggleCriterion': (a) => ({
    itemId: a.items[0]?.id,
    expectedVersion: 1,
    criterionId: randomUUID(),
    done: true,
  }),
  'item.assign': (a) => ({ itemId: a.items[0]?.id, expectedVersion: 1, assigneeId: U.ma }),
  'item.move': (a) => ({
    itemId: a.items[0]?.id,
    expectedVersion: 1,
    columnId: a.columnIds[1],
  }),
  'item.rank': (a) => ({
    itemId: a.items[0]?.id,
    expectedVersion: 1,
    position: { afterItemId: a.items[1]?.id },
  }),
  'item.setSprint': (a) => ({ itemId: a.items[0]?.id, expectedVersion: 1, sprintId: a.sprintId }),
  'item.archive': (a) => ({ itemId: a.items[0]?.id, expectedVersion: 1 }),
  'item.unarchive': (a) => ({ itemId: a.items[0]?.id, expectedVersion: 1 }),
  'item.link': (a) => ({
    fromItemId: a.items[0]?.id,
    toItemId: a.items[1]?.id,
    type: 'blocks',
  }),
  'item.unlink': (a) => ({ linkId: a.linkId }),
  'comment.add': (a) => ({ itemId: a.items[0]?.id, body: 'planted' }),
  'comment.edit': (a) => ({ commentId: a.commentId, expectedVersion: 1, body: 'edited' }),
  'comment.archive': (a) => ({ commentId: a.commentId, expectedVersion: 1 }),
  'sprint.create': () => ({ startDate: '2027-06-01', endDate: '2027-06-12' }),
  'sprint.update': (a) => ({ sprintId: a.sprintId, expectedVersion: 1, name: 'Renamed' }),
  'sprint.setCapacity': (a) => ({
    sprintId: a.sprintId,
    userId: U.ma,
    daysOff: 2,
    focusFactor: 0.9,
  }),
  'sprint.start': (a) => ({ sprintId: a.sprintId, expectedVersion: 1, allowEmpty: true }),
  'sprint.complete': (a) => ({ sprintId: a.sprintId, expectedVersion: 1 }),
  'undo.event': (a) => ({ eventId: a.eventId }),
  'undo.run': () => ({ runId: randomUUID() }),
};

/** Commands whose input names an entity of board A: run against board B they must find nothing. */
const NAMES_A_ENTITY = Object.keys(INPUTS).filter(
  (n) =>
    ![
      'board.update',
      'board.archive',
      'board.restore',
      'column.create',
      'sprint.create',
      'member.add',
    ].includes(n),
);

const httpCommands = (): string[] =>
  COMMAND_DEFINITIONS.filter(isHttpCommand)
    .map((d) => d.name)
    .sort();

const leaks = (body: string): string[] => A.secrets.filter((s) => body.includes(s));

/** Per-board digest of the board data tables, to see that a request wrote nothing. */
async function rowsOfBoard(boardId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of boardDataTables()) {
    const col = table === 'boards' ? 'id' : 'board_id';
    const { rows } = await db.owner.query<{ d: string }>(
      `select md5(coalesce(string_agg(t::text, ',' order by t::text), '')) as d
         from ${table} t where ${col} = $1`,
      [boardId],
    );
    out[table] = rows[0]?.d ?? '';
  }
  return out;
}

describe('every command, as a signed-in user who is not a member', () => {
  it('has a valid-looking input for every HTTP-reachable command, and for nothing else', () => {
    expect(Object.keys(INPUTS).sort()).toEqual(httpCommands());
    // The excluded ones really are not reachable.
    const reachable = new Set(httpCommands());
    for (const def of COMMAND_DEFINITIONS) {
      if (!reachable.has(def.name)) expect(['board.create', 'rank.rebalance']).toContain(def.name);
    }
  });

  it('answers 404 not_found to every command, valid input or not, and writes nothing', async () => {
    const before = { all: await boardDigest(db), a: await rowsOfBoard(A.id) };
    const stranger = [S.mb, S.nobody, S.ob];
    for (const name of httpCommands()) {
      const inputs: unknown[] = [(INPUTS[name] as (a: BoardA) => unknown)(A), {}, 'junk', null];
      for (const who of stranger) {
        for (const input of inputs) {
          const res = await command(who, A.key, name, input);
          expect([name, res.statusCode]).toEqual([name, 404]);
          expect(errorOf(res).code).toBe('not_found');
          expect(leaks(res.body)).toEqual([]);
        }
        // No body at all, and a malformed envelope.
        for (const body of [undefined, {}, { junk: 1 }]) {
          const res = await post(who, `/api/boards/${A.key}/commands/${name}`, body);
          expect([name, res.statusCode]).toEqual([name, 404]);
        }
      }
    }
    expect(await boardDigest(db)).toEqual(before.all);
    expect(await rowsOfBoard(A.id)).toEqual(before.a);
  });

  it('answers a missing board with the same 404, so the two cannot be told apart', async () => {
    const hidden = await command(S.mb, A.key, 'item.create', { type: 'story', title: 'x' });
    const missing = await command(S.mb, 'NOSUCH', 'item.create', { type: 'story', title: 'x' });
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(errorOf(hidden).message).toBe(errorOf(missing).message);
    expect(Object.keys(errorOf(hidden)).sort()).toEqual(Object.keys(errorOf(missing)).sort());
  });

  it('still lets the Admin through, who acts as Owner on every board', async () => {
    const res = await command(S.admin, A.key, 'item.create', { type: 'story', title: 'by admin' });
    expect(res.statusCode).toBe(200);
  });
});

describe('every board read route, as a signed-in user who is not a member', () => {
  const keyRoutes = (): { method: string; url: string }[] =>
    api.routes
      .flatMap((r) =>
        (Array.isArray(r.method) ? r.method : [r.method]).map((m) => ({
          method: String(m).toUpperCase(),
          url: r.url,
        })),
      )
      .filter((r) => r.method !== 'HEAD' && r.url.includes('/api/boards/:key'));

  it('answers 404 on every /api/boards/:key route, and the walk finds the board routes', async () => {
    const routes = keyRoutes();
    const urls = routes.map((r) => routeKey(r.method, r.url));
    expect(urls).toEqual(
      expect.arrayContaining([
        'GET /api/boards/:key',
        'GET /api/boards/:key/members',
        'GET /api/boards/:key/stream',
        'POST /api/boards/:key/commands/:name',
        'POST /api/boards/:key/invites',
        'POST /api/boards/:key/invites/:id/revoke',
      ]),
    );
    const before = { all: await boardDigest(db), a: await rowsOfBoard(A.id) };
    for (const route of routes) {
      const url = route.url
        .replace(':key', A.key)
        .replace(':name', 'item.create')
        .replace(/:(id|token)/g, randomUUID())
        .replace(/:[A-Za-z]+/g, A.items[0]?.key ?? 'x');
      for (const who of [S.mb, S.nobody]) {
        const body =
          route.method === 'GET'
            ? undefined
            : route.url.endsWith('/invites')
              ? { role: 'member' }
              : { input: {} };
        const res = route.method === 'GET' ? await get(who, url) : await post(who, url, body);
        expect([routeKey(route.method, route.url), res.statusCode]).toEqual([
          routeKey(route.method, route.url),
          404,
        ]);
        expect(leaks(res.body)).toEqual([]);
      }
      // A route added later must be listed (read or write) so this walk means something.
      expect(ROUTE_REGISTRY[routeKey(route.method, route.url)]).toBeDefined();
    }
    expect(await boardDigest(db)).toEqual(before.all);
    expect(await rowsOfBoard(A.id)).toEqual(before.a);
  });

  it('answers 401 without a session, before it can say anything about a board', async () => {
    for (const url of [`/api/boards/${A.key}`, `/api/boards/${A.key}/members`, '/api/boards']) {
      const res = await get(undefined, url);
      expect(res.statusCode).toBe(401);
      expect(leaks(res.body)).toEqual([]);
    }
  });
});

describe('a member of board B', () => {
  it('never sees an id, key, name, title or person of board A in any response', async () => {
    const bodies: string[] = [];
    const record = (res: Res): void => {
      bodies.push(res.body);
    };
    record(await get(S.mb, '/api/boards'));
    record(await get(S.mb, `/api/boards/${B.key}`));
    record(await get(S.mb, `/api/boards/${B.key}/members`));
    record(await get(S.mb, '/api/boards?all=1')); // 403 for a non-admin
    record(await get(S.mb, '/api/auth/session'));
    expect((await get(S.mb, '/api/boards')).json<{ items: unknown[] }>().items).toHaveLength(1);
    for (const body of bodies) expect(leaks(body)).toEqual([]);
    // Even the board list of an Owner of B shows only B.
    const ownerList = await get(S.ob, '/api/boards');
    expect(ownerList.json<{ items: { key: string }[] }>().items.map((b) => b.key)).toEqual([
      'ISOB',
    ]);
    expect(leaks(ownerList.body)).toEqual([]);
  });

  it('cannot reach board A’s rows through an id on board B’s routes, and the error says nothing', async () => {
    const before = await rowsOfBoard(A.id);
    for (const who of [S.mb, S.ob]) {
      for (const name of NAMES_A_ENTITY) {
        const res = await command(who, B.key, name, (INPUTS[name] as (a: BoardA) => unknown)(A));
        // The ids are real but belong to another board: never applied, never a server error.
        expect([name, res.statusCode >= 400 && res.statusCode < 500]).toEqual([name, true]);
        // The response does not echo what A holds (the caller's own input ids are not secrets
        // to the caller, so only A's names, titles and people are checked).
        const text = res.body;
        for (const secret of [
          'Alpha Secret',
          'alpha-confidential',
          'owner-alpha',
          'member-alpha',
        ]) {
          expect(text).not.toContain(secret);
        }
      }
    }
    expect(await rowsOfBoard(A.id)).toEqual(before);
  });

  it('shows B’s own people only on the member list and the board', async () => {
    const members = await get(S.mb, `/api/boards/${B.key}/members`);
    const ids = members.json<{ items: { userId: string }[] }>().items.map((m) => m.userId);
    expect(ids).toEqual(expect.arrayContaining([U.ob, U.mb]));
    expect(ids).not.toContain(U.oa);
    expect(ids).not.toContain(U.ma);
  });

  it('is never given the Admin listing', async () => {
    const res = await get(S.mb, '/api/boards?all=1');
    expect(res.statusCode).toBe(403);
    expect(leaks(res.body)).toEqual([]);
    // The Admin does see both, and the owners of each only their own.
    const all = await get(S.admin, '/api/boards?all=1');
    const keys = all.json<{ items: { key: string }[] }>().items.map((b) => b.key);
    expect(keys).toEqual(expect.arrayContaining(['ISOA', 'ISOB']));
  });
});
