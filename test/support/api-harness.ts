// Shared by the API integration tests (api-commands, isolation): a real app on `inject`, signed-in
// sessions made straight in the database, and a digest of every board data table.
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { FastifyInstance, InjectOptions, RouteOptions } from 'fastify';
import { createChatService } from '../../src/server/anson/chat';
import type { ChatService } from '../../src/server/anson/chat';
import { createWizardService } from '../../src/server/anson/wizard';
import type { WizardService } from '../../src/server/anson/wizard';
import { createHealthProbe } from '../../src/server/api/health';
import type { LogLevel } from '../../src/server/config';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { createSession } from '../../src/server/auth/sessions';
import { modelError } from '../../src/server/providers/errors';
import type { ModelClient } from '../../src/server/providers/model-client';
import { createProviderService } from '../../src/server/providers/service';
import { withTx } from '../../src/server/db/tx';
import { createSseHub } from '../../src/server/sse/hub';
import type { SseHub } from '../../src/server/sse/hub';
import { systemClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { err, ok } from '../../src/shared/result';
import { boardDataTables } from './board-tables';
import type { TestDb } from './db';

export const MIGRATIONS = path.join(process.cwd(), 'migrations');

export interface ApiHarness {
  app: FastifyInstance;
  hub: SseHub;
  routes: RouteOptions[];
}

/** A model client that never reaches a provider: the route tests do not call one. */
const offlineClient: ModelClient = {
  complete: () => Promise.resolve(err(modelError('provider_error', 'offline'))),
  // eslint-disable-next-line require-yield
  stream: async function* () {
    await Promise.resolve();
  },
  shutdown: () => Promise.resolve(),
  clearEffortMemory: () => undefined,
  clearSchemaMemory: () => undefined,
};

export interface ApiOptions {
  /** Log level (default `silent`) and the stream the app's log lines go to. */
  log?: { level: LogLevel; stream: Writable };
  /** The per-IP global limit (default: effectively none). */
  globalLimit?: { max: number; windowMs: number };
  /** The chat service of the app (default: one on a client that never reaches a provider). */
  chat?: ChatService;
  /** The wizard's project interview (default: one on a client that never reaches a provider). */
  wizard?: WizardService;
}

export function makeApi(db: TestDb, options: ApiOptions = {}): ApiHarness {
  const routes: RouteOptions[] = [];
  const hub = createSseHub({ pool: db.app, clock: systemClock });
  const app = buildApp({
    version: '1.2.3',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: options.log?.level ?? 'silent',
    ...(options.log === undefined ? {} : { logStream: options.log.stream }),
    auth: createAuth({ pool: db.app, clock: systemClock }),
    sse: hub,
    wizard:
      options.wizard ??
      createWizardService({ pool: db.app, clock: systemClock, client: offlineClient }),
    chat:
      options.chat ??
      createChatService({ pool: db.app, clock: systemClock, client: offlineClient }),
    providers: createProviderService({
      pool: db.app,
      clock: systemClock,
      keys: { encryptionKey: Buffer.alloc(32, 7) },
      client: offlineClient,
    }),
    onRoute: (route) => routes.push(route),
    rateLimit: { global: options.globalLimit ?? { max: 1_000_000, windowMs: 60_000 } },
  });
  return { app, hub, routes };
}

export interface Session {
  userId: string;
  cookie: string;
  csrf: string;
}

/** A live session for a user (no password involved). */
export async function signIn(db: TestDb, userId: string): Promise<Session> {
  const made = await withTx(db.app, async (tx) => ok(await createSession(tx, userId, systemClock)));
  if (!made.ok) throw new Error('session failed');
  return { userId, cookie: `anson_sid=${made.value.token}`, csrf: made.value.csrfToken };
}

export type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

export interface CallOptions {
  /** Send the CSRF token (default true for unsafe methods). */
  csrf?: boolean;
  headers?: Record<string, string>;
}

/** One request. A session sends its cookie and, on unsafe methods, its CSRF token. */
export function call(
  app: FastifyInstance,
  session: Session | undefined,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Res> {
  const headers: Record<string, string> = { host: 'localhost:3000', ...options.headers };
  if (session !== undefined) {
    headers.cookie = session.cookie;
    if (method !== 'GET' && options.csrf !== false) headers['x-csrf-token'] = session.csrf;
  }
  const req: InjectOptions = { method, url, headers };
  if (body !== undefined) req.payload = body as InjectOptions['payload'];
  return app.inject(req);
}

export interface ErrorJson {
  error: {
    code: string;
    message?: string;
    fields?: { path: string; message: string }[];
    current?: unknown;
    requestId: string;
  };
}

export const errorOf = (res: Res): ErrorJson['error'] => res.json<ErrorJson>().error;

export const newBoardInput = (key: string, name = `Board ${key}`): Record<string, unknown> => ({
  name,
  key,
  timezone: 'Europe/Berlin',
  ...DEFAULT_BOARD_SETTINGS,
  columns: [...DEFAULT_BOARD_COLUMNS],
});

/** md5 of every row of every board data table: equal digests mean nothing changed. */
export async function boardDigest(db: TestDb): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of boardDataTables()) {
    const { rows } = await db.owner.query<{ digest: string }>(
      `select md5(coalesce(string_agg(t::text, ',' order by t::text), '')) as digest from ${table} t`,
    );
    out[table] = rows[0]?.digest ?? '';
  }
  return out;
}

export async function addUser(
  db: TestDb,
  id: string,
  username: string,
  role: 'admin' | 'user' = 'user',
): Promise<void> {
  await db.owner.query(
    `insert into users (id, kind, username, display_name, role)
     values ($1, 'human', $2, $3, $4)`,
    [id, username, `Display ${username}`, role],
  );
}

/** The parts of a response that must be identical for "a board you cannot see" and "a board that
 * does not exist": the status, the whole body except the request id, and every header except the
 * ones that differ per request (`x-request-id`, `date`, `content-length`). */
export interface Comparable {
  status: number;
  body: unknown;
  headers: Record<string, unknown>;
}

export function comparable(res: Res): Comparable {
  let body: unknown = res.body;
  try {
    const json = res.json<{ error?: Record<string, unknown> }>();
    if (json.error !== undefined) {
      const rest = { ...json.error };
      delete rest.requestId;
      body = { ...json, error: rest };
    } else {
      body = json;
    }
  } catch {
    // not JSON: compare the text
  }
  const headers: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(res.headers)) {
    if (!['x-request-id', 'date', 'content-length'].includes(name)) headers[name] = value;
  }
  return { status: res.statusCode, body, headers };
}
