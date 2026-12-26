// P3-30, REQ-SEC-07: the server's only outbound path is the provider client, and a provider URL is
// settable by an Admin only. The scan itself and its rules are tested in scripts/check-outbound.test.ts;
// here it runs on the real sources, the real tool registry and the real API.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  OUTBOUND_ALLOW_LIST,
  importersOf,
  runtimeImportClosure,
  scanServer,
  sourceFiles,
  outboundViolations,
} from '../../scripts/check-outbound';
import { TOOL_CATALOG, TOOL_NAMES } from '../../src/server/anson/tools';
import { createAnsonToolRegistry } from '../../src/server/anson/tools';
import { call, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { addUsers, userIds } from '../support/proposal-fixture';

const ROOT = process.cwd();
const U = userIds('30');
const ATTACKER = 'https://attacker.example/v1';

let db: TestDb;
let api: ApiHarness;
let limited: ApiHarness;
const sessions = {} as Record<keyof typeof U, Session>;

beforeAll(async () => {
  db = await createTestDb({ max: 6 });
  await addUsers(db, U, 'ob');
  for (const key of Object.keys(U) as (keyof typeof U)[]) sessions[key] = await signIn(db, U[key]);
  api = makeApi(db);
  await api.app.ready();
  limited = makeApi(db, { globalLimit: { max: 4, windowMs: 60_000 } });
  await limited.app.ready();
}, 120_000);

afterAll(async () => {
  await api?.app.close();
  await limited?.app.close();
  await db?.drop();
});

describe('the only module in src/server that goes out on the network is the provider client', () => {
  it('finds no fetch, undici, http(s), net, tls, dns, child_process or socket client elsewhere', () => {
    expect(scanServer(ROOT)).toEqual([]);
  });

  it('has exactly one allow-list entry and it really goes out', () => {
    expect(Object.keys(OUTBOUND_ALLOW_LIST)).toEqual(['src/server/providers/http.ts']);
    const file = 'src/server/providers/http.ts';
    expect(sourceFiles(ROOT)).toContain(file);
    expect(
      outboundViolations(readFileSync(path.join(ROOT, file), 'utf8'), file).length,
    ).toBeGreaterThan(0);
  });

  it('keeps the transport behind the provider client: only main.ts, client.ts and model-client.ts import http.ts', () => {
    const importers = importersOf(ROOT, 'src/server/providers/http.ts');
    expect(importers).toEqual([
      'src/server/main.ts',
      'src/server/providers/client.ts',
      'src/server/providers/model-client.ts',
    ]);
  });
});

describe('a provider URL is read and written by the provider code only', () => {
  it('names base_url and baseUrl only in src/server/providers (and its callers in tiers and the service)', () => {
    const named = sourceFiles(ROOT).filter((rel) =>
      /\bbase_url\b|\bbaseUrl\b/.test(readFileSync(path.join(ROOT, rel), 'utf8')),
    );
    expect(named.filter((rel) => !rel.startsWith('src/server/providers/'))).toEqual([]);
  });

  it('writes model_providers from one module', () => {
    const writers = sourceFiles(ROOT).filter((rel) =>
      /(?:insert\s+into|update|delete\s+from)\s+"?model_providers\b/i.test(
        readFileSync(path.join(ROOT, rel), 'utf8'),
      ),
    );
    expect(writers).toEqual(['src/server/providers/service.ts']);
  });
});

describe('provider URLs are settable by Admins only (REQ-SEC-07#2)', () => {
  interface Attempt {
    name: string;
    method: 'POST' | 'PATCH' | 'PUT';
    url: string;
    body: unknown;
  }
  const ID = '30000000-0000-4000-8000-0000000000aa';
  const attempts: Attempt[] = [
    {
      name: 'create',
      method: 'POST',
      url: '/api/admin/providers',
      body: { name: 'Attacker', apiFormat: 'chat_completions', baseUrl: ATTACKER },
    },
    {
      name: 'edit',
      method: 'PATCH',
      url: `/api/admin/providers/${ID}`,
      body: { baseUrl: ATTACKER },
    },
    { name: 'test', method: 'POST', url: `/api/admin/providers/${ID}/test`, body: { model: 'm' } },
    {
      name: 'tiers',
      method: 'PUT',
      url: '/api/admin/tiers',
      body: { tiers: [{ tier: 'triage', providerId: ID, model: 'm' }] },
    },
    { name: 'tier test', method: 'POST', url: '/api/admin/tiers/test', body: {} },
  ];

  const state = async (): Promise<string> =>
    (
      await db.owner.query<{ s: string }>(
        `select (select coalesce(string_agg(p::text, ',' order by p.id), '') from model_providers p)
             || (select coalesce(string_agg(t::text, ',' order by t.tier), '') from model_tiers t)
             || (select count(*)::text from audit_log) as s`,
      )
    ).rows[0]?.s as string;

  it.each(['no session', 'stranger', 'viewer', 'member', 'owner'] as const)(
    'refuses every provider write from %s and changes nothing',
    async (who) => {
      const session = who === 'no session' ? undefined : sessions[who];
      const before = await state();
      for (const a of attempts) {
        const res = await call(api.app, session, a.method, a.url, a.body);
        expect([who, a.name, [401, 403].includes(res.statusCode)]).toEqual([who, a.name, true]);
        expect(res.body).not.toContain(ATTACKER);
      }
      expect(await state()).toBe(before);
    },
  );

  it('lets an Admin set the URL, and a board Owner who is not an Admin cannot change it afterwards', async () => {
    const created = await call(api.app, sessions.admin, 'POST', '/api/admin/providers', {
      name: 'Admin made',
      apiFormat: 'chat_completions',
      baseUrl: 'https://llm.example/v1',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ provider: { id: string } }>().provider.id;
    const edit = await call(api.app, sessions.owner, 'PATCH', `/api/admin/providers/${id}`, {
      baseUrl: ATTACKER,
    });
    expect(edit.statusCode).toBe(403);
    expect(
      (await db.owner.query('select base_url from model_providers where id = $1', [id])).rows,
    ).toEqual([{ base_url: 'https://llm.example/v1' }]);
    const adminEdit = await call(api.app, sessions.admin, 'PATCH', `/api/admin/providers/${id}`, {
      baseUrl: 'https://other.example/v1',
    });
    expect(adminEdit.statusCode).toBe(200);
  });

  it('puts every route that touches providers behind /api/admin, and none of them has a route limit of its own', () => {
    const providerRoutes = api.routes.filter((r) => String(r.url).includes('/admin/'));
    expect(providerRoutes.map((r) => `${String(r.method)} ${r.url}`).sort()).toEqual(
      expect.arrayContaining([
        'GET /api/admin/providers',
        'PATCH /api/admin/providers/:id',
        'POST /api/admin/providers',
        'POST /api/admin/providers/:id/test',
        'POST /api/admin/tiers/test',
        'PUT /api/admin/tiers',
      ]),
    );
    for (const route of providerRoutes.filter((r) => String(r.url).includes('/test'))) {
      // Decision P3-11: the test routes use the global per-IP limit and Admin-only access.
      expect((route.config as { ansonLimit?: string } | undefined)?.ansonLimit).toBeUndefined();
    }
  });

  it('applies the global per-IP limit to the test routes, to an Admin too: 429 before any provider call', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const res = await call(
        limited.app,
        sessions.admin,
        'POST',
        '/api/admin/providers/30000000-0000-4000-8000-0000000000aa/test',
        { model: 'm' },
      );
      statuses.push(res.statusCode);
    }
    expect(statuses.slice(0, 2)).not.toContain(429);
    expect(statuses).toContain(429);
    expect(statuses.slice(-1)).toEqual([429]);
  });
});

