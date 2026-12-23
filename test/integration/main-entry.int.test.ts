import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appUser, createTestDb, urlForDatabase } from '../support/db';
import type { TestDb } from '../support/db';

// Each case starts a tsx child process, which is slow when the machine is busy.
jest.setTimeout(150_000);

const ROOT = process.cwd();
const REAL_MIGRATIONS = path.join(ROOT, 'migrations');

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let db: TestDb;
let tmpRoot: string;

beforeAll(async () => {
  db = await createTestDb();
  tmpRoot = await fs.mkdtemp(path.join(tmpdir(), 'anson-main-'));
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await db.drop();
});

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LOG_LEVEL: 'silent',
    ANSON_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ANSON_DB_PASSWORD: appUser().password,
    ANSON_DATA_DIR: tmpRoot,
    ...extra,
  };
}

function start(args: string[], env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', ...args], {
    cwd: ROOT,
    env,
    windowsHide: true,
  });
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = start(args, env);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function dirWithPending(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpRoot, 'm-'));
  for (const name of await fs.readdir(REAL_MIGRATIONS)) {
    await fs.copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
  }
  const count = (await fs.readdir(dir)).length;
  await fs.writeFile(
    path.join(dir, `${String(count + 1).padStart(4, '0')}_pending.sql`),
    'select 1;',
  );
  return dir;
}

describe('main.ts subcommands', () => {
  it('prints usage and exits 1 for an unknown subcommand', async () => {
    const result = await run(['frobnicate'], baseEnv({}));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Unknown command "frobnicate"');
    expect(result.stderr).toContain('serve, migrate or seed-demo');
  });

  it('seed-demo prints its help, and refuses a database that is not migrated', async () => {
    const help = await run(['seed-demo', '--help'], baseEnv({}));
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('--board-key');
    const result = await run(['seed-demo'], baseEnv({}));
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('not implemented');
    expect(result.stderr).toContain('migrate');
  });

  it('serve exits 1 with the migrate hint when the database is behind', async () => {
    const result = await run(
      ['serve'],
      baseEnv({
        DATABASE_URL: db.ownerUrl,
        ANSON_MIGRATIONS_DIR: await dirWithPending(),
        PORT: String(await freePort()),
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('database is behind; run the migrate service');
  });

  it('migrate applies migrations, then serve starts with a passwordless runtime URL', async () => {
    const fresh = await createTestDb({ max: 1 });
    // Wipe the migrated clone so `migrate` has real work to do.
    await fresh.owner.query('drop schema public cascade; create schema public;');
    const name = fresh.name;
    try {
      const ownerUrl = urlForDatabase(db.ownerUrl, name);
      const migrated = await run(['migrate'], baseEnv({ DATABASE_URL: ownerUrl }));
      expect(migrated.stderr).toBe('');
      expect(migrated.code).toBe(0);
      const fileCount = (await fs.readdir(REAL_MIGRATIONS)).length;
      expect(migrated.stdout).toContain(`${fileCount} applied, 0 already applied`);

      const url = new URL(urlForDatabase(db.ownerUrl, name));
      url.username = 'anson_app';
      url.password = '';
      const port = await freePort();
      const child = start(
        ['serve'],
        baseEnv({ ANSON_DATABASE_URL: url.toString(), PORT: String(port), HOST: '127.0.0.1' }),
      );
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      try {
        let body: unknown;
        const deadline = Date.now() + 100_000;
        while (body === undefined && Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (res.status === 200) body = await res.json();
          } catch {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
        expect(stderr).toBe('');
        expect(body).toEqual({ ok: true, version: expect.any(String) as string });
      } finally {
        child.kill();
        await new Promise((r) => child.once('close', r));
      }
    } finally {
      await fresh.drop();
    }
  });
});
