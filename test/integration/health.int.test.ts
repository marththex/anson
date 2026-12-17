import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../../src/server/app';
import { createPool } from '../../src/server/db/pool';
import { createHealthProbe } from '../../src/server/api/health';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

// content-disposition (used by @fastify/static for downloads only) is ESM-only; Jest cannot load it.
jest.mock('content-disposition', () => ({ create: () => 'attachment' }));

const REAL_MIGRATIONS = path.join(process.cwd(), 'migrations');

let db: TestDb;
let tmpRoot: string;

beforeAll(async () => {
  db = await createTestDb();
  tmpRoot = await fs.mkdtemp(path.join(tmpdir(), 'anson-health-'));
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await db.drop();
});

async function dirWithPending(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpRoot, 'm-'));
  for (const name of await fs.readdir(REAL_MIGRATIONS)) {
    await fs.copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
  }
  const count = (await fs.readdir(dir)).filter((f) => /^\d{4}_/.test(f)).length;
  const next = String(count + 1).padStart(4, '0');
  await fs.writeFile(path.join(dir, `${next}_pending.sql`), 'select 1;');
  return dir;
}

function appFor(pool: TestDb['app'], dir: string) {
  return buildApp({
    version: '1.2.3',
    health: createHealthProbe(pool, dir),
    logLevel: 'silent',
  });
}

describe('GET /api/health against a real database', () => {
  it('returns 200 {ok, version} as anson_app when migrations are current', async () => {
    const app = appFor(db.app, REAL_MIGRATIONS);
    const res = await app.inject({ url: '/api/health', headers: { host: 'some-pod:1234' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: '1.2.3' });
    await app.close();
  });

  it('returns 503 when a migration file on disk is not yet applied', async () => {
    const dir = await dirWithPending();
    const app = appFor(db.app, dir);
    const res = await app.inject({ url: '/api/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, version: '1.2.3' });
    await app.close();
  });

  it('returns 503 when schema_migrations does not exist', async () => {
    await db.owner.query('alter table schema_migrations rename to schema_migrations_hidden');
    try {
      const app = appFor(db.app, REAL_MIGRATIONS);
      const res = await app.inject({ url: '/api/health' });
      expect(res.statusCode).toBe(503);
      await app.close();
    } finally {
      await db.owner.query('alter table schema_migrations_hidden rename to schema_migrations');
    }
  });

  it('returns 503 when the database is unreachable', async () => {
    const dead = createPool('postgres://nobody:nope@127.0.0.1:1/none', {
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    try {
      const app = appFor(dead, REAL_MIGRATIONS);
      const res = await app.inject({ url: '/api/health' });
      expect(res.statusCode).toBe(503);
      await app.close();
    } finally {
      await dead.end().catch(() => undefined);
    }
  });
});
