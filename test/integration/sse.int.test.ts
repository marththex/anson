import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { RouteOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { createSession } from '../../src/server/auth/sessions';
import { updateUser } from '../../src/server/auth/users';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { withTx } from '../../src/server/db/tx';
import { BRIDGE_APPLICATION_NAME, createBridge } from '../../src/server/sse/bridge';
import type { Bridge } from '../../src/server/sse/bridge';
import {
  MAX_BUFFERED_BYTES,
  DEFAULT_PING_MS,
  DEFAULT_RECHECK_MS,
  REPLAY_LIMIT,
  createSseHub,
} from '../../src/server/sse/hub';
import type { SseHub } from '../../src/server/sse/hub';
import { systemClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const U = {
  admin: '13000000-0000-4000-8000-000000000001',
  owner: '13000000-0000-4000-8000-000000000002',
  member: '13000000-0000-4000-8000-000000000003',
  member2: '13000000-0000-4000-8000-000000000004',
  viewer: '13000000-0000-4000-8000-000000000005',
  stranger: '13000000-0000-4000-8000-000000000006',
};
const MIGRATIONS = path.join(process.cwd(), 'migrations');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let db: TestDb;
let boardCounter = 0;
const servers: Server[] = [];
const clients: SseClient[] = [];

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});

function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = {
    actor,
    boardKey,
    clock: systemClock,
    requestId: 'req-sse',
    pool: db.app,
  };
  return executeCommand(name, input, ctx, commandRegistry);
}

/** Runs a command that must apply and returns the ids of the events it wrote. */
async function applied(
  name: string,
  input: unknown,
  actor: Actor,
  boardKey: string,
): Promise<number[]> {
  const res = await exec(name, input, actor, boardKey);
  if (!res.ok) throw new Error(`${name}: ${res.error.code}`);
  if (res.value.status !== 'applied') throw new Error(`${name}: not applied`);
  return res.value.eventIds;
}

const createItem = (key: string, title: string, who: string = U.member): Promise<number[]> =>
  applied('item.create', { type: 'story', title }, user(who), key);

async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  const { rows } = await db.owner.query<{ v: T }>(sql, values);
  return (rows[0] as { v: T }).v;
}

interface TestBoard {
  key: string;
  id: string;
}

