import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { poolQueryable } from '../../src/server/commands/context';
import { loadTierCallConfig, modelConnected } from '../../src/server/providers/config';
import { createModelRuntime } from '../../src/server/providers/model-client';
import type { ModelError } from '../../src/server/providers/errors';
import type { EffortMemoryScope, ModelRuntime } from '../../src/server/providers/model-client';
import { createProviderService, createTierFlagHandlers } from '../../src/server/providers/service';
import type { ProviderService } from '../../src/server/providers/service';
import { decrypt } from '../../src/server/security/crypto';
import { clearRegisteredSecrets } from '../../src/server/security/redact';
import { systemClock } from '../../src/shared/clock';
import { err } from '../../src/shared/result';
import { mapAllTiersToModel } from '../../src/shared/providers';
import type { TierMappingInput } from '../../src/shared/providers';
import { addUser, call, errorOf, MIGRATIONS, signIn } from '../support/api-harness';
import type { Res, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { errorReply, jsonReply, startFakeLlm, textReply, toolCallReply } from '../support/fake-llm';
import type { FakeLlm, FakeLlmScript, RecordedRequest } from '../support/fake-llm';
import { modelRequest } from '../support/provider-fixtures';

// P3-11: the provider and tier admin API against a real Postgres and the fake model server.

const U = {
  admin: '31100000-0000-4000-8000-000000000001',
  user: '31100000-0000-4000-8000-000000000002',
};
const SECRET = 'sk-live-9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const HEADER_VALUE = 'org-secret-header-value-4455667788';
const KEY = randomBytes(32);

const SCHEMA_OK = { title: 'Connection test', count: 3, note: null };

/** What a healthy provider says: schema, tool call and tool result, plain text. */
function healthy(extra: FakeLlmScript[] = []): FakeLlmScript[] {
  return [
    ...extra,
    { name: 'schema', match: { responseSchema: true }, reply: jsonReply(SCHEMA_OK) },
    { name: 'schema-in-prompt', match: { prompt: 'OUTPUT FORMAT' }, reply: jsonReply(SCHEMA_OK) },
    {
      name: 'tool-result',
      match: { tool: 'record_number', hasToolResults: true },
      reply: textReply('Recorded.'),
    },
    {
      name: 'tool-call',
      match: { tool: 'record_number', hasToolResults: false },
      reply: toolCallReply('record_number', { n: 42 }),
    },
    { name: 'plain', reply: textReply('OK') },
  ];
}

const bodyOf = (r: RecordedRequest): Record<string, unknown> => r.body as Record<string, unknown>;
const hasEffort = (r: RecordedRequest): boolean => bodyOf(r).reasoning_effort !== undefined;
const hasSchemaField = (r: RecordedRequest): boolean => bodyOf(r).response_format !== undefined;
const REJECT_EFFORT: FakeLlmScript = {
  name: 'reject-effort',
  match: { where: hasEffort },
  reply: errorReply(400, { message: "Unknown parameter: 'reasoning_effort'." }),
};
const REJECT_SCHEMA: FakeLlmScript = {
  name: 'reject-schema',
  match: { where: hasSchemaField },
  reply: errorReply(400, { message: "Unknown parameter: 'response_format'." }),
};

let db: TestDb;
let fake: FakeLlm;
let runtime: ModelRuntime;
let service: ProviderService;
/** The service the app uses: it remembers every test run, so a test can await its end. */
let watched: ProviderService;
const runs: Promise<unknown>[] = [];
let app: FastifyInstance;
let admin: Session;
let user: Session;
const effortCalls: EffortMemoryScope[] = [];
const schemaCalls: EffortMemoryScope[] = [];
const logChunks: string[] = [];
const spies: jest.SpyInstance[] = [];
const outputSpies: jest.SpyInstance[] = [];

/** Everything the process wrote to stdout, stderr and the console during the tests. */
function processOutput(): string {
  return outputSpies
    .flatMap((spy) => spy.mock.calls as unknown[][])
    .map((args) => args.map(String).join(' '))
    .join('\n');
}

let nameCounter = 0;
const nextName = (): string => `Provider ${(nameCounter += 1)}`;

const anyString = expect.any(String) as unknown as string;
const get = (s: Session | undefined, url: string): Promise<Res> => call(app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(app, s, 'POST', url, body);
const patch = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(app, s, 'PATCH', url, body);
const put = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(app, s, 'PUT', url, body);

interface ProviderBody {
  id: string;
  name: string;
  kind: string;
  apiFormat: string;
  baseUrl: string;
  path: string;
  authHeader: string;
  authScheme: string;
  secretSet: boolean;
  headersSet: boolean;
  extraBody: Record<string, unknown>;
  omitFields: string[];
  streamFormat: string;
  timeoutMs: number;
  maxRetries: number;
  reasoningPassbackField: string | null;
  capabilities: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
interface TierBody {
  tier: string;
  providerId: string;
  model: string;
  reasoningEffort: string;
  maxOutputTokens: number;
  contextWindow: number;
  jsonSchemaMode: string | null;
  detectedContext: number | null;
  reasoningEffortSupported: boolean | null;
}
interface TiersBody {
  tiers: TierBody[];
  modelConnected: boolean;
}
interface TestItem {
  tier: string;
  sharedWith?: string[];
  report?: {
    plain: { ok: boolean };
    contextProbe?: { detected?: number };
    cancelled?: true;
    timedOut?: true;
  };
  probe?: { detected?: number };
  stored: boolean;
}

async function createProvider(extra: Record<string, unknown> = {}): Promise<ProviderBody> {
  const res = await post(admin, '/api/admin/providers', {
    name: nextName(),
    apiFormat: 'chat_completions',
    baseUrl: fake.baseUrl,
    secret: SECRET,
    ...extra,
  });
  if (res.statusCode !== 201) throw new Error(`create provider: ${res.statusCode} ${res.body}`);
  return res.json<{ provider: ProviderBody }>().provider;
}

async function mapTiers(
  providerId: string,
  model = 'fake-model',
  over: Partial<TierMappingInput> & Record<string, unknown> = {},
): Promise<Res> {
  return put(admin, '/api/admin/tiers', {
    tiers: mapAllTiersToModel(providerId, model).map((t) => ({ ...t, ...over })),
  });
}

async function mapped(model = 'fake-model'): Promise<ProviderBody> {
  const provider = await createProvider();
  const res = await mapTiers(provider.id, model);
  if (res.statusCode !== 200) throw new Error(`map tiers: ${res.statusCode} ${res.body}`);
  effortCalls.length = 0;
  schemaCalls.length = 0;
  return provider;
}

async function tierRow(tier: string): Promise<Record<string, unknown>> {
  const { rows } = await db.owner.query('select * from model_tiers where tier = $1', [tier]);
  return rows[0] as Record<string, unknown>;
}

async function providerRow(id: string): Promise<Record<string, unknown>> {
  const { rows } = await db.owner.query('select * from model_providers where id = $1', [id]);
  return rows[0] as Record<string, unknown>;
}

async function maxAuditId(): Promise<number> {
  const { rows } = await db.owner.query<{ m: string }>(
    'select coalesce(max(id), 0)::text as m from audit_log',
  );
  return Number(rows[0]?.m);
}

interface AuditRow {
  id: string;
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  details: Record<string, unknown>;
}

async function auditSince(mark: number): Promise<AuditRow[]> {
  const { rows } = await db.owner.query<AuditRow>(
    `select id::text, actor_id, action, target_type, target_id, details from audit_log
      where id > $1 and (action like 'provider.%' or action like 'tier.%') order by audit_log.id`,
    [mark],
  );
  return rows;
}

const actions = (rows: AuditRow[]): string[] => rows.map((r) => r.action);

async function resetState(): Promise<void> {
  await db.owner.query('delete from model_tiers');
  await db.owner.query('delete from model_providers');
  fake.setScripts(healthy());
  fake.setWindow(undefined);
  fake.reset();
  runtime.client.clearEffortMemory();
  runtime.client.clearSchemaMemory();
  effortCalls.length = 0;
  schemaCalls.length = 0;
  runs.length = 0;
}

beforeAll(async () => {
  db = await createTestDb({ max: 10 });
  await addUser(db, U.admin, 'admin311', 'admin');
  await addUser(db, U.user, 'user311');
  admin = await signIn(db, U.admin);
  user = await signIn(db, U.user);
  fake = await startFakeLlm({ scripts: healthy() });
  const made = createModelRuntime({
    network: { caBundlePaths: [] },
    keys: { encryptionKey: KEY },
    ...createTierFlagHandlers({ pool: db.app, clock: systemClock }),
    httpDeps: { sleep: () => Promise.resolve() },
  });
  if (!made.ok) throw new Error(made.error.message);
  runtime = made.value;
  const client = {
    ...runtime.client,
    clearEffortMemory: (scope?: EffortMemoryScope) => {
      if (scope !== undefined) effortCalls.push(scope);
      runtime.client.clearEffortMemory(scope);
    },
    clearSchemaMemory: (scope?: EffortMemoryScope) => {
      if (scope !== undefined) schemaCalls.push(scope);
      runtime.client.clearSchemaMemory(scope);
    },
  };
  service = createProviderService({
    pool: db.app,
    clock: systemClock,
    keys: { encryptionKey: KEY },
    client,
    testBudgetMs: 60_000,
  });
  watched = {
    ...service,
    testProvider: (...args) => {
      const run = service.testProvider(...args);
      runs.push(run);
      return run;
    },
    testTiers: (...args) => {
      const run = service.testTiers(...args);
      runs.push(run);
      return run;
    },
  };
  const logStream = new Writable({
    write(chunk: Buffer, _enc, done) {
      logChunks.push(chunk.toString());
      done();
    },
  });
  app = buildApp({
    version: '1.0.0',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'debug',
    logStream,
    auth: createAuth({ pool: db.app, clock: systemClock }),
    providers: watched,
    rateLimit: { global: { max: 1_000_000, windowMs: 60_000 } },
  });
  await app.ready();
  // Everything the process prints during the tests, for the "no secret anywhere" check.
  // Spies without a replacement call through, so test output is unchanged.
  for (const stream of [process.stdout, process.stderr]) {
    outputSpies.push(jest.spyOn(stream, 'write'));
  }
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    outputSpies.push(jest.spyOn(console, method));
  }
  spies.push(...outputSpies);
});

afterAll(async () => {
  for (const spy of spies) spy.mockRestore();
  await app.close();
  await runtime.close();
  await fake.stop();
  await db.drop();
  clearRegisteredSecrets();
});

beforeEach(resetState);

// ---------------------------------------------------------------------------------------------

describe('access control (REQ-SEC-07#2, CSRF)', () => {
  const ID = '31100000-0000-4000-8000-0000000000aa';
  const routes: [string, string, string, unknown][] = [
    ['list providers', 'GET', '/api/admin/providers', undefined],
    [
      'create a provider',
      'POST',
      '/api/admin/providers',
      { name: 'X', apiFormat: 'responses', baseUrl: 'http://localhost:1/v1' },
    ],
    ['change a provider', 'PATCH', `/api/admin/providers/${ID}`, { name: 'Y' }],
    ['test a provider', 'POST', `/api/admin/providers/${ID}/test`, { model: 'm' }],
    ['read the tiers', 'GET', '/api/admin/tiers', undefined],
    ['set the tiers', 'PUT', '/api/admin/tiers', { tiers: [] }],
    ['test the tiers', 'POST', '/api/admin/tiers/test', {}],
  ];

  it.each(routes)('%s: no session is refused', async (_name, method, url, body) => {
    const res = await call(app, undefined, method as 'GET', url, body);
    expect([401, 403]).toContain(res.statusCode);
  });

  it.each(routes)('%s: a signed-in non-admin gets 403', async (_name, method, url, body) => {
    const res = await call(app, user, method as 'GET', url, body);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe('forbidden');
  });

  it.each(routes.filter((r) => r[1] !== 'GET'))(
    '%s: an admin without the CSRF token gets 403',
    async (_name, method, url, body) => {
      const res = await call(app, admin, method as 'POST', url, body, { csrf: false });
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe('csrf_failed');
    },
  );

  it('a non-admin cannot change a provider URL: 403 and the row is untouched', async () => {
    const provider = await createProvider();
    const res = await patch(user, `/api/admin/providers/${provider.id}`, {
      baseUrl: 'https://attacker.example/v1',
    });
    expect(res.statusCode).toBe(403);
    expect((await providerRow(provider.id)).base_url).toBe(provider.baseUrl);
  });

  it('answers no-store', async () => {
    const res = await get(admin, '/api/admin/providers');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('create, defaults and normalisation (REQ-PROV-01)', () => {
  it('applies the defaults of design 9.3 for each format', async () => {
    const chat = await createProvider({ apiFormat: 'chat_completions', secret: undefined });
    expect(chat).toMatchObject({
      kind: 'llm',
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      path: '/chat/completions',
      timeoutMs: 120000,
      maxRetries: 2,
      streamFormat: 'auto',
      secretSet: false,
      headersSet: false,
      extraBody: {},
      omitFields: [],
      reasoningPassbackField: null,
      capabilities: {},
      archivedAt: null,
    });
    const responses = await createProvider({ apiFormat: 'responses', secret: undefined });
    expect(responses.path).toBe('/responses');
  });

  it('keeps what was given and normalises the URL (lower-case scheme and host, no trailing slash)', async () => {
    const created = await createProvider({
      baseUrl: 'HTTP://LocalHost:4321/V1///',
      path: '/x/chat?api-version=2024-10-21',
      authHeader: 'api-key',
      authScheme: '',
      timeoutMs: 5000,
      maxRetries: 0,
      streamFormat: 'ndjson',
      extraBody: { top_k: 40, options: { num_ctx: 8192 } },
      omitFields: ['temperature'],
      reasoningPassbackField: 'reasoning_content',
    });
    expect(created).toMatchObject({
      baseUrl: 'http://localhost:4321/V1',
      path: '/x/chat?api-version=2024-10-21',
      authHeader: 'api-key',
      authScheme: '',
      timeoutMs: 5000,
      maxRetries: 0,
      streamFormat: 'ndjson',
      extraBody: { top_k: 40, options: { num_ctx: 8192 } },
      omitFields: ['temperature'],
      reasoningPassbackField: 'reasoning_content',
    });
    expect((await providerRow(created.id)).base_url).toBe('http://localhost:4321/V1');
  });

  it('lists providers, archived ones included, without any value of a secret', async () => {
    const a = await createProvider({ extraHeaders: { 'X-Org': HEADER_VALUE } });
    const res = await get(admin, '/api/admin/providers');
    const list = res.json<{ providers: ProviderBody[] }>().providers;
    expect(list.map((p) => p.id)).toEqual([a.id]);
    expect(list[0]).toMatchObject({ secretSet: true, headersSet: true });
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain(HEADER_VALUE);
    for (const key of ['secret', 'secretEnc', 'secret_enc', 'extraHeaders', 'extra_headers_enc']) {
      expect(list[0]).not.toHaveProperty(key);
    }
  });

  it('a duplicate name is 409 with a field error, archived providers included', async () => {
    const first = await createProvider({ name: 'Same Name' });
    const dup = await post(admin, '/api/admin/providers', {
      name: 'Same Name',
      apiFormat: 'responses',
      baseUrl: 'http://localhost:9/v1',
    });
    expect(dup.statusCode).toBe(409);
    expect(errorOf(dup)).toMatchObject({
      code: 'key_taken',
      fields: [{ path: 'name' }],
    });
    await patch(admin, `/api/admin/providers/${first.id}`, { archived: true });
    const again = await post(admin, '/api/admin/providers', {
      name: 'Same Name',
      apiFormat: 'responses',
      baseUrl: 'http://localhost:9/v1',
    });
    expect(again.statusCode).toBe(409);
    const { rows } = await db.owner.query('select count(*)::int as n from model_providers');
    expect((rows[0] as { n: number }).n).toBe(1);
  });

  it('two creates of one name at once: one 201 and one 409, never a 500', async () => {
    const body = { name: 'Race', apiFormat: 'responses', baseUrl: 'http://localhost:9/v1' };
    const results = await Promise.all([
      post(admin, '/api/admin/providers', body),
      post(admin, '/api/admin/providers', body),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });
});

describe('credentials outside the encrypted columns are refused (P3-04 carry-overs)', () => {
  const base = { name: 'Bad', apiFormat: 'chat_completions', baseUrl: 'http://localhost:9/v1' };
  const fieldsOf = (res: Res): string[] => (errorOf(res).fields ?? []).map((f) => f.path);

  it.each([
    ['userinfo', { baseUrl: 'https://user:topsecret@example.com/v1' }, 'baseUrl'],
    ['a user name only', { baseUrl: 'https://topsecret@example.com/v1' }, 'baseUrl'],
    ['a password only', { baseUrl: 'https://:topsecret@example.com/v1' }, 'baseUrl'],
    ['a query in the base URL', { baseUrl: 'https://example.com/v1?key=topsecret' }, 'baseUrl'],
    ['ftp', { baseUrl: 'ftp://example.com/v1' }, 'baseUrl'],
    ['no scheme', { baseUrl: 'example.com/v1' }, 'baseUrl'],
    ['no host', { baseUrl: 'http://' }, 'baseUrl'],
    ['a key in the path query', { path: '/chat?api_key=topsecret' }, 'path'],
    ['an encoded key name', { path: '/chat?%6Bey=topsecret' }, 'path'],
    ['a semicolon key', { path: '/chat?api-version=1;key=topsecret' }, 'path'],
    ['a token in the path query', { path: '/chat?access_token=topsecret' }, 'path'],
    ['a path without a slash', { path: 'chat' }, 'path'],
    ['a key in extra_body', { extraBody: { api_key: 'topsecret' } }, 'extraBody'],
    [
      'a nested token in extra_body',
      { extraBody: { options: { Token: 'topsecret' } } },
      'extraBody',
    ],
    ['a password in extra_body', { extraBody: { password: 'x' } }, 'extraBody'],
    ['Authorization in extra_body', { extraBody: { authorization: 'x' } }, 'extraBody'],
    ['bearer in extra_body', { extraBody: { bearer: 'x' } }, 'extraBody'],
    ['a secret in extra_body', { extraBody: { secret: 'x' } }, 'extraBody'],
    ['a bad header name', { extraHeaders: { 'bad name': 'topsecret' } }, 'extraHeaders'],
    ['a header with a line break', { extraHeaders: { 'X-A': 'a\r\nb' } }, 'extraHeaders'],
    ['an unknown field', { apiKey: 'topsecret' }, ''],
    ['a short timeout', { timeoutMs: 10 }, 'timeoutMs'],
  ])('rejects %s with a 422 field error', async (_name, extra, field) => {
    const before = await db.owner.query('select count(*)::int as n from model_providers');
    const res = await post(admin, '/api/admin/providers', { ...base, ...extra });
    expect(res.statusCode).toBe(422);
    expect(errorOf(res).code).toBe('validation_failed');
    expect(fieldsOf(res)).toContain(field);
    // The message never repeats what was rejected.
    expect(res.body).not.toContain('topsecret');
    const after = await db.owner.query('select count(*)::int as n from model_providers');
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('tells where a credential belongs, and that extra_body is not secret', async () => {
    const res = await post(admin, '/api/admin/providers', {
      ...base,
      extraBody: { api_key: 'x' },
    });
    const message = errorOf(res).fields?.[0]?.message ?? '';
    expect(message).toContain('Extra headers');
    expect(message).toContain('API key');
    expect(message).toContain('extra_body is not secret');
  });

  it('allows a plain ?api-version= and extra_body keys that only contain "tokens"', async () => {
    const res = await post(admin, '/api/admin/providers', {
      ...base,
      path: '/openai/deployments/d/chat/completions?api-version=2024-10-21',
      extraBody: { max_tokens: 100, thinking: { budget_tokens: 1000 } },
    });
    expect(res.statusCode).toBe(201);
  });

  it('applies the same checks to a PATCH', async () => {
    const provider = await createProvider();
    const url = `/api/admin/providers/${provider.id}`;
    for (const change of [
      { baseUrl: 'https://u:topsecret@example.com' },
      { path: '/x?%6Bey=1' },
      { extraBody: { token: 'x' } },
      { extraHeaders: { 'bad name': 'x' } },
    ]) {
      const res = await patch(admin, url, change);
      expect(res.statusCode).toBe(422);
    }
    expect((await providerRow(provider.id)).base_url).toBe(provider.baseUrl);
  });
});

describe('write-only secrets (REQ-PROV-10)', () => {
  it('stores the key and the headers as AES-256-GCM envelopes under the key of secrets.json', async () => {
    const created = await createProvider({ extraHeaders: { 'X-Org': HEADER_VALUE } });
    expect(created).toMatchObject({ secretSet: true, headersSet: true });
    const row = await providerRow(created.id);
    const secretEnc = (row.secret_enc as Buffer).toString('utf8');
    const headersEnc = (row.extra_headers_enc as Buffer).toString('utf8');
    expect(secretEnc.startsWith('v1:')).toBe(true);
    expect(headersEnc.startsWith('v1:')).toBe(true);
    expect(secretEnc.split(':')).toHaveLength(4);
    expect(secretEnc).not.toContain(SECRET);
    expect(decrypt(secretEnc, KEY)).toEqual({ ok: true, value: SECRET });
    expect(decrypt(headersEnc, KEY)).toEqual({
      ok: true,
      value: JSON.stringify({ 'X-Org': HEADER_VALUE }),
    });
    // Two encryptions of one value differ (a fresh IV each time).
    const second = await createProvider();
    const other = ((await providerRow(second.id)).secret_enc as Buffer).toString('utf8');
    expect(other).not.toBe(secretEnc);
  });

  it('keeps the key on a PATCH that does not mention it, replaces it, and clears it with null', async () => {
    const created = await createProvider();
    const url = `/api/admin/providers/${created.id}`;
    const before = ((await providerRow(created.id)).secret_enc as Buffer).toString('utf8');
    const renamed = await patch(admin, url, { name: 'Renamed' });
    expect(renamed.json<{ provider: ProviderBody }>().provider.secretSet).toBe(true);
    expect(((await providerRow(created.id)).secret_enc as Buffer).toString('utf8')).toBe(before);

    const replaced = await patch(admin, url, { secret: 'sk-new-0123456789abcdef' });
    expect(replaced.body).not.toContain('sk-new-0123456789abcdef');
    const after = ((await providerRow(created.id)).secret_enc as Buffer).toString('utf8');
    expect(decrypt(after, KEY)).toEqual({ ok: true, value: 'sk-new-0123456789abcdef' });

    const headers = await patch(admin, url, { extraHeaders: { 'X-Org': HEADER_VALUE } });
    expect(headers.json<{ provider: ProviderBody }>().provider.headersSet).toBe(true);
    const cleared = await patch(admin, url, { secret: null, extraHeaders: null });
    expect(cleared.json<{ provider: ProviderBody }>().provider).toMatchObject({
      secretSet: false,
      headersSet: false,
    });
    const row = await providerRow(created.id);
    expect(row.secret_enc).toBeNull();
    expect(row.extra_headers_enc).toBeNull();
  });

  it('shows the key nowhere: responses, logs, process output, audit rows and plain columns', async () => {
    const mark = await maxAuditId();
    const created = await createProvider({
      extraHeaders: { 'X-Org': HEADER_VALUE },
      extraBody: { top_k: 3 },
    });
    const url = `/api/admin/providers/${created.id}`;
    const responses: string[] = [];
    responses.push(JSON.stringify(created));
    responses.push((await get(admin, '/api/admin/providers')).body);
    responses.push((await patch(admin, url, { timeoutMs: 9000 })).body);
    responses.push((await patch(admin, url, { secret: SECRET + '-v2' })).body);
    // A rejected request that carried the secret.
    responses.push(
      (await post(admin, '/api/admin/providers', { name: nextName(), secret: SECRET, bad: 1 }))
        .body,
    );
    // A provider that answers 401 and echoes the key back, and a healthy run after it.
    fake.setScripts([
      {
        name: 'echo',
        match: { lastUser: 'Reply with the word OK.' },
        reply: (request) =>
          errorReply(401, {
            message: `Incorrect API key provided: ${String(request.headers.authorization).replace('Bearer ', '')}`,
          }),
      },
    ]);
    const echoed = await post(admin, `${url}/test`, { model: 'fake-model' });
    expect(echoed.statusCode).toBe(200);
    responses.push(echoed.body);
    expect(
      echoed.json<{ report: { plain: { ok: boolean; error?: string } } }>().report.plain,
    ).toMatchObject({
      ok: false,
    });
    fake.setScripts(healthy());
    responses.push((await post(admin, `${url}/test?probe=1`, { model: 'fake-model' })).body);
    await mapTiers(created.id);
    responses.push((await post(admin, '/api/admin/tiers/test', {})).body);
    responses.push((await get(admin, '/api/admin/tiers')).body);

    const haystacks = {
      responses: responses.join('\n'),
      logs: logChunks.join(''),
      output: processOutput(),
      audit: JSON.stringify((await db.owner.query('select * from audit_log')).rows),
      columns: JSON.stringify(
        (
          await db.owner.query(
            `select id, name, kind, api_format, base_url, path, auth_header, auth_scheme,
                    extra_body, omit_fields, stream_format, capabilities from model_providers`,
          )
        ).rows,
      ),
      tiers: JSON.stringify((await db.owner.query('select * from model_tiers')).rows),
    };
    for (const [where, text] of Object.entries(haystacks)) {
      for (const secret of [SECRET, HEADER_VALUE, SECRET + '-v2']) {
        expect([where, text.includes(secret)]).toEqual([where, false]);
      }
    }
    // The captured logs are not empty (the check has something to look through).
    expect(haystacks.logs.length).toBeGreaterThan(500);
    expect((await auditSince(mark)).length).toBeGreaterThan(3);
  });

  it('a provider that echoes the key in an error: the test result masks it', async () => {
    const created = await createProvider();
    fake.setScripts([
      {
        match: { lastUser: 'Reply with the word OK.' },
        reply: (request) =>
          errorReply(400, {
            message: `Bad key ${String(request.headers.authorization).replace('Bearer ', '')}`,
          }),
      },
    ]);
    const res = await post(admin, `/api/admin/providers/${created.id}/test`, {
      model: 'fake-model',
    });
    expect(res.body).not.toContain(SECRET);
    // The client reports a fixed sentence, never the provider's text, so the key cannot come back.
    expect(res.json<{ report: { plain: { ok: boolean } } }>().report.plain.ok).toBe(false);
  });
});

describe('PATCH, archive and restore', () => {
  it('404 for an unknown or malformed id, 422 for an empty change', async () => {
    expect(
      (
        await patch(admin, '/api/admin/providers/31100000-0000-4000-8000-0000000000ff', {
          name: 'x',
        })
      ).statusCode,
    ).toBe(404);
    expect((await patch(admin, '/api/admin/providers/not-a-uuid', { name: 'x' })).statusCode).toBe(
      404,
    );
    const provider = await createProvider();
    expect((await patch(admin, `/api/admin/providers/${provider.id}`, {})).statusCode).toBe(422);
  });

  it('changes fields and keeps the default path in step with the format', async () => {
    const provider = await createProvider();
    const url = `/api/admin/providers/${provider.id}`;
    const changed = await patch(admin, url, {
      apiFormat: 'responses',
      baseUrl: 'HTTP://Example.COM/v2/',
      streamFormat: 'off',
    });
    expect(changed.json<{ provider: ProviderBody }>().provider).toMatchObject({
      apiFormat: 'responses',
      path: '/responses',
      baseUrl: 'http://example.com/v2',
      streamFormat: 'off',
    });
    // A path that was set by hand stays.
    await patch(admin, url, { path: '/custom' });
    const back = await patch(admin, url, { apiFormat: 'chat_completions' });
    expect(back.json<{ provider: ProviderBody }>().provider.path).toBe('/custom');
  });

  it('archives instead of deleting, restores, and an archived name stays taken', async () => {
    const provider = await createProvider();
    const url = `/api/admin/providers/${provider.id}`;
    const archived = await patch(admin, url, { archived: true });
    expect(archived.statusCode).toBe(200);
    expect(archived.json<{ provider: ProviderBody }>().provider.archivedAt).not.toBeNull();
    const listed = (await get(admin, '/api/admin/providers')).json<{ providers: ProviderBody[] }>();
    expect(listed.providers.find((p) => p.id === provider.id)?.archivedAt).not.toBeNull();
    const restored = await patch(admin, url, { archived: false });
    expect(restored.json<{ provider: ProviderBody }>().provider.archivedAt).toBeNull();
  });

  it('archiving a provider that a tier uses is 409 with a clear message; nothing changes', async () => {
    const provider = await mapped();
    const res = await patch(admin, `/api/admin/providers/${provider.id}`, { archived: true });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('invalid_state');
    expect(errorOf(res).message).toContain('used by a model tier');
    expect((await providerRow(provider.id)).archived_at).toBeNull();
  });

  it('turning a provider that a tier uses into a transcription provider is 409', async () => {
    const provider = await mapped();
    const res = await patch(admin, `/api/admin/providers/${provider.id}`, {
      kind: 'transcription',
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).message).toContain('used by a model tier');
    expect((await providerRow(provider.id)).kind).toBe('llm');
  });

  it('a name already taken by another provider is 409 with a field error', async () => {
    await createProvider({ name: 'Taken' });
    const other = await createProvider();
    const res = await patch(admin, `/api/admin/providers/${other.id}`, { name: 'Taken' });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).fields?.[0]?.path).toBe('name');
  });
});

describe('tiers: GET, PUT and modelConnected (REQ-PROV-04)', () => {
  it('a new instance is not connected: no rows is an answer, not an error', async () => {
    const res = await get(admin, '/api/admin/tiers');
    expect(res.statusCode).toBe(200);
    expect(res.json<TiersBody>()).toEqual({ tiers: [], modelConnected: false });
    expect(await modelConnected(poolQueryable(db.app))).toBe(false);
    expect(await service.modelConnected()).toBe(false);
    expect(await loadTierCallConfig(poolQueryable(db.app), 'writer')).toBeUndefined();
  });

  it('upserts all three tiers in one call and reports modelConnected', async () => {
    const provider = await createProvider();
    const res = await put(admin, '/api/admin/tiers', {
      tiers: [
        { tier: 'planner', providerId: provider.id, model: 'big' },
        { tier: 'triage', providerId: provider.id, model: 'small' },
        { tier: 'writer', providerId: provider.id, model: 'mid', reasoningEffort: 'high' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<TiersBody>();
    expect(body.modelConnected).toBe(true);
    // Defaults: efforts triage none, writer low, planner medium; window 32768.
    expect(body.tiers.map((t) => [t.tier, t.model, t.reasoningEffort, t.contextWindow])).toEqual([
      ['triage', 'small', 'none', 32768],
      ['writer', 'mid', 'high', 32768],
      ['planner', 'big', 'medium', 32768],
    ]);
    expect(await modelConnected(poolQueryable(db.app))).toBe(true);
    expect((await get(admin, '/api/admin/tiers')).json<TiersBody>().modelConnected).toBe(true);
    const config = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    expect(config).toMatchObject({
      tier: 'writer',
      model: 'mid',
      reasoningEffortSupported: null,
      jsonSchemaMode: null,
    });
    expect(config?.provider.baseUrl).toBe(provider.baseUrl);
  });

  it('is not connected while a tier row is missing, and again connected when it is back', async () => {
    const provider = await mapped();
    await db.owner.query("delete from model_tiers where tier = 'planner'");
    expect(await modelConnected(poolQueryable(db.app))).toBe(false);
    expect((await get(admin, '/api/admin/tiers')).json<TiersBody>()).toMatchObject({
      modelConnected: false,
    });
    expect(await loadTierCallConfig(poolQueryable(db.app), 'planner')).toBeUndefined();
    await mapTiers(provider.id);
    expect(await modelConnected(poolQueryable(db.app))).toBe(true);
  });

  it('three providers for three tiers; a transcription provider never counts', async () => {
    const a = await createProvider();
    const b = await createProvider();
    const c = await createProvider();
    const res = await put(admin, '/api/admin/tiers', {
      tiers: [
        { tier: 'triage', providerId: a.id, model: 'm1' },
        { tier: 'writer', providerId: b.id, model: 'm2' },
        { tier: 'planner', providerId: c.id, model: 'm3' },
      ],
    });
    expect(res.json<TiersBody>().tiers.map((t) => t.providerId)).toEqual([a.id, b.id, c.id]);
  });

  it('refuses a transcription provider with 409, and writes none of the three rows', async () => {
    const llm = await mapped();
    const voice = await createProvider({ kind: 'transcription' });
    const res = await put(admin, '/api/admin/tiers', {
      tiers: [
        { tier: 'triage', providerId: llm.id, model: 'changed' },
        { tier: 'writer', providerId: llm.id, model: 'changed' },
        { tier: 'planner', providerId: voice.id, model: 'm' },
      ],
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('invalid_state');
    expect(errorOf(res).message).toContain('kind llm');
    expect((await tierRow('triage')).model).toBe('fake-model');
  });

  it('refuses an archived provider with 409', async () => {
    await mapped();
    const spare = await createProvider();
    await patch(admin, `/api/admin/providers/${spare.id}`, { archived: true });
    const res = await mapTiers(spare.id, 'm');
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).message).toContain('archived');
  });

  it('refuses an unknown provider (422 with the tier index) and an incomplete mapping', async () => {
    const provider = await createProvider();
    const unknown = await put(admin, '/api/admin/tiers', {
      tiers: mapAllTiersToModel(provider.id, 'm').map((t, i) =>
        i === 1 ? { ...t, providerId: '31100000-0000-4000-8000-0000000000ee' } : t,
      ),
    });
    expect(unknown.statusCode).toBe(422);
    expect(errorOf(unknown).fields?.[0]?.path).toBe('tiers.1.providerId');
    const two = await put(admin, '/api/admin/tiers', {
      tiers: mapAllTiersToModel(provider.id, 'm').slice(0, 2),
    });
    expect(two.statusCode).toBe(422);
    const twice = await put(admin, '/api/admin/tiers', {
      tiers: [...mapAllTiersToModel(provider.id, 'm').slice(0, 2)].concat([
        mapAllTiersToModel(provider.id, 'm')[0] as TierMappingInput,
      ]),
    });
    expect(twice.statusCode).toBe(422);
    const { rows } = await db.owner.query('select count(*)::int as n from model_tiers');
    expect((rows[0] as { n: number }).n).toBe(0);
  });

  it('a change of model resets what was learned; the same model keeps it; an Admin can set it', async () => {
    const provider = await mapped('fake-model');
    await db.owner.query(
      `update model_tiers set reasoning_effort_supported = false, json_schema_mode = 'prompt_only'`,
    );
    await mapTiers(provider.id, 'fake-model');
    expect(await tierRow('writer')).toMatchObject({
      reasoning_effort_supported: false,
      json_schema_mode: 'prompt_only',
    });
    await mapTiers(provider.id, 'another-model');
    expect(await tierRow('writer')).toMatchObject({
      reasoning_effort_supported: null,
      json_schema_mode: null,
    });
    await db.owner.query(`update model_tiers set reasoning_effort_supported = false`);
    await mapTiers(provider.id, 'another-model', { reasoningEffortSupported: true });
    expect((await tierRow('writer')).reasoning_effort_supported).toBe(true);
  });

  it('detected_context survives an edit of the same mapping and is cleared by a new provider, model or window', async () => {
    const provider = await mapped('fake-model');
    const set = (): Promise<unknown> =>
      db.owner.query('update model_tiers set detected_context = 12000');
    await set();
    await mapTiers(provider.id, 'fake-model', { maxOutputTokens: 2000, reasoningEffort: 'low' });
    expect((await tierRow('writer')).detected_context).toBe(12000);
    await mapTiers(provider.id, 'new-model');
    expect((await tierRow('writer')).detected_context).toBeNull();
    await set();
    await mapTiers(provider.id, 'new-model', { contextWindow: 16384 });
    expect((await tierRow('writer')).detected_context).toBeNull();
    await set();
    const other = await createProvider();
    await mapTiers(other.id, 'new-model', { contextWindow: 16384 });
    expect((await tierRow('writer')).detected_context).toBeNull();
  });

  it('the Ollama preset maps all three tiers to one model in one call', async () => {
    const provider = await createProvider({ name: 'Ollama' });
    const res = await put(admin, '/api/admin/tiers', {
      tiers: mapAllTiersToModel(provider.id, 'qwen3:14b'),
    });
    expect(res.statusCode).toBe(200);
    for (const t of res.json<TiersBody>().tiers) {
      expect(t).toMatchObject({
        model: 'qwen3:14b',
        reasoningEffort: 'none',
        contextWindow: 32768,
        providerId: provider.id,
      });
    }
  });
});

describe('audit rows hold ids, enums and counts only (REQ-SEC-06)', () => {
  it('writes a row for each change, in the same transaction, with the actor', async () => {
    const mark = await maxAuditId();
    const provider = await createProvider({ extraHeaders: { 'X-Org': HEADER_VALUE } });
    await patch(admin, `/api/admin/providers/${provider.id}`, { timeoutMs: 7000, maxRetries: 1 });
    await patch(admin, `/api/admin/providers/${provider.id}`, { secret: 'sk-other-0123456789' });
    await mapTiers(provider.id);
    await patch(admin, `/api/admin/providers/${provider.id}`, { archived: true }); // 409: used
    const spare = await createProvider();
    await patch(admin, `/api/admin/providers/${spare.id}`, { archived: true });
    const rows = await auditSince(mark);
    expect(actions(rows)).toEqual([
      'provider.created',
      'provider.secret_set',
      'provider.updated',
      'provider.secret_set',
      'tier.updated',
      'tier.updated',
      'tier.updated',
      'provider.created',
      'provider.secret_set',
      'provider.deactivated',
    ]);
    expect(rows[0]).toMatchObject({
      actor_id: U.admin,
      target_type: 'provider',
      target_id: provider.id,
      details: { providerId: provider.id, kind: 'llm' },
    });
    expect(rows[2]?.details).toEqual({ providerId: provider.id, fieldCount: 2 });
    expect(rows[4]).toMatchObject({
      target_type: 'tier',
      details: { providerId: provider.id, reason: 'mapped' },
    });
    // Every value is an id, an enum word or a count: nothing that could hold free text.
    const allowed = /^(?:[0-9a-f-]{36}|llm|transcription|triage|writer|planner|mapped|\d+)$/;
    for (const row of rows) {
      for (const value of Object.values(row.details)) {
        expect([row.action, String(value), allowed.test(String(value))]).toEqual([
          row.action,
          String(value),
          true,
        ]);
      }
    }
    expect(JSON.stringify(rows)).not.toContain(HEADER_VALUE);
    expect(JSON.stringify(rows)).not.toContain('sk-other');
    expect(JSON.stringify(rows)).not.toContain(provider.name);
  });

  it('a PATCH that changes nothing writes nothing', async () => {
    const provider = await createProvider();
    const mark = await maxAuditId();
    const res = await patch(admin, `/api/admin/providers/${provider.id}`, {
      name: provider.name,
      timeoutMs: provider.timeoutMs,
      extraBody: {},
    });
    expect(res.statusCode).toBe(200);
    expect(await auditSince(mark)).toEqual([]);
  });

  it('a PUT that changes nothing writes no tier row', async () => {
    const provider = await mapped();
    const mark = await maxAuditId();
    await mapTiers(provider.id);
    expect(await auditSince(mark)).toEqual([]);
  });
});

describe('every provider or tier update forgets the fallback memory (D4-L2, schema)', () => {
  const tiersOf = (calls: EffortMemoryScope[]): string[] =>
    [...new Set(calls.map((c) => c.tier ?? '-'))].sort();

  it('a provider update clears effort and schema memory for every tier of the provider', async () => {
    const provider = await mapped();
    await patch(admin, `/api/admin/providers/${provider.id}`, { timeoutMs: 8000 });
    expect(tiersOf(effortCalls)).toEqual(['planner', 'triage', 'writer']);
    expect(tiersOf(schemaCalls)).toEqual(['planner', 'triage', 'writer']);
    expect(
      effortCalls.every((c) => c.baseUrl === provider.baseUrl && c.model === 'fake-model'),
    ).toBe(true);
    expect(effortCalls[0]?.path).toBe('/chat/completions');
  });

  it('a provider update that changes the URL clears the old and the new address', async () => {
    const provider = await mapped();
    await patch(admin, `/api/admin/providers/${provider.id}`, {
      baseUrl: 'http://127.0.0.1:1/v1',
    });
    expect(new Set(effortCalls.map((c) => c.baseUrl))).toEqual(
      new Set([provider.baseUrl, 'http://127.0.0.1:1/v1']),
    );
  });

  it('a no-op update still clears; an unknown provider clears nothing', async () => {
    const provider = await mapped();
    await patch(admin, `/api/admin/providers/${provider.id}`, { name: provider.name });
    expect(effortCalls).toHaveLength(3);
    effortCalls.length = 0;
    await patch(admin, '/api/admin/providers/31100000-0000-4000-8000-0000000000ff', { name: 'x' });
    expect(effortCalls).toEqual([]);
  });

  it('a rejected update clears nothing', async () => {
    const provider = await mapped();
    await patch(admin, `/api/admin/providers/${provider.id}`, { archived: true });
    expect(effortCalls).toEqual([]);
    expect(schemaCalls).toEqual([]);
  });

  it('a tier PUT clears all three tiers, the old mapping and the new', async () => {
    const provider = await mapped('old-model');
    await mapTiers(provider.id, 'new-model');
    expect(tiersOf(effortCalls)).toEqual(['planner', 'triage', 'writer']);
    expect(new Set(effortCalls.map((c) => c.model))).toEqual(new Set(['old-model', 'new-model']));
    expect(tiersOf(schemaCalls)).toEqual(['planner', 'triage', 'writer']);
  });

  it('an Admin re-enable of reasoning_effort_supported clears the memory, and the field is sent again', async () => {
    const provider = await mapped();
    fake.setScripts(healthy([REJECT_EFFORT]));
    const config = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (config === undefined) throw new Error('no config');
    const first = await runtime.client.complete(config, modelRequest({ reasoningEffort: 'low' }));
    expect(first.ok).toBe(true);
    // The port recorded the fallback on the tier row, and an audit row says the system did it.
    expect((await tierRow('writer')).reasoning_effort_supported).toBe(false);
    expect(fake.requests.filter(hasEffort)).toHaveLength(1);

    // The provider now accepts the field, but the process remembers the rejection...
    fake.setScripts(healthy());
    fake.reset();
    const flagged = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (flagged === undefined) throw new Error('no config');
    expect(flagged.reasoningEffortSupported).toBe(false);
    await runtime.client.complete(flagged, modelRequest({ reasoningEffort: 'low' }));
    expect(fake.requests.filter(hasEffort)).toHaveLength(0);

    // ...until the Admin re-enables it.
    const res = await mapTiers(provider.id, 'fake-model', { reasoningEffortSupported: null });
    expect(res.statusCode).toBe(200);
    expect((await tierRow('writer')).reasoning_effort_supported).toBeNull();
    expect(effortCalls.some((c) => c.tier === 'writer')).toBe(true);
    const enabled = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (enabled === undefined) throw new Error('no config');
    fake.reset();
    await runtime.client.complete(enabled, modelRequest({ reasoningEffort: 'low' }));
    expect(fake.requests.filter(hasEffort)).toHaveLength(1);
  });
});

describe('the ModelClient handler ports write model_tiers (D4-L2, P3-09)', () => {
  const SCHEMA = {
    name: 'out',
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        count: { type: 'integer' },
        note: { type: ['string', 'null'] },
      },
      required: ['title', 'count', 'note'],
      additionalProperties: false,
    },
  };

  it('onReasoningEffortUnsupported records false on that tier only, with a system audit row', async () => {
    await mapped();
    const mark = await maxAuditId();
    fake.setScripts(healthy([REJECT_EFFORT]));
    const config = await loadTierCallConfig(poolQueryable(db.app), 'planner');
    if (config === undefined) throw new Error('no config');
    const res = await runtime.client.complete(config, modelRequest({ reasoningEffort: 'medium' }));
    expect(res.ok).toBe(true);
    expect((await tierRow('planner')).reasoning_effort_supported).toBe(false);
    expect((await tierRow('writer')).reasoning_effort_supported).toBeNull();
    expect((await tierRow('triage')).reasoning_effort_supported).toBeNull();
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'tier.updated',
      actor_id: null,
      target_type: 'tier',
      details: { tier: 'planner', reason: 'effort_unsupported', bySystem: true },
    });
  });

  it('it does not write again when the flag is already set', async () => {
    await mapped();
    await db.owner.query(`update model_tiers set reasoning_effort_supported = false`);
    const mark = await maxAuditId();
    const config = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (config === undefined) throw new Error('no config');
    // The tier row says false, so the field is not even sent; call the port path with a stale config.
    fake.setScripts(healthy([REJECT_EFFORT]));
    await runtime.client.complete(
      { ...config, reasoningEffortSupported: null },
      modelRequest({ reasoningEffort: 'low' }),
    );
    expect(await auditSince(mark)).toEqual([]);
  });

  it('onJsonSchemaUnsupported records prompt_only; the next config carries it; an Admin reset sends native again', async () => {
    const provider = await mapped();
    fake.setScripts(healthy([REJECT_SCHEMA]));
    const mark = await maxAuditId();
    const config = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (config === undefined) throw new Error('no config');
    const request = modelRequest({ responseSchema: SCHEMA, reasoningEffort: 'none' });
    const first = await runtime.client.complete(config, request);
    expect(first.ok).toBe(true);
    expect((await tierRow('writer')).json_schema_mode).toBe('prompt_only');
    expect((await tierRow('planner')).json_schema_mode).toBeNull();
    expect((await auditSince(mark))[0]).toMatchObject({
      actor_id: null,
      details: { tier: 'writer', reason: 'schema_prompt_only', bySystem: true },
    });

    // The next call reads the tier row: the schema is not sent natively any more.
    fake.setScripts(healthy());
    fake.reset();
    const flagged = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (flagged === undefined) throw new Error('no config');
    expect(flagged.jsonSchemaMode).toBe('prompt_only');
    await runtime.client.complete(flagged, request);
    expect(fake.requests.filter(hasSchemaField)).toHaveLength(0);

    // An Admin reset (null) clears the memory too, so native is tried again.
    await mapTiers(provider.id, 'fake-model', { jsonSchemaMode: null });
    expect(schemaCalls.some((c) => c.tier === 'writer')).toBe(true);
    const reset = await loadTierCallConfig(poolQueryable(db.app), 'writer');
    if (reset === undefined) throw new Error('no config');
    expect(reset.jsonSchemaMode).toBeNull();
    fake.reset();
    await runtime.client.complete(reset, request);
    expect(fake.requests.filter(hasSchemaField)).toHaveLength(1);
  });
});

describe('Test connection of a provider (REQ-PROV-04, design 9.7)', () => {
  interface TestBody {
    report: {
      plain: { ok: boolean; error?: string };
      toolCall: { passed: number };
      contextProbe?: { detected?: number; step?: number };
      capabilities: Record<string, unknown>;
      cancelled?: true;
      timedOut?: true;
    };
    stored: boolean;
  }

  it('persists capabilities in one write with an audit row; a repeat changes nothing', async () => {
    const provider = await createProvider();
    const mark = await maxAuditId();
    const res = await post(admin, `/api/admin/providers/${provider.id}/test`, {
      model: 'fake-model',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<TestBody>();
    expect(body.stored).toBe(true);
    expect(body.report.plain.ok).toBe(true);
    expect(body.report.toolCall.passed).toBe(3);
    const expected = { toolCallsReliable: true, jsonSchemaMode: 'native', streaming: 'sse' };
    expect(body.report.capabilities).toEqual(expected);
    const row = await providerRow(provider.id);
    // The time of the test is stored with what it learned (P3-31: "last tested").
    expect(row.capabilities).toEqual({ ...expected, testedAt: anyString });
    const stored = row.capabilities as Record<string, unknown>;
    const firstTestedAt = String(stored.testedAt);
    expect(new Date(firstTestedAt).toISOString()).toBe(firstTestedAt);
    // A test result is not a settings change: updated_at stays.
    expect((row.updated_at as Date).toISOString()).toBe(provider.updatedAt);
    const rows = await auditSince(mark);
    expect(rows.map((r) => [r.action, r.details])).toEqual([
      ['provider.updated', { providerId: provider.id, fieldCount: 3 }],
    ]);
    // 1 plain + 3 trials of 2 calls + 1 schema + 1 stream.
    expect(fake.requests).toHaveLength(9);
    // Age the stored time, so a repeat that learns the same values must still move it.
    await db.owner.query(
      `update model_providers set capabilities = jsonb_set(capabilities, '{testedAt}', '"2020-01-01T00:00:00.000Z"') where id = $1`,
      [provider.id],
    );
    await post(admin, `/api/admin/providers/${provider.id}/test`, { model: 'fake-model' });
    expect(await auditSince(mark)).toHaveLength(1);
    // The repeat moved only the time: no new audit row, a later (or equal) testedAt, and the list shows it.
    const again = String(
      ((await providerRow(provider.id)).capabilities as Record<string, unknown>).testedAt,
    );
    expect(again).not.toBe('2020-01-01T00:00:00.000Z');
    expect(Date.parse(again)).toBeGreaterThanOrEqual(Date.parse(firstTestedAt));
    const listed = await get(admin, '/api/admin/providers');
    const view = listed
      .json<{ providers: Array<{ id: string; capabilities: Record<string, unknown> }> }>()
      .providers.find((p) => p.id === provider.id);
    expect(view?.capabilities.testedAt).toBe(again);
  });

  it('absent fields keep their old values', async () => {
    const provider = await createProvider({ streamFormat: 'off' });
    await db.owner.query(`update model_providers set capabilities = $2::jsonb where id = $1`, [
      provider.id,
      JSON.stringify({ streaming: 'ndjson', custom: 7 }),
    ]);
    await post(admin, `/api/admin/providers/${provider.id}/test`, { model: 'fake-model' });
    // stream_format off: the stream check is skipped and learns nothing.
    expect((await providerRow(provider.id)).capabilities).toEqual({
      streaming: 'ndjson',
      custom: 7,
      toolCallsReliable: true,
      jsonSchemaMode: 'native',
      testedAt: anyString,
    });
  });

  it('probe=1 runs the context probe and reports what it found', async () => {
    const provider = await createProvider();
    fake.setWindow(16384);
    const res = await post(admin, `/api/admin/providers/${provider.id}/test?probe=1`, {
      model: 'fake-model',
      contextWindow: 32768,
    });
    expect(res.json<TestBody>().report.contextProbe).toMatchObject({ detected: 15400, step: 50 });
  });

  it('an auth failure concludes nothing and stores nothing', async () => {
    const provider = await createProvider();
    fake.setScripts([{ reply: errorReply(401, { message: 'Invalid key.' }) }]);
    const mark = await maxAuditId();
    const res = await post(admin, `/api/admin/providers/${provider.id}/test`, {
      model: 'fake-model',
    });
    expect(res.json<TestBody>().report.plain.ok).toBe(false);
    expect((await providerRow(provider.id)).capabilities).toEqual({});
    expect(await auditSince(mark)).toEqual([]);
  });

  it('404 for an unknown provider, 409 for a transcription provider, 422 without a model', async () => {
    const voice = await createProvider({ kind: 'transcription' });
    expect(
      (
        await post(admin, '/api/admin/providers/31100000-0000-4000-8000-0000000000ff/test', {
          model: 'm',
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await post(admin, `/api/admin/providers/${voice.id}/test`, { model: 'm' })).statusCode,
    ).toBe(409);
    expect((await post(admin, `/api/admin/providers/${voice.id}/test`, {})).statusCode).toBe(422);
  });

  it('clears the memory of every tier of the provider after a test, not only the tested one', async () => {
    const provider = await mapped();
    await post(admin, `/api/admin/providers/${provider.id}/test`, { model: 'fake-model' });
    expect([...new Set(effortCalls.map((c) => c.tier))].sort()).toEqual(
      expect.arrayContaining(['planner', 'triage', 'writer']),
    );
    expect([...new Set(schemaCalls.map((c) => c.tier))].sort()).toEqual(
      expect.arrayContaining(['planner', 'triage', 'writer']),
    );
  });

  describe('a cancelled or timed-out test persists nothing', () => {
    /** POSTs to the live server and hangs up once the fake has the first request. */
    async function hangUpDuring(path: string, body: unknown): Promise<void> {
      const listening = app.server.address();
      if (listening === null) await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as AddressInfo).port;
      const payload = JSON.stringify(body);
      await new Promise<void>((resolve) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path,
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              cookie: admin.cookie,
              'x-csrf-token': admin.csrf,
              origin: `http://127.0.0.1:${port}`,
            },
          },
          () => undefined,
        );
        request.on('error', () => undefined);
        request.write(payload);
        request.end();
        const poll = setInterval(() => {
          if (fake.requests.length >= 1) {
            clearInterval(poll);
            request.destroy();
            resolve();
          }
        }, 20);
      });
    }

    /** The service run that the route started; it must end long before the 60 s test budget. */
    async function runEndsQuickly(): Promise<unknown> {
      const hungUp = Date.now();
      expect(runs).toHaveLength(1);
      const outcome = await Promise.race([
        runs[0],
        new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 2000)),
      ]);
      expect(outcome).not.toBe('still running');
      expect(Date.now() - hungUp).toBeLessThan(2000);
      return outcome;
    }

    it('a client that disconnects aborts the provider test: it ends at once, cancelled, nothing stored', async () => {
      const provider = await mapped();
      fake.setScripts([{ name: 'hang', reply: { hang: true } }]);
      const mark = await maxAuditId();
      await hangUpDuring(`/api/admin/providers/${provider.id}/test`, { model: 'fake-model' });
      const outcome = (await runEndsQuickly()) as Awaited<
        ReturnType<ProviderService['testProvider']>
      >;
      expect(outcome.ok && outcome.value.report.cancelled).toBe(true);
      expect(outcome.ok && outcome.value.stored).toBe(false);
      expect(fake.requests).toHaveLength(1);
      expect((await providerRow(provider.id)).capabilities).toEqual({});
      expect(await auditSince(mark)).toEqual([]);
    });

    it('a client that disconnects aborts the tier test the same way', async () => {
      await mapped();
      fake.setScripts([{ name: 'hang', reply: { hang: true } }]);
      const mark = await maxAuditId();
      await hangUpDuring('/api/admin/tiers/test', {});
      const outcome = (await runEndsQuickly()) as Awaited<ReturnType<ProviderService['testTiers']>>;
      expect(outcome.ok && outcome.value.results.some((r) => r.report?.cancelled === true)).toBe(
        true,
      );
      expect(outcome.ok && outcome.value.results.every((r) => !r.stored)).toBe(true);
      expect(await tierRow('writer')).toMatchObject({
        reasoning_effort_supported: null,
        json_schema_mode: null,
      });
      expect(await auditSince(mark)).toEqual([]);
    });

    it('a test that runs out of its time budget is marked timedOut and stores nothing', async () => {
      const provider = await createProvider();
      const slow = createProviderService({
        pool: db.app,
        clock: systemClock,
        keys: { encryptionKey: KEY },
        client: runtime.client,
        testBudgetMs: 150,
      });
      fake.setScripts([{ name: 'slow', reply: { delayMs: 3000, text: 'OK' } }]);
      const mark = await maxAuditId();
      const result = await slow.testProvider(U.admin, provider.id, { model: 'fake-model' });
      expect(result.ok && result.value.report.timedOut).toBe(true);
      expect(result.ok && result.value.stored).toBe(false);
      expect((await providerRow(provider.id)).capabilities).toEqual({});
      expect(await auditSince(mark)).toEqual([]);
    });

    it('an aborted signal given to the service stores nothing either', async () => {
      const provider = await createProvider();
      fake.setScripts([{ name: 'slow', reply: { delayMs: 3000, text: 'OK' } }]);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const result = await service.testProvider(
        U.admin,
        provider.id,
        { model: 'fake-model' },
        { signal: controller.signal },
      );
      expect(result.ok && result.value.report.cancelled).toBe(true);
      expect(result.ok && result.value.stored).toBe(false);
      expect((await providerRow(provider.id)).capabilities).toEqual({});
    });
  });
});

describe('Test connection of the tiers', () => {
  interface TiersTestBody extends TiersBody {
    results: TestItem[];
  }
  const run = async (query = ''): Promise<TiersTestBody> => {
    const res = await post(admin, `/api/admin/tiers/test${query}`, {});
    if (res.statusCode !== 200) throw new Error(`${res.statusCode} ${res.body}`);
    return res.json<TiersTestBody>();
  };

  it('tests one model once, stores the tier learnings and the capabilities, and reports modelConnected', async () => {
    const provider = await mapped();
    await db.owner.query(`update model_tiers set reasoning_effort_supported = false`);
    const mark = await maxAuditId();
    const body = await run();
    expect(fake.requests).toHaveLength(9);
    expect(body.modelConnected).toBe(true);
    expect(body.results.map((r) => [r.tier, r.stored])).toEqual([
      ['planner', true],
      ['triage', true],
      ['writer', true],
    ]);
    expect(body.results[0]?.sharedWith?.slice().sort()).toEqual(['planner', 'triage', 'writer']);
    // The re-enable: the provider took the field, so the flag is true again.
    for (const tier of ['triage', 'writer', 'planner']) {
      expect(await tierRow(tier)).toMatchObject({
        reasoning_effort_supported: true,
        json_schema_mode: 'native',
      });
    }
    expect((await providerRow(provider.id)).capabilities).toEqual({
      toolCallsReliable: true,
      jsonSchemaMode: 'native',
      streaming: 'sse',
      testedAt: anyString,
    });
    const rows = await auditSince(mark);
    expect(rows.filter((r) => r.action === 'tier.updated')).toHaveLength(3);
    expect(rows.filter((r) => r.action === 'provider.updated')).toHaveLength(1);
    expect(rows.every((r) => r.actor_id === U.admin)).toBe(true);
    // After a test every tier of the provider starts clean.
    expect([...new Set(effortCalls.map((c) => c.tier))].sort()).toEqual([
      'planner',
      'triage',
      'writer',
    ]);
  });

  it('flags a tier whose provider rejects the field, and the schema fallback', async () => {
    await mapped();
    fake.setScripts(healthy([REJECT_EFFORT, REJECT_SCHEMA]));
    await run();
    // The provider refused the effort field itself, so the tiers on this model are flagged.
    // (The preset gives all three tiers one effort, so the verdict carries to each of them.)
    for (const tier of ['triage', 'writer', 'planner']) {
      expect((await tierRow(tier)).reasoning_effort_supported).toBe(false);
    }
    // The schema verdict is about the model, so it holds for every tier of the group.
    for (const tier of ['triage', 'writer', 'planner']) {
      expect((await tierRow(tier)).json_schema_mode).toBe('prompt_only');
    }
  });

  it('merges capabilities conservatively when tiers use different models of one provider', async () => {
    const provider = await createProvider();
    const res = await put(admin, '/api/admin/tiers', {
      tiers: [
        { tier: 'triage', providerId: provider.id, model: 'good-model' },
        { tier: 'writer', providerId: provider.id, model: 'good-model' },
        { tier: 'planner', providerId: provider.id, model: 'weak-model' },
      ],
    });
    expect(res.statusCode).toBe(200);
    fake.setScripts(
      healthy([
        // The weak model neither calls tools nor takes a native schema.
        { match: { model: 'weak-model', tool: 'record_number' }, reply: textReply('no tools') },
        {
          match: { model: 'weak-model', where: hasSchemaField },
          reply: errorReply(400, { message: "Unknown parameter: 'response_format'." }),
        },
      ]),
    );
    const body = await run();
    expect(body.results.every((r) => r.stored)).toBe(true);
    expect((await providerRow(provider.id)).capabilities).toEqual({
      toolCallsReliable: false,
      jsonSchemaMode: 'prompt_only',
      streaming: 'sse',
      testedAt: anyString,
    });
    // The schema mode is exact per tier.
    expect((await tierRow('triage')).json_schema_mode).toBe('native');
    expect((await tierRow('writer')).json_schema_mode).toBe('native');
    expect((await tierRow('planner')).json_schema_mode).toBe('prompt_only');
  });

  it('probe=1 stores the lower bound on each tier of the tested window', async () => {
    await mapped();
    fake.setWindow(16384);
    const body = await run('?probe=1');
    expect(body.tiers.map((t) => t.detectedContext)).toEqual([15400, 15400, 15400]);
    expect((await tierRow('writer')).detected_context).toBe(15400);
    expect(body.results[0]?.report?.contextProbe?.detected).toBe(15400);
  });

  it('probe=only runs just the probe and persists through tierUpdateFromProbe', async () => {
    await mapped();
    await db.owner.query(`update model_tiers set detected_context = 4000`);
    fake.setWindow(16384);
    const body = await run('?probe=only');
    expect(body.results.every((r) => r.report === undefined && r.probe !== undefined)).toBe(true);
    expect(body.results.every((r) => r.probe?.detected === 15400 && r.stored)).toBe(true);
    // No tool trial, schema or stream request was made.
    expect(fake.requests.every((r) => r.toolNames.length === 0 && !r.stream)).toBe(true);
    expect((await tierRow('triage')).detected_context).toBe(15400);
    // A probe that finds the whole window clears an older bound.
    fake.setWindow(undefined);
    await run('?probe=only');
    expect((await tierRow('triage')).detected_context).toBeNull();
  });

  it('409 when no tier is mapped', async () => {
    const res = await post(admin, '/api/admin/tiers/test', {});
    expect(res.statusCode).toBe(409);
  });

  it('a cancelled or timed-out tier test stores nothing', async () => {
    await mapped();
    await db.owner.query(`update model_tiers set reasoning_effort_supported = false`);
    fake.setScripts([{ name: 'slow', reply: { delayMs: 3000, text: 'OK' } }]);
    const slow = createProviderService({
      pool: db.app,
      clock: systemClock,
      keys: { encryptionKey: KEY },
      client: runtime.client,
      testBudgetMs: 150,
    });
    const mark = await maxAuditId();
    const timed = await slow.testTiers(U.admin);
    expect(timed.ok && timed.value.results.every((r) => !r.stored)).toBe(true);
    expect(timed.ok && timed.value.results[0]?.report?.timedOut).toBe(true);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const cancelled = await service.testTiers(U.admin, { signal: controller.signal });
    expect(cancelled.ok && cancelled.value.results.every((r) => !r.stored)).toBe(true);
    expect(await tierRow('writer')).toMatchObject({
      reasoning_effort_supported: false,
      json_schema_mode: null,
    });
    expect(await auditSince(mark)).toEqual([]);
  });

  it('a tier remapped while the test ran gets nothing stored', async () => {
    const provider = await mapped();
    fake.setScripts([
      {
        name: 'slow',
        match: { lastUser: 'Reply with the word OK.' },
        reply: { delayMs: 600, text: 'OK' },
      },
      ...healthy(),
    ]);
    const running = post(admin, '/api/admin/tiers/test', {});
    await new Promise((r) => setTimeout(r, 250));
    expect((await mapTiers(provider.id, 'other-model')).statusCode).toBe(200);
    const body = (await running).json<{ results: TestItem[] }>();
    expect(body.results.every((r) => !r.stored)).toBe(true);
    // The new mapping starts clean.
    expect(await tierRow('writer')).toMatchObject({
      model: 'other-model',
      reasoning_effort_supported: null,
      json_schema_mode: null,
    });
  });
});

/**
 * Two providers whose lower id is physically second in the table: an unordered `SELECT ... FOR
 * SHARE` visits the higher id first, so dropping an `ORDER BY id` from the service fails the lock
 * order tests below. Renaming the lower one (an indexed column, so not a HOT update) gives it a new heap slot,
 * repeated until it is after the other provider's row; the lookup by id is a bitmap scan, which reads in heap order.
 */
async function providersLowIdLast(): Promise<{ lo: ProviderBody; hi: ProviderBody }> {
  const a = await createProvider();
  const b = await createProvider();
  const [lo, hi] = a.id < b.id ? [a, b] : [b, a];
  // A freed slot of the page can be reused by the new row version (the table has seen many
  // updates), so move the lower one until its slot really is after the higher one's. The slot is
  // the row's ctid (page, offset): a bitmap heap scan, which the id lookups use, reads in that order.
  const slot = async (id: string): Promise<[number, number]> => {
    const { rows } = await db.owner.query<{ ctid: string }>(
      'select ctid::text from model_providers where id = $1',
      [id],
    );
    const [page, offset] = (rows[0]?.ctid ?? '(0,0)').replace(/[()]/g, '').split(',').map(Number);
    return [page ?? 0, offset ?? 0];
  };
  const after = async (): Promise<boolean> => {
    const [lp, lo2] = await slot(lo.id);
    const [hp, ho] = await slot(hi.id);
    return lp > hp || (lp === hp && lo2 > ho);
  };
  for (let attempt = 0; attempt < 60 && !(await after()); attempt += 1) {
    await db.owner.query("update model_providers set name = name || 'x' where id = $1", [lo.id]);
  }
  // The premise of the tests: the lower id is physically second.
  expect(await after()).toBe(true);
  return { lo, hi };
}

describe('lock order (AGENTS.md: provider rows in ascending id)', () => {
  /** Waits until some backend of this database is blocked on a lock. */
  async function waitForLockWait(): Promise<void> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const { rows } = await db.owner.query(
        `select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
      );
      if (rows.length > 0) return;
      if (Date.now() > deadline) throw new Error('no backend is waiting on a lock');
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  const twoProviders = providersLowIdLast;

  function tiersAcross(first: string, second: string): Record<string, unknown> {
    // Listed highest id first on purpose: the service must sort.
    return {
      tiers: [
        { tier: 'triage', providerId: first, model: 'm' },
        { tier: 'writer', providerId: second, model: 'm' },
        { tier: 'planner', providerId: first, model: 'm' },
      ],
    };
  }

  it('a tier PUT takes the lower provider id first: blocked on the higher one, it already holds the lower', async () => {
    const { lo, hi } = await twoProviders();
    const holder = await db.owner.connect();
    const probe = await db.owner.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from model_providers where id = $1 for no key update', [hi.id]);
      const pending = put(admin, '/api/admin/tiers', tiersAcross(hi.id, lo.id));
      await waitForLockWait();
      // The PUT is stuck on the higher id and already holds a share lock on the lower one.
      await probe.query('begin');
      await expect(
        probe.query('select id from model_providers where id = $1 for no key update nowait', [
          lo.id,
        ]),
      ).rejects.toMatchObject({ code: '55P03' });
      await probe.query('rollback');
      await holder.query('commit');
      expect((await pending).statusCode).toBe(200);
    } finally {
      holder.release();
      probe.release();
    }
  });

  it('and it has not touched the higher one while the lower is held', async () => {
    const { lo, hi } = await twoProviders();
    const holder = await db.owner.connect();
    const probe = await db.owner.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from model_providers where id = $1 for no key update', [lo.id]);
      const pending = put(admin, '/api/admin/tiers', tiersAcross(hi.id, lo.id));
      await waitForLockWait();
      await probe.query('begin');
      // Not locked yet: this succeeds at once.
      await probe.query('select id from model_providers where id = $1 for no key update nowait', [
        hi.id,
      ]);
      await probe.query('rollback');
      await holder.query('commit');
      expect((await pending).statusCode).toBe(200);
    } finally {
      holder.release();
      probe.release();
    }
  });

  it('opposite mappings and provider edits at once all finish without an error', async () => {
    const { lo, hi } = await twoProviders();
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) => {
        if (i % 4 === 3) {
          return patch(admin, `/api/admin/providers/${i % 8 === 3 ? lo.id : hi.id}`, {
            timeoutMs: 10_000 + i * 1000,
          });
        }
        return i % 2 === 0
          ? put(admin, '/api/admin/tiers', tiersAcross(lo.id, hi.id))
          : put(admin, '/api/admin/tiers', tiersAcross(hi.id, lo.id));
      }),
    );
    expect(results.filter((r) => r.statusCode !== 200).map((r) => r.body)).toEqual([]);
    expect(logChunks.join('').match(/"level":50[^\n]*/g) ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Fix round 1 (review of P3-11)
// ---------------------------------------------------------------------------------------------

/** The scripts with every reply delayed, so a test is still running when the next call arrives. */
function slowed(scripts: FakeLlmScript[], delayMs: number): FakeLlmScript[] {
  return scripts.map((s) =>
    Array.isArray(s.reply) || typeof s.reply === 'function'
      ? s
      : { ...s, reply: { ...s.reply, delayMs } },
  );
}

/** Waits until the fake has received a request (a test is under way). */
async function untilFirstRequest(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (fake.requests.length === 0) {
    if (Date.now() > deadline) throw new Error('the test never called the provider');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('a provider edited while a test runs stores nothing (design 9.7, review B M1)', () => {
  interface TestsBody {
    results: (TestItem & { notStoredReason?: string })[];
  }

  it('a tier test: the learnings of an edited provider are dropped for every tier', async () => {
    const provider = await mapped();
    // Flags a healthy test would lift (effort back on, native schema again).
    await db.owner.query(
      "update model_tiers set reasoning_effort_supported = false, json_schema_mode = 'prompt_only'",
    );
    fake.setScripts(slowed(healthy(), 120));
    const running = post(admin, '/api/admin/tiers/test', {});
    await untilFirstRequest();
    expect(
      (await patch(admin, `/api/admin/providers/${provider.id}`, { timeoutMs: 90_000 })).statusCode,
    ).toBe(200);
    const mark = await maxAuditId();
    const res = await running;
    expect(res.statusCode).toBe(200);
    const body = res.json<TestsBody>();
    expect(body.results.length).toBeGreaterThan(0);
    expect(body.results.every((r) => !r.stored && r.notStoredReason === 'provider_changed')).toBe(
      true,
    );
    for (const tier of ['triage', 'writer', 'planner']) {
      expect(await tierRow(tier)).toMatchObject({
        reasoning_effort_supported: false,
        json_schema_mode: 'prompt_only',
        detected_context: null,
      });
    }
    expect((await providerRow(provider.id)).capabilities).toEqual({});
    expect(await auditSince(mark)).toEqual([]);
  });

  it('a probe-only test (no provider report): the provider of each tier is still checked', async () => {
    const provider = await mapped();
    fake.setWindow(16384);
    fake.setScripts(slowed(healthy(), 100));
    const running = post(admin, '/api/admin/tiers/test?probe=only', {});
    await untilFirstRequest();
    await patch(admin, `/api/admin/providers/${provider.id}`, { maxRetries: 3 });
    const mark = await maxAuditId();
    const body = (await running).json<TestsBody>();
    expect(body.results.every((r) => !r.stored && r.notStoredReason === 'provider_changed')).toBe(
      true,
    );
    for (const tier of ['triage', 'writer', 'planner']) {
      expect((await tierRow(tier)).detected_context).toBeNull();
    }
    expect(await auditSince(mark)).toEqual([]);
  });

  it('a provider test: the capabilities are dropped and the reply says why', async () => {
    const provider = await createProvider();
    fake.setScripts(slowed(healthy(), 120));
    const running = post(admin, `/api/admin/providers/${provider.id}/test`, {
      model: 'fake-model',
    });
    await untilFirstRequest();
    await patch(admin, `/api/admin/providers/${provider.id}`, { baseUrl: `${fake.baseUrl}/` });
    await patch(admin, `/api/admin/providers/${provider.id}`, { timeoutMs: 45_000 });
    const mark = await maxAuditId();
    const res = await running;
    expect(res.json<{ stored: boolean; notStoredReason?: string }>()).toMatchObject({
      stored: false,
      notStoredReason: 'provider_changed',
    });
    expect((await providerRow(provider.id)).capabilities).toEqual({});
    expect(await auditSince(mark)).toEqual([]);
  });

  it('a tier remapped to another model says tier_changed', async () => {
    const provider = await mapped();
    fake.setScripts(slowed(healthy(), 100));
    const running = post(admin, '/api/admin/tiers/test', {});
    await untilFirstRequest();
    await mapTiers(provider.id, 'other-model');
    const body = (await running).json<TestsBody>();
    expect(body.results.every((r) => !r.stored && r.notStoredReason === 'tier_changed')).toBe(true);
  });

  it('an untouched provider still stores, with no reason', async () => {
    await mapped();
    const body = (await post(admin, '/api/admin/tiers/test', {})).json<TestsBody>();
    expect(body.results.every((r) => r.stored && r.notStoredReason === undefined)).toBe(true);
  });

  it('a window changed while a probe=1 test ran keeps the stored detected_context', async () => {
    const provider = await mapped();
    await db.owner.query('update model_tiers set detected_context = 4000');
    fake.setWindow(16384);
    fake.setScripts(slowed(healthy(), 100));
    const running = post(admin, '/api/admin/tiers/test?probe=1', {});
    await untilFirstRequest();
    expect((await mapTiers(provider.id, 'fake-model', { contextWindow: 20_000 })).statusCode).toBe(
      200,
    );
    const afterPut = (await tierRow('writer')).detected_context;
    await running;
    // The bound found for the old window is not stored on the new one.
    for (const tier of ['triage', 'writer', 'planner']) {
      expect((await tierRow(tier)).detected_context).not.toBe(15400);
    }
    expect((await tierRow('writer')).detected_context).toBe(afterPut);
  });
});

describe('lock order of the Test results (AGENTS.md: provider rows in ascending id)', () => {
  it('a tier test over two providers locks the lower id first: held on the higher one, it holds the lower', async () => {
    const { lo, hi } = await providersLowIdLast();
    // The tiers are listed high first on purpose: the service must sort.
    const res = await put(admin, '/api/admin/tiers', {
      tiers: [
        { tier: 'triage', providerId: hi.id, model: 'm' },
        { tier: 'writer', providerId: lo.id, model: 'm' },
        { tier: 'planner', providerId: hi.id, model: 'm' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const holder = await db.owner.connect();
    const probe = await db.owner.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from model_providers where id = $1 for no key update', [hi.id]);
      const pending = post(admin, '/api/admin/tiers/test', {});
      // The tests need no lock; the result write then waits on the higher id.
      const deadline = Date.now() + 8000;
      for (;;) {
        const { rows } = await db.owner.query(
          `select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
        );
        if (rows.length > 0) break;
        if (Date.now() > deadline) throw new Error('the result write never waited on a lock');
        await new Promise((r) => setTimeout(r, 15));
      }
      await probe.query('begin');
      await expect(
        probe.query('select id from model_providers where id = $1 for no key update nowait', [
          lo.id,
        ]),
      ).rejects.toMatchObject({ code: '55P03' });
      await probe.query('rollback');
      await holder.query('commit');
      expect((await pending).statusCode).toBe(200);
    } finally {
      holder.release();
      probe.release();
    }
  });
});

describe('the admin is checked again inside the transaction (review A L5, B L8)', () => {
  const GONE = '31100000-0000-4000-8000-0000000000a1';
  const DEACTIVATED = '31100000-0000-4000-8000-0000000000a2';

  beforeAll(async () => {
    await addUser(db, GONE, 'gone311', 'admin');
    await addUser(db, DEACTIVATED, 'off311', 'admin');
  });

  it('a user demoted after the route check is refused by every writing call', async () => {
    const provider = await mapped();
    await db.owner.query("update users set role = 'user' where id = $1", [GONE]);
    await db.owner.query('update users set is_active = false where id = $1', [DEACTIVATED]);
    const mark = await maxAuditId();
    for (const who of [GONE, DEACTIVATED]) {
      const results = [
        await service.createProvider(who, {
          name: 'Nope',
          kind: 'llm',
          apiFormat: 'chat_completions',
          baseUrl: fake.baseUrl,
        }),
        await service.updateProvider(who, provider.id, { name: 'Renamed' }),
        await service.putTiers(who, {
          tiers: mapAllTiersToModel(provider.id, 'x'),
        }),
        await service.testProvider(who, provider.id, { model: 'fake-model' }),
        await service.testTiers(who),
      ];
      for (const result of results) {
        expect(result.ok ? 'ok' : result.error.code).toBe('forbidden');
      }
    }
    expect(await auditSince(mark)).toEqual([]);
    expect((await providerRow(provider.id)).name).toBe(provider.name);
    expect((await tierRow('writer')).model).toBe('fake-model');
  });
});

describe('the report is scrubbed again before it leaves the service (review A L5, B L8)', () => {
  it('a client report that holds the registered key comes back masked', async () => {
    const provider = await createProvider();
    const leaking: ProviderService = createProviderService({
      pool: db.app,
      clock: systemClock,
      keys: { encryptionKey: KEY },
      client: {
        ...runtime.client,
        // A raw provider error that quotes the key, as a misbehaving server could produce.
        complete: () =>
          Promise.resolve(
            err<ModelError>({
              code: 'provider_error',
              message: `Incorrect API key provided: ${SECRET}`,
              status: 400,
            }),
          ),
      },
      testBudgetMs: 20_000,
    });
    const result = await leaking.testProvider(U.admin, provider.id, { model: 'fake-model' });
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result.ok ? result.value : result.error);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('[redacted]');
  });
});