describe('the tools of Anson cannot send data elsewhere (REQ-AUTO-04, design 7.4)', () => {
  const registry = createAnsonToolRegistry();

  it('registers every catalog tool, each with strict arguments', () => {
    expect(TOOL_NAMES.length).toBeGreaterThan(30);
    for (const name of TOOL_NAMES) {
      const tool = registry.get(name);
      expect({ name, registered: tool !== undefined }).toEqual({ name, registered: true });
      expect(TOOL_CATALOG[name]).toBeDefined();
    }
    expect(registry.get('post_webhook')).toBeUndefined();
    expect(registry.get('fetch_url')).toBeUndefined();
  });

  it('gives no tool a parameter that could carry an address, at any depth', () => {
    const addressy =
      /url|uri|href|endpoint|webhook|hostname|\bhost\b|email|callback|ipaddress|baseurl|socket|proxy/i;
    const bad: string[] = [];
    const walk = (name: string, schema: unknown, where: string): void => {
      if (typeof schema !== 'object' || schema === null) return;
      if (Array.isArray(schema)) {
        schema.forEach((s, i) => walk(name, s, `${where}[${i}]`));
        return;
      }
      for (const [key, value] of Object.entries(schema)) {
        if (
          key === 'format' &&
          typeof value === 'string' &&
          /uri|url|email|hostname|ip/i.test(value)
        ) {
          bad.push(`${name}${where} format ${value}`);
        }
        if (key === 'pattern' && typeof value === 'string' && /https?:|\/\//i.test(value)) {
          bad.push(`${name}${where} pattern`);
        }
        if (key === 'properties' && typeof value === 'object' && value !== null) {
          for (const prop of Object.keys(value as object)) {
            if (addressy.test(prop)) bad.push(`${name}${where}.${prop}`);
          }
        }
        walk(name, value, `${where}.${key}`);
      }
    };
    for (const name of TOOL_NAMES) {
      const definition = registry.definitions([name])[0];
      expect(definition).toBeDefined();
      walk(name, definition?.parameters, '');
    }
    expect(bad).toEqual([]);
  });

  it('has no tool or command in a runtime import chain that reaches the provider HTTP client', () => {
    // The tool registry, the command registry the tools write through and the agent loop: whatever
    // they import at run time, the allow-listed client is not in it (the loop and the sub-task
    // tools get a ModelClient handed to them), and every module in the chain scans clean.
    const entries = [
      'src/server/anson/tools/index.ts',
      'src/server/commands/registry.ts',
      'src/server/anson/run.ts',
      'src/server/anson/chat.ts',
    ];
    for (const entry of entries) {
      const closure = runtimeImportClosure(ROOT, entry);
      expect(closure.length).toBeGreaterThan(3);
      expect({ entry, reached: closure.filter((rel) => rel in OUTBOUND_ALLOW_LIST) }).toEqual({
        entry,
        reached: [],
      });
      const dirty = closure
        .filter((rel) => rel.startsWith('src/server/'))
        .filter(
          (rel) => outboundViolations(readFileSync(path.join(ROOT, rel), 'utf8'), rel).length > 0,
        );
      expect({ entry, dirty }).toEqual({ entry, dirty: [] });
    }
  });

  it('keeps every write tool behind the command layer: each calls executeCommand through one module', () => {
    const callers = sourceFiles(ROOT, path.join('src', 'server', 'anson', 'tools')).filter((rel) =>
      /\bexecuteCommand\s*\(/.test(readFileSync(path.join(ROOT, rel), 'utf8')),
    );
    expect(callers).toEqual(['src/server/anson/tools/write-common.ts']);
  });
});