/** A board made by `board.create` (Owner), with the member, member2 and viewer added. */
async function teamBoard(): Promise<TestBoard> {
  boardCounter += 1;
  const key = `SS${boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Stream ${key}`,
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
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values
       ($1, $2, 'member', $5), ($1, $3, 'member', $5), ($1, $4, 'viewer', $5)`,
    [id, U.member, U.member2, U.viewer, U.owner],
  );
  return { key, id };
}

interface Session {
  cookie: string;
  id: string;
}

async function signIn(userId: string): Promise<Session> {
  const session = await withTx(db.app, async (tx) =>
    ok(await createSession(tx, userId, systemClock)),
  );
  if (!session.ok) throw new Error('session failed');
  return { cookie: `anson_sid=${session.value.token}`, id: session.value.id };
}

// ---------------------------------------------------------------------------------------------
// A real server on a loopback port, with the real bridge and hub
// ---------------------------------------------------------------------------------------------

interface ServerOptions {
  pingMs?: number;
  recheckMs?: number;
  maxBufferedBytes?: number;
}

interface Server {
  port: number;
  hub: SseHub;
  bridge: Bridge;
  problems: string[];
  routes: RouteOptions[];
  stop(): Promise<void>;
}

async function startServer(options: ServerOptions = {}): Promise<Server> {
  const problems: string[] = [];
  const hub = createSseHub({
    pool: db.app,
    clock: systemClock,
    ...(options.pingMs === undefined ? {} : { pingMs: options.pingMs }),
    ...(options.recheckMs === undefined ? {} : { recheckMs: options.recheckMs }),
    ...(options.maxBufferedBytes === undefined
      ? {}
      : { maxBufferedBytes: options.maxBufferedBytes }),
    onProblem: (m) => problems.push(m),
  });
  const bridge = createBridge({
    url: db.appUrl,
    onBoard: (p) => hub.handleBoard(p),
    onControl: (p) => hub.handleControl(p),
    onResync: () => hub.resyncAll(),
    initialBackoffMs: 30,
    maxBackoffMs: 100,
    onProblem: (m) => problems.push(m),
  });
  const routes: RouteOptions[] = [];
  const app = buildApp({
    version: '1.2.3',
    onRoute: (route) => routes.push(route),
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'silent',
    auth: createAuth({ pool: db.app, clock: systemClock }),
    sse: hub,
    rateLimit: { global: { max: 100_000, windowMs: 60_000 } },
  });
  await bridge.start();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  let stopped: Promise<void> | undefined;
  const server: Server = {
    port,
    hub,
    bridge,
    problems,
    routes,
    stop() {
      stopped ??= (async () => {
        await app.close();
        await bridge.stop();
      })();
      return stopped;
    },
  };
  servers.push(server);
  return server;
}

// ---------------------------------------------------------------------------------------------
// A minimal SSE client over node:http
// ---------------------------------------------------------------------------------------------

interface Frame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
  retry?: string;
}

function parseBlock(block: string): Frame {
  const frame: Frame = {};
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) frame.comment = line.slice(1).trim();
    else if (line.startsWith('id:')) frame.id = line.slice(3).trim();
    else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
    else if (line.startsWith('data:')) frame.data = line.slice(5).trim();
    else if (line.startsWith('retry:')) frame.retry = line.slice(6).trim();
  }
  return frame;
}

interface SseClient {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Everything received, raw. */
  text: string;
  frames: Frame[];
  /** Frames of event `board`, parsed. */
  boards: { id: number; data: Record<string, unknown> }[];
  ended: boolean;
  /** Resolves when `ok(client)` holds, or rejects after the timeout. */
  waitFor(ok: (c: SseClient) => boolean, timeoutMs?: number): Promise<void>;
  /** Waits until the server ends the stream; returns how long that took. */
  waitEnded(timeoutMs?: number): Promise<number>;
  close(): void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface ConnectOptions {
  lastEventId?: string;
  headers?: Record<string, string>;
}

function connect(
  server: Server,
  key: string,
  session: Session | undefined,
  options: ConnectOptions = {},
): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: `/api/boards/${key}/stream`,
      agent: false,
      headers: {
        ...(session === undefined ? {} : { cookie: session.cookie }),
        ...(options.lastEventId === undefined ? {} : { 'last-event-id': options.lastEventId }),
        ...options.headers,
      },
    });
    req.on('error', (e) => {
      if (!client) reject(e);
    });
    let client: SseClient | undefined;
    req.on('response', (res) => {
      res.setEncoding('utf8');
      let pending = '';
      const c: SseClient = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        text: '',
        frames: [],
        boards: [],
        ended: false,
        async waitFor(done, timeoutMs = 4000) {
          const end = Date.now() + timeoutMs;
          while (!done(c)) {
            if (Date.now() > end) {
              throw new Error(`timed out waiting; received so far: ${JSON.stringify(c.text)}`);
            }
            await sleep(10);
          }
        },
        async waitEnded(timeoutMs = 4000) {
          const started = Date.now();
          await c.waitFor((x) => x.ended, timeoutMs);
          return Date.now() - started;
        },
        close() {
          req.destroy();
        },
      };
      client = c;
      clients.push(c);
      res.on('data', (chunk: string) => {
        c.text += chunk;
        pending += chunk;
        let at = pending.indexOf('\n\n');
        while (at >= 0) {
          const frame = parseBlock(pending.slice(0, at));
          pending = pending.slice(at + 2);
          c.frames.push(frame);
          if (frame.event === 'board' && frame.id !== undefined && frame.data !== undefined) {
            c.boards.push({
              id: Number(frame.id),
              data: JSON.parse(frame.data) as Record<string, unknown>,
            });
          }
          at = pending.indexOf('\n\n');
        }
      });
      const finish = (): void => {
        c.ended = true;
      };
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', finish);
      // A non-stream answer (401, 404) ends at once; the caller reads `text`.
      resolve(c);
    });
    req.end();
  });
}

const events = (c: SseClient, event: string): Frame[] => c.frames.filter((f) => f.event === event);
const boardIds = (c: SseClient): number[] => c.boards.map((b) => b.id);

beforeAll(async () => {
  db = await createTestDb({ max: 16 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user') =>
    db.owner.query(`insert into users (id, username, display_name, role) values ($1, $2, $2, $3)`, [
      id,
      name,
      role,
    ]);
  await insertUser(U.admin, 'ss-admin', 'admin');
  await insertUser(U.owner, 'ss-owner', 'user');
  await insertUser(U.member, 'ss-member', 'user');
  await insertUser(U.member2, 'ss-member2', 'user');
  await insertUser(U.viewer, 'ss-viewer', 'user');
  await insertUser(U.stranger, 'ss-stranger', 'user');
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
});

afterAll(async () => {
  await db.drop();
});

describe('constants', () => {
  it('heartbeats every 25 s, re-checks every 60 s and replays up to 500 events', () => {
    expect(DEFAULT_PING_MS).toBe(25_000);
    expect(DEFAULT_RECHECK_MS).toBe(60_000);
    expect(REPLAY_LIMIT).toBe(500);
  });
});

describe('GET /api/boards/:key/stream: access', () => {
  it('registers the stream route behind the default-deny session hook', async () => {
    const server = await startServer();
    const routes = server.routes.filter((r) => r.url === '/api/boards/:key/stream');
    expect(routes.map((r) => r.method)).toContain('GET');
    for (const route of routes) {
      const config = (route.config ?? {}) as { auth?: unknown; csrf?: unknown };
      expect(config.auth).toBeUndefined();
      expect(config.csrf).toBeUndefined();
    }
  });

  it('refuses to build an app with a hub but no auth', () => {
    const hub = createSseHub({ pool: db.app, clock: systemClock });
    expect(() =>
      buildApp({ version: '1', health: createHealthProbe(db.app, MIGRATIONS), sse: hub }),
    ).toThrow(/needs `auth`/);
  });

  it('answers 401 without a session and 404 to a non-member, like an unknown board', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const anonymous = await connect(server, board.key, undefined);
    expect(anonymous.status).toBe(401);
    await anonymous.waitEnded();
    expect(JSON.parse(anonymous.text)).toMatchObject({ error: { code: 'unauthenticated' } });

    const stranger = await signIn(U.stranger);
    const nonMember = await connect(server, board.key, stranger);
    const unknown = await connect(server, 'NOSUCH', stranger);
    expect(nonMember.status).toBe(404);
    expect(unknown.status).toBe(404);
    await Promise.all([nonMember.waitEnded(), unknown.waitEnded()]);
    expect(JSON.parse(nonMember.text)).toMatchObject({ error: { code: 'not_found' } });
    const messageOf = (c: SseClient): string =>
      (JSON.parse(c.text) as { error: { message: string } }).error.message;
    expect(messageOf(nonMember)).toBe(messageOf(unknown));
    expect(server.hub.streamCount()).toBe(0);
  });

  it('lets members, viewers and an instance admin in, with SSE headers and no compression', async () => {
    const server = await startServer();
    const board = await teamBoard();
    for (const who of [U.owner, U.member, U.viewer, U.admin]) {
      const c = await connect(server, board.key, await signIn(who));
      expect(c.status).toBe(200);
      expect(c.headers['content-type']).toBe('text/event-stream; charset=utf-8');
      expect(c.headers['cache-control']).toBe('no-cache, no-transform');
      expect(c.headers['x-accel-buffering']).toBe('no');
      expect(c.headers['content-encoding']).toBeUndefined();
      expect(c.headers['content-length']).toBeUndefined();
      expect(c.headers['x-content-type-options']).toBe('nosniff');
      expect(c.headers['x-request-id']).toBeDefined();
      await c.waitFor((x) => x.text.includes('retry:'));
    }
    expect(server.hub.streamCount(board.id)).toBe(4);
  });

  it('stops serving a session that was revoked or expired', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const session = await signIn(U.member);
    await db.owner.query(
      `update sessions set revoked_at = now() where user_id = $1 and revoked_at is null`,
      [U.member],
    );
    expect((await connect(server, board.key, session)).status).toBe(401);
  });
});

describe('events reach members of that board only', () => {
  it('delivers a committed command with its event id, and never to another board', async () => {
    const server = await startServer();
    const a = await teamBoard();
    const b = await teamBoard();
    const sessionA = await signIn(U.member);
    const sessionB = await signIn(U.member2);
    const streamA = await connect(server, a.key, sessionA);
    const streamB = await connect(server, b.key, sessionB);
    // The same person on both boards: a second stream of A and one of B by one user.
    const streamBByA = await connect(server, b.key, sessionA);
    await Promise.all([
      streamA.waitFor((c) => c.text.includes('retry:')),
      streamB.waitFor((c) => c.text.includes('retry:')),
      streamBByA.waitFor((c) => c.text.includes('retry:')),
    ]);

    const idsA = await createItem(a.key, 'Alpha');
    await streamA.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(streamA)).toEqual(idsA);
    expect(streamA.boards[0]?.data).toMatchObject({
      id: idsA[0],
      type: 'item.created',
      entityType: 'item',
      actorType: 'user',
      actorId: U.member,
      entityVersion: 1,
    });
    await sleep(250);
    expect(streamB.boards).toEqual([]);
    expect(streamBByA.boards).toEqual([]);

    const idsB = await createItem(b.key, 'Beta', U.member2);
    await streamB.waitFor((c) => c.boards.length >= 1);
    await streamBByA.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(streamB)).toEqual(idsB);
    expect(boardIds(streamBByA)).toEqual(idsB);
    await sleep(250);
    expect(boardIds(streamA)).toEqual(idsA);
  });

  it('writes the same event to every open stream of the board, in order', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const one = await connect(server, board.key, await signIn(U.member));
    const two = await connect(server, board.key, await signIn(U.viewer));
    await Promise.all([
      one.waitFor((c) => c.text.includes('retry:')),
      two.waitFor((c) => c.text.includes('retry:')),
    ]);
    const first = await createItem(board.key, 'One');
    const second = await createItem(board.key, 'Two');
    const expected = [...first, ...second];
    await one.waitFor((c) => c.boards.length >= expected.length);
    await two.waitFor((c) => c.boards.length >= expected.length);
    expect(boardIds(one)).toEqual(expected);
    expect(boardIds(two)).toEqual(expected);
    expect(expected).toEqual([...expected].sort((x, y) => x - y));
  });

  it('sends no frame for a command that rolls back after its notification was queued', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    // A deferred constraint trigger fails at COMMIT, after pg_notify was queued in the transaction.
    await db.owner.query(`
      create or replace function sse_fail() returns trigger language plpgsql as $$
      begin
        if new.payload->'after'->>'title' = 'rolled back' then
          raise exception 'forced failure at commit';
        end if;
        return null;
      end $$`);
    await db.owner.query(
      `create constraint trigger sse_fail_trg after insert on events
         deferrable initially deferred for each row execute function sse_fail()`,
    );
    try {
      const before = await scalar<number>('select count(*)::int as v from events');
      const res = await exec(
        'item.create',
        { type: 'story', title: 'rolled back' },
        user(U.member),
        board.key,
      );
      expect(res.ok).toBe(false);
      expect(await scalar<number>('select count(*)::int as v from events')).toBe(before);
      await sleep(300);
      expect(stream.boards).toEqual([]);
      expect(events(stream, 'resync')).toEqual([]);
    } finally {
      await db.owner.query('drop trigger sse_fail_trg on events');
      await db.owner.query('drop function sse_fail()');
    }
    const ids = await createItem(board.key, 'Committed');
    await stream.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(stream)).toEqual(ids);
  });

  it('carries no free text: only ids, codes and numbers', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    const secretTitle = 'Quarterly layoff plan for the French office';
    const secretBody = 'Please keep this comment private';
    const created = await applied(
      'item.create',
      { type: 'story', title: secretTitle, description: 'Another hidden sentence' },
      user(U.member),
      board.key,
    );
    const itemId = await scalar<string>('select entity_id as v from events where id = $1', [
      created[0],
    ]);
    await applied('comment.add', { itemId, body: secretBody }, user(U.member), board.key);
    await applied(
      'item.update',
      { itemId, expectedVersion: 1, changes: { title: 'Renamed secretly' } },
      user(U.member),
      board.key,
    );
    await stream.waitFor((c) => c.boards.length >= 3);
    expect(stream.text).not.toContain('layoff');
    expect(stream.text).not.toContain('private');
    expect(stream.text).not.toContain('hidden sentence');
    expect(stream.text).not.toContain('Renamed');
    for (const { data } of stream.boards) {
      expect(Object.keys(data).sort()).toEqual([
        'actorId',
        'actorType',
        'entityId',
        'entityType',
        'entityVersion',
        'id',
        'itemId',
        'type',
      ]);
      for (const [key, value] of Object.entries(data)) {
        if (value === null || typeof value === 'number') continue;
        expect(typeof value).toBe('string');
        const text = value as string;
        const plain = /^[a-z]+([._][a-zA-Z]+)*$/.test(text) && text.length <= 40;
        expect([key, UUID.test(text) || plain]).toEqual([key, true]);
      }
    }
  });

  it('turns a retro notification into an unnumbered retro frame, and ignores junk payloads', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const other = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    const retroId = '99999999-9999-4999-8999-999999999999';
    const notify = (payload: string) =>
      db.owner.query("select pg_notify('anson_board', $1)", [payload]);
    await notify('not json at all');
    await notify('[1,2,3]');
    await notify(JSON.stringify({ boardId: board.id }));
    await notify(JSON.stringify({ boardId: 'nope', eventId: 1 }));
    await notify(JSON.stringify({ boardId: board.id, eventId: 99_999_999 }));
    await notify(JSON.stringify({ boardId: other.id, retroId }));
    await notify(JSON.stringify({ boardId: board.id, retroId: 'some typed text' }));
    await notify(JSON.stringify({ boardId: board.id, retroId }));
    await stream.waitFor((c) => events(c, 'retro').length >= 1);
    await sleep(150);
    const retro = events(stream, 'retro');
    expect(retro).toHaveLength(1);
    expect(retro[0]).toEqual({ event: 'retro', data: JSON.stringify({ retroId }) });
    expect(stream.boards).toEqual([]);
    // An unknown event id cannot be loaded: the client is told to refetch.
    expect(events(stream, 'resync')).toHaveLength(1);
  });
});

describe('Last-Event-ID replay', () => {
  it('replays the board’s later events in order, none of another board’s, then goes live', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const other = await teamBoard();
    const session = await signIn(U.member);
    const first = await createItem(board.key, 'R1');
    const second = await createItem(board.key, 'R2');
    await createItem(other.key, 'Other board between');
    const third = await createItem(board.key, 'R3');

    const stream = await connect(server, board.key, session, {
      lastEventId: String(first[first.length - 1]),
    });
    await stream.waitFor((c) => c.boards.length >= 2);
    expect(boardIds(stream)).toEqual([...second, ...third]);
    expect(events(stream, 'resync')).toEqual([]);

    const live = await createItem(board.key, 'R4');
    await stream.waitFor((c) => c.boards.length >= 3);
    expect(boardIds(stream)).toEqual([...second, ...third, ...live]);
    expect(new Set(boardIds(stream)).size).toBe(boardIds(stream).length);
  });

  it('replays exactly 500 missed events but sends resync for 501', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const session = await signIn(U.member);
    const baseline = Number(
      await scalar<string>('select coalesce(max(id), 0)::text as v from events'),
    );
    const bulk = (count: number) =>
      db.owner.query(
        `insert into events (board_id, entity_type, type, actor_type, command_id, undoable, payload)
         select $1, 'board', 'test.bulk', 'system', gen_random_uuid(), false, '{}'::jsonb
           from generate_series(1, $2::int)`,
        [board.id, count],
      );
    await bulk(500);
    const exact = await connect(server, board.key, session, { lastEventId: String(baseline) });
    await exact.waitFor((c) => c.boards.length >= 500, 10_000);
    await sleep(100);
    expect(exact.boards).toHaveLength(500);
    expect(events(exact, 'resync')).toEqual([]);
    const ids = boardIds(exact);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    exact.close();

    await bulk(1);
    const newest = Number(
      await scalar<string>('select max(id)::text as v from events where board_id = $1', [board.id]),
    );
    const behind = await connect(server, board.key, session, { lastEventId: String(baseline) });
    await behind.waitFor((c) => events(c, 'resync').length >= 1);
    await sleep(100);
    expect(behind.boards).toEqual([]);
    // The resync frame carries the board's newest event id, so a reconnect resumes from there.
    expect(events(behind, 'resync')[0]).toMatchObject({ id: String(newest), data: '{}' });
    const next = await createItem(board.key, 'After resync');
    await behind.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(behind)).toEqual(next);
    // Resuming from the id of that resync frame replays nothing old.
    const resumed = await connect(server, board.key, session, { lastEventId: String(newest) });
    await resumed.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(resumed)).toEqual(next);
  });

  it('answers a Last-Event-ID above the board’s newest event with resync, then stays live', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const session = await signIn(U.member);
    // The board has only its creation events: the resync restarts the client at the newest.
    const created = Number(
      await scalar<string>('select max(id)::text as v from events where board_id = $1', [board.id]),
    );
    const empty = await connect(server, board.key, session, { lastEventId: '999999999999999' });
    await empty.waitFor((c) => events(c, 'resync').length >= 1);
    expect(events(empty, 'resync')[0]).toEqual({
      id: String(created),
      event: 'resync',
      data: '{}',
    });
    const first = await createItem(board.key, 'Fresh');
    await empty.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(empty)).toEqual(first);
    empty.close();

    // A board with history: the resync carries its newest id, and live events still arrive.
    const stale = await connect(server, board.key, session, { lastEventId: '999999999999999' });
    await stale.waitFor((c) => events(c, 'resync').length >= 1);
    const newest = first[first.length - 1];
    expect(stale.frames.find((f) => f.event === 'resync')).toEqual({
      id: String(newest),
      event: 'resync',
      data: '{}',
    });
    expect(stale.boards).toEqual([]);
    const next = await createItem(board.key, 'Live after stale id');
    await stale.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(stale)).toEqual(next);
    expect(events(stale, 'resync')).toHaveLength(1);
  });

  it('ignores a Last-Event-ID that is not a plain number', async () => {
    const server = await startServer();
    const board = await teamBoard();
    await createItem(board.key, 'Old');
    const session = await signIn(U.member);
    for (const value of ['abc', '-5', '1e3', '12 34', '99999999999999999999']) {
      const stream = await connect(server, board.key, session, { lastEventId: value });
      expect(stream.status).toBe(200);
      await stream.waitFor((c) => c.text.includes('retry:'));
      await sleep(50);
      expect(stream.boards).toEqual([]);
      expect(events(stream, 'resync')).toEqual([]);
      stream.close();
    }
  });

  it('never leaves a gap or a duplicate when commands run while the stream connects', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const session = await signIn(U.member);
    const baseline = Number(
      await scalar<string>('select coalesce(max(id), 0)::text as v from events'),
    );
    const writers = [U.member, U.member2, U.owner];
    const running = Array.from({ length: 24 }, (_, i) =>
      createItem(board.key, `Concurrent ${i}`, writers[i % writers.length]),
    );
    await sleep(15);
    const stream = await connect(server, board.key, session, { lastEventId: String(baseline) });
    await Promise.all(running);
    const expected = (
      await db.owner.query<{ id: string }>(
        'select id::text as id from events where board_id = $1 and id > $2 order by id',
        [board.id, baseline],
      )
    ).rows.map((r) => Number(r.id));
    expect(expected).toHaveLength(24);
    await stream.waitFor((c) => c.boards.length >= expected.length, 8000);
    await sleep(100);
    expect(boardIds(stream)).toEqual(expected);
  });
});

describe('heartbeat', () => {
  it('sends a ": ping" comment at the injected interval', async () => {
    const server = await startServer({ pingMs: 60 });
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.frames.filter((f) => f.comment === 'ping').length >= 3);
    expect(stream.text).toContain(': ping\n\n');
    expect(stream.boards).toEqual([]);
  });
});

describe('closing streams', () => {
  it('removes the stream from the hub when the client disconnects', async () => {
    const server = await startServer({ pingMs: 40 });
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    expect(server.hub.streamCount(board.id)).toBe(1);
    stream.close();
    for (let i = 0; i < 100 && server.hub.streamCount() > 0; i++) await sleep(20);
    expect(server.hub.streamCount()).toBe(0);
    // Nothing breaks when a notification arrives for a board with no streams left.
    await createItem(board.key, 'Nobody listens');
    await sleep(100);
    expect(server.problems).toEqual([]);
  });

  it('closes a removed member’s streams of that board at once, not after the 60 s re-check', async () => {
    const server = await startServer(); // default timers: the re-check is 60 s away
    const board = await teamBoard();
    const other = await teamBoard();
    const session = await signIn(U.member);
    const removedStream = await connect(server, board.key, session);
    const sameBoardAgain = await connect(server, board.key, session);
    const otherBoard = await connect(server, other.key, session);
    const colleague = await connect(server, board.key, await signIn(U.member2));
    await Promise.all(
      [removedStream, sameBoardAgain, otherBoard, colleague].map((c) =>
        c.waitFor((x) => x.text.includes('retry:')),
      ),
    );
    await applied('member.remove', { userId: U.member }, user(U.owner), board.key);
    const took = await Promise.all([removedStream.waitEnded(3000), sameBoardAgain.waitEnded(3000)]);
    expect(Math.max(...took)).toBeLessThan(3000);
    // Only that user's streams of that board are closed.
    await sleep(150);
    expect(otherBoard.ended).toBe(false);
    expect(colleague.ended).toBe(false);
    // The colleague still gets the removal event; the removed user cannot come back.
    await colleague.waitFor((c) => c.boards.some((b) => b.data['type'] === 'board.memberRemoved'));
    expect((await connect(server, board.key, session)).status).toBe(404);
  });

  it('closes every stream of a deactivated user at once, and nobody else’s', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const other = await teamBoard();
    const session = await signIn(U.member2);
    const one = await connect(server, board.key, session);
    const two = await connect(server, other.key, session);
    const bystander = await connect(server, board.key, await signIn(U.member));
    await Promise.all(
      [one, two, bystander].map((c) => c.waitFor((x) => x.text.includes('retry:'))),
    );
    const res = await updateUser(db.app, U.member2, U.admin, { isActive: false }, systemClock);
    expect(res.ok).toBe(true);
    const took = await Promise.all([one.waitEnded(3000), two.waitEnded(3000)]);
    expect(Math.max(...took)).toBeLessThan(3000);
    await sleep(150);
    expect(bystander.ended).toBe(false);
    expect((await connect(server, board.key, session)).status).toBe(401);
    // Put the user back for the tests that follow.
    await updateUser(db.app, U.member2, U.admin, { isActive: true }, systemClock);
  });

  it('does not close streams for a rename', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    await updateUser(db.app, U.member, U.admin, { displayName: 'Renamed' }, systemClock);
    await sleep(200);
    expect(stream.ended).toBe(false);
  });

  it('backstops a missed control message with the periodic re-check', async () => {
    const server = await startServer({ recheckMs: 80 });
    const board = await teamBoard();
    const memberStream = await connect(server, board.key, await signIn(U.member));
    const sessionStream = await connect(server, board.key, await signIn(U.viewer));
    const adminStream = await connect(server, board.key, await signIn(U.admin));
    await Promise.all(
      [memberStream, sessionStream, adminStream].map((c) =>
        c.waitFor((x) => x.text.includes('retry:')),
      ),
    );
    // Direct SQL sends no control message, as if it had been lost.
    await db.owner.query(
      'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
      [board.id, U.member],
    );
    await db.owner.query(
      'update sessions set revoked_at = now() where user_id = $1 and revoked_at is null',
      [U.viewer],
    );
    await memberStream.waitEnded(3000);
    await sessionStream.waitEnded(3000);
    // An instance admin needs no membership and stays.
    await sleep(250);
    expect(adminStream.ended).toBe(false);
  });

  it('ends open streams when the app closes, so shutdown never waits for a client', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const stream = await connect(server, board.key, await signIn(U.member));
    await stream.waitFor((c) => c.text.includes('retry:'));
    await server.stop();
    await stream.waitEnded(3000);
    expect(server.hub.streamCount()).toBe(0);
  });
});

describe('back-pressure', () => {
  it('cuts off a stream whose client stopped reading, and removes it from the hub', async () => {
    expect(MAX_BUFFERED_BYTES).toBe(1_048_576);
    const board = await teamBoard();
    const session = await signIn(U.member);
    const hub = createSseHub({ pool: db.app, clock: systemClock, maxBufferedBytes: 1500 });
    const opened = await hub.open({
      boardId: board.id,
      boardKey: board.key,
      userId: U.member,
      sessionId: session.id,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const body = opened.value; // nobody reads it: everything written stays queued
    expect(hub.streamCount(board.id)).toBe(1);
    for (let i = 0; i < 15 && !body.destroyed; i++) {
      const ids = await createItem(board.key, `Unread ${i}`);
      hub.handleBoard({ boardId: board.id, eventId: ids[0] });
      await sleep(40);
    }
    for (let w = 0; w < 100 && !body.destroyed; w++) await sleep(10);
    expect(body.destroyed).toBe(true);
    expect(hub.streamCount(board.id)).toBe(0);
    hub.closeAll();
  });
});

describe('the LISTEN connection', () => {
  const listenerPids = async (): Promise<number[]> =>
    (
      await db.owner.query<{ pid: number }>(
        `select pid from pg_stat_activity
          where datname = $1 and application_name = $2 and usename = 'anson_app'`,
        [db.name, BRIDGE_APPLICATION_NAME],
      )
    ).rows.map((r) => r.pid);

  it('is one dedicated connection as anson_app, named in pg_stat_activity', async () => {
    const server = await startServer();
    expect(server.bridge.isConnected()).toBe(true);
    const pids = await listenerPids();
    expect(pids).toHaveLength(1);
    const listening = await db.owner.query<{ query: string }>(
      'select query from pg_stat_activity where pid = $1',
      [pids[0]],
    );
    expect(listening.rows[0]?.query).toMatch(/^LISTEN anson_(board|control)$/);
  });

  it('reconnects with backoff after the connection is terminated, and tells every stream to resync', async () => {
    const server = await startServer();
    const board = await teamBoard();
    const other = await teamBoard();
    const streamA = await connect(server, board.key, await signIn(U.member));
    const streamB = await connect(server, other.key, await signIn(U.member));
    await Promise.all([streamA, streamB].map((c) => c.waitFor((x) => x.text.includes('retry:'))));
    const [pid] = await listenerPids();
    expect(pid).toBeDefined();
    const terminated = await db.owner.query<{ ok: boolean }>(
      'select pg_terminate_backend($1) as ok',
      [pid],
    );
    expect(terminated.rows[0]?.ok).toBe(true);
    await Promise.all([
      streamA.waitFor((c) => events(c, 'resync').length >= 1, 8000),
      streamB.waitFor((c) => events(c, 'resync').length >= 1, 8000),
    ]);
    expect(events(streamA, 'resync')[0]).toEqual({ event: 'resync', data: '{}' });
    expect(server.bridge.isConnected()).toBe(true);
    const after = await listenerPids();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(pid);
    // The streams stay open and live events flow again over the new connection.
    expect(streamA.ended).toBe(false);
    const ids = await createItem(board.key, 'After reconnect');
    await streamA.waitFor((c) => c.boards.length >= 1);
    expect(boardIds(streamA)).toEqual(ids);
    expect(streamB.boards).toEqual([]);
    // The problem report names the loss without a payload or a secret.
    expect(server.problems.join('\n')).toContain('LISTEN connection lost');
    expect(server.problems.join('\n')).not.toContain('postgres://');
  });

  it('stops promptly while a connect attempt is still waiting on an unresponsive server', async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => {
      sockets.push(socket); // accepts and never answers
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const port = (silent.address() as AddressInfo).port;
      const bridge = createBridge({
        url: `postgres://anson_app:secret-pw@127.0.0.1:${port}/none`,
        onBoard: () => undefined,
        onControl: () => undefined,
        onResync: () => undefined,
      });
      const starting = bridge.start();
      for (let i = 0; i < 100 && sockets.length === 0; i++) await sleep(10);
      expect(sockets).toHaveLength(1);
      const began = Date.now();
      await bridge.stop();
      await starting;
      expect(Date.now() - began).toBeLessThan(3000);
      expect(bridge.isConnected()).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  it('starts without a database, keeps retrying with backoff, and resyncs once it connects', async () => {
    const later = `sse_later_${Date.now().toString(36)}`;
    const url = new URL(db.appUrl);
    url.pathname = `/${later}`;
    const problems: string[] = [];
    let resyncs = 0;
    const bridge = createBridge({
      url: url.toString(),
      onBoard: () => undefined,
      onControl: () => undefined,
      onResync: () => {
        resyncs += 1;
      },
      initialBackoffMs: 20,
      maxBackoffMs: 60,
      onProblem: (m) => problems.push(m),
    });
    try {
      await bridge.start(); // the first attempt fails: start still resolves
      expect(bridge.isConnected()).toBe(false);
      for (let i = 0; i < 100 && problems.length < 3; i++) await sleep(20);
      expect(problems.length).toBeGreaterThanOrEqual(3);
      expect(problems.every((p) => p.includes('LISTEN connect failed'))).toBe(true);
      expect(resyncs).toBe(0);
      await db.owner.query(`create database ${later}`);
      for (let i = 0; i < 200 && !bridge.isConnected(); i++) await sleep(20);
      expect(bridge.isConnected()).toBe(true);
      // Streams opened before the first connect missed whatever came before it.
      expect(resyncs).toBe(1);
    } finally {
      await bridge.stop();
      await db.owner.query(`drop database if exists ${later} with (force)`);
    }
    expect(bridge.isConnected()).toBe(false);
    expect(problems.join('\n')).not.toContain(db.appUrl);
  });
});