describe('a provider test forgets the tested model too (review B L8)', () => {
  it('clears {baseUrl, model} of a model that no tier uses', async () => {
    const provider = await createProvider();
    await post(admin, `/api/admin/providers/${provider.id}/test`, { model: 'unmapped-model' });
    const last = (calls: EffortMemoryScope[]): EffortMemoryScope | undefined => calls.at(-1);
    expect(last(effortCalls)).toEqual({ baseUrl: provider.baseUrl, model: 'unmapped-model' });
    expect(last(schemaCalls)).toEqual({ baseUrl: provider.baseUrl, model: 'unmapped-model' });
  });
});

describe('an archived provider cannot be tested (review B L7)', () => {
  it('409 invalid_state, no outbound call; after a restore it works again', async () => {
    const provider = await createProvider();
    expect(
      (await patch(admin, `/api/admin/providers/${provider.id}`, { archived: true })).statusCode,
    ).toBe(200);
    fake.reset();
    const res = await post(admin, `/api/admin/providers/${provider.id}/test`, {
      model: 'fake-model',
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('invalid_state');
    expect(errorOf(res).message).toContain('Restore the provider');
    expect(fake.requests).toHaveLength(0);
    await patch(admin, `/api/admin/providers/${provider.id}`, { archived: false });
    expect(
      (await post(admin, `/api/admin/providers/${provider.id}/test`, { model: 'fake-model' }))
        .statusCode,
    ).toBe(200);
  });
});

describe('a no-op PATCH of extraBody in another key order writes nothing (review A L7)', () => {
  it('compares the content, not jsonb key order', async () => {
    const provider = await createProvider({
      extraBody: { long_key_name: 1, b: { zz: 1, a: [2, 1] }, c: null },
    });
    const mark = await maxAuditId();
    const res = await patch(admin, `/api/admin/providers/${provider.id}`, {
      extraBody: { c: null, b: { a: [2, 1], zz: 1 }, long_key_name: 1 },
    });
    expect(res.statusCode).toBe(200);
    expect(await auditSince(mark)).toEqual([]);
    expect(res.json<{ provider: ProviderBody }>().provider.updatedAt).toBe(provider.updatedAt);
    // A real change still counts (array order matters).
    const changed = await patch(admin, `/api/admin/providers/${provider.id}`, {
      extraBody: { c: null, b: { a: [1, 2], zz: 1 }, long_key_name: 1 },
    });
    expect(changed.statusCode).toBe(200);
    expect(actions(await auditSince(mark))).toEqual(['provider.updated']);
  });
});

describe('the handler ports flag only the mapping the call used (review A L8, B L9)', () => {
  let live: ReturnType<typeof createTierFlagHandlers>;
  beforeAll(() => {
    live = createTierFlagHandlers({ pool: db.app, clock: systemClock });
  });

  it('writes when model, base URL and path match, and not when any of them moved on', async () => {
    const provider = await mapped();
    const row = await providerRow(provider.id);
    const call = { model: 'fake-model', baseUrl: String(row.base_url), path: String(row.path) };
    const mark = await maxAuditId();
    for (const stale of [
      { ...call, model: 'old-model' },
      { ...call, baseUrl: 'http://127.0.0.1:1/v1' },
      { ...call, path: '/old/path' },
    ]) {
      await live.onReasoningEffortUnsupported('writer', stale);
      await live.onJsonSchemaUnsupported('writer', stale);
    }
    expect((await tierRow('writer')).reasoning_effort_supported).toBeNull();
    expect((await tierRow('writer')).json_schema_mode).toBeNull();
    expect(await auditSince(mark)).toEqual([]);
    await live.onReasoningEffortUnsupported('writer', call);
    await live.onJsonSchemaUnsupported('writer', call);
    expect(await tierRow('writer')).toMatchObject({
      reasoning_effort_supported: false,
      json_schema_mode: 'prompt_only',
    });
    expect(actions(await auditSince(mark))).toEqual(['tier.updated', 'tier.updated']);
  });

  it('a rejection that arrives after an Admin remapped the tier flags the new mapping nowhere', async () => {
    const provider = await mapped();
    const before = await providerRow(provider.id);
    const call = {
      model: 'fake-model',
      baseUrl: String(before.base_url),
      path: String(before.path),
    };
    await mapTiers(provider.id, 'new-model');
    await live.onReasoningEffortUnsupported('triage', call);
    expect((await tierRow('triage')).reasoning_effort_supported).toBeNull();
  });
});

describe('text the database cannot hold, and nesting that would overflow the stack (review B L1, L2)', () => {
  const base = { name: 'Odd', apiFormat: 'chat_completions', baseUrl: 'http://localhost:9/v1' };

  it.each([
    ['NUL in an extraBody string', { extraBody: { a: '\u0000' } }],
    ['a lone surrogate in extraBody', { extraBody: { a: '\ud800' } }],
    ['NUL in an extraBody key', { extraBody: { 'a\u0000': 1 } }],
    ['NUL in omitFields', { omitFields: ['a\u0000b'] }],
    ['a lone surrogate in omitFields', { omitFields: ['a\udc00'] }],
    ['NUL in the passback field', { reasoningPassbackField: 'a\u0000' }],
    ['a name with a lone surrogate', { name: 'x\ud800' }],
  ])('create refuses %s with 422', async (_name, extra) => {
    const res = await post(admin, '/api/admin/providers', { ...base, ...extra });
    expect(res.statusCode).toBe(422);
  });

  it('PATCH refuses them too, and a tier PUT refuses a model with NUL', async () => {
    const provider = await createProvider();
    for (const change of [{ omitFields: ['a\u0000'] }, { extraBody: { a: '\ud800' } }]) {
      expect((await patch(admin, `/api/admin/providers/${provider.id}`, change)).statusCode).toBe(
        422,
      );
    }
    const res = await mapTiers(provider.id, 'm\u0000x');
    expect(res.statusCode).toBe(422);
    const lone = await mapTiers(provider.id, 'm\ud800');
    expect(lone.statusCode).toBe(422);
  });

  it('a 20,000-level extraBody is a 422, not a stack overflow', async () => {
    // Raw text: JSON.stringify would overflow the stack in the test itself.
    const deep = `{"a":${'['.repeat(20_000)}1${']'.repeat(20_000)}}`;
    const raw = `{"name":"Deep","apiFormat":"chat_completions","baseUrl":"http://localhost:9/v1","extraBody":${deep}}`;
    const res = await call(app, admin, 'POST', '/api/admin/providers', raw, {
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(422);
    expect(errorOf(res).code).toBe('validation_failed');
  });

  it('a 16-level extraBody is fine', async () => {
    let value: unknown = 1;
    for (let i = 0; i < 16; i++) value = { a: value };
    const res = await post(admin, '/api/admin/providers', {
      ...base,
      name: nextName(),
      extraBody: value,
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('credential-looking names in one word (review B L3, A L6)', () => {
  const base = { name: 'Cred', apiFormat: 'chat_completions', baseUrl: 'http://localhost:9/v1' };

  it.each(['accesstoken', 'ACCESSTOKEN', 'secretkey', 'bearertoken', 'clientsecret', 'privatekey'])(
    'extra_body key %s is refused',
    async (key) => {
      const res = await post(admin, '/api/admin/providers', {
        ...base,
        extraBody: { options: { [key]: 'x' } },
      });
      expect(res.statusCode).toBe(422);
    },
  );

  it.each([
    'max_tokens',
    'token_limit',
    'tokens',
    'monkey',
    'budget_tokens',
    'top_k',
    'prompt_cache_key',
    'stop_token',
    'idempotency_key',
  ])('extra_body key %s is allowed', async (key) => {
    const res = await post(admin, '/api/admin/providers', {
      ...base,
      name: nextName(),
      extraBody: { [key]: 1 },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('reserved headers and base URL oddities (review B L5, L6)', () => {
  const base = { name: 'Odd', apiFormat: 'chat_completions', baseUrl: 'http://localhost:9/v1' };

  it.each([
    ['authHeader Content-Length', { authHeader: 'Content-Length' }],
    ['authHeader Host', { authHeader: 'Host' }],
    ['authHeader Transfer-Encoding', { authHeader: 'transfer-encoding' }],
    ['an extra Content-Type', { extraHeaders: { 'Content-Type': 'text/plain' } }],
    ['an extra Connection', { extraHeaders: { Connection: 'close' } }],
    ['an empty host', { baseUrl: 'http:///v1' }],
    ['a matrix credential after a dot segment', { baseUrl: 'http://a.example/v1/..;key=1' }],
    ['a dot segment', { baseUrl: 'http://a.example/v1/../v2' }],
  ])('create refuses %s', async (_name, extra) => {
    const res = await post(admin, '/api/admin/providers', { ...base, ...extra });
    expect(res.statusCode).toBe(422);
  });
});

describe('field paths never echo a typed name (review B L4)', () => {
  it('a header or extra_body key pasted as a secret is not sent back', async () => {
    const pasted = 'sk-pasted-9f8e7d6c5b4a';
    const base = { name: 'Echo', apiFormat: 'chat_completions', baseUrl: 'http://localhost:9/v1' };
    const wrongType = await post(admin, '/api/admin/providers', {
      ...base,
      extraHeaders: { [`X-${pasted}`]: 5 },
    });
    expect(wrongType.statusCode).toBe(422);
    expect(wrongType.body).not.toContain(pasted);
    const credential = await post(admin, '/api/admin/providers', {
      ...base,
      extraBody: { options: { [`${pasted}_token`]: 'x' } },
    });
    expect(credential.statusCode).toBe(422);
    expect(credential.body).not.toContain(pasted);
    expect(errorOf(credential).fields?.map((f) => f.path)).toEqual(['extraBody']);
    const badName = await post(admin, '/api/admin/providers', {
      ...base,
      extraHeaders: { [`bad ${pasted}`]: 'v' },
    });
    expect(badName.body).not.toContain(pasted);
  });
});
