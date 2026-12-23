// Embedded PostgreSQL for tests and `npm run dev:db` (design 2.3). Binaries live in node_modules,
// data lives under .anson-dev/ (gitignored). Everything this file deletes is inside .anson-dev/.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import pgLib from 'pg';

export interface EmbeddedPgOptions {
  /** Data directory. Defaults to `.anson-dev/pg` (persistent) or `.anson-dev/pg-test-<pid>`. */
  dir?: string;
  /** Fixed port. Default: a free port chosen at start. */
  port?: number;
  /** Persistent (dev) instances keep their data dir on stop; others delete it. */
  persistent: boolean;
  /** Test-only: fsync, synchronous_commit and full_page_writes off, so the checkpoint in CREATE and
   * DROP DATABASE is fast. A crash can corrupt such a cluster, which is fine for a throwaway one.
   * Never set for the persistent dev cluster. */
  relaxedDurability?: boolean;
  /** Stop and `process.exit(0)` on SIGINT/SIGTERM (default true). A host that owns its signals
   * (the Playwright runner) sets false so Ctrl+C keeps its own exit code. */
  handleSignals?: boolean;
}

export interface EmbeddedPg {
  ownerUrl: string;
  port: number;
  dir: string;
  stop(): Promise<void>;
}

interface PgInstance {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  createDatabase(name: string): Promise<void>;
}
type PgConstructor = new (options: Record<string, unknown>) => PgInstance;

const USER = 'postgres';
const PASSWORD = 'postgres';
const DATABASE = 'anson';
const TEST_DIR_PREFIX = 'pg-test-';
const STALE_PREFIXES = [TEST_DIR_PREFIX, 'pg-itest-', 'e2e-'];

export function devRoot(): string {
  return path.resolve(process.env.ANSON_DEV_DIR ?? path.join(process.cwd(), '.anson-dev'));
}

function assertInside(root: string, target: string): void {
  const rel = path.relative(root, path.resolve(target));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to touch ${target}: outside ${root}`);
  }
}

function removeDir(root: string, dir: string): void {
  assertInside(root, dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function loadEmbeddedPostgres(): PgConstructor {
  // The package is ESM only. Node's own require(esm) loads it, so this also works inside Jest
  // (CommonJS) without going through Jest's module system.
  const nodeModule = process.getBuiltinModule('node:module');
  const req = nodeModule.createRequire(path.join(process.cwd(), 'package.json'));
  const mod = req('embedded-postgres') as { default?: PgConstructor } & PgConstructor;
  return mod.default ?? mod;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isPostgresProcess(pid: number): boolean {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
      });
      return /postgres/i.test(out);
    }
    const comm = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
    return /postgres/i.test(comm);
  } catch {
    return false;
  }
}

function readPostmasterPid(dir: string): { pid: number; port: number | undefined } | undefined {
  const file = path.join(dir, 'postmaster.pid');
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const pid = Number(lines[0]);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const port = Number(lines[3]);
  return { pid, port: Number.isInteger(port) && port > 0 ? port : undefined };
}

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // already gone
  }
}

/** Removes `pg-test-<pid>`, `pg-itest-<pid>` and `e2e-<pid>` (scripts/e2e-server.ts data) dirs whose owner process is gone, killing a postgres left in them. */
export function cleanStaleTestDirs(root: string = devRoot()): void {
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    const prefix = STALE_PREFIXES.find((p) => name.startsWith(p));
    if (!prefix) continue;
    // `<pid>` or `<pid>-<label>` (a second server of one process).
    const ownerPid = Number(/^\d+/.exec(name.slice(prefix.length))?.[0]);
    if (!Number.isInteger(ownerPid) || ownerPid === process.pid || isRunning(ownerPid)) continue;
    const dir = path.join(root, name);
    const pm = readPostmasterPid(dir);
    if (pm && isRunning(pm.pid) && isPostgresProcess(pm.pid)) killTree(pm.pid);
    try {
      removeDir(root, dir);
    } catch {
      // still locked; the next run tries again
    }
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** initdb flags: every database is UTF-8 (story text, names, emoji) with the neutral C locale, on
 * every OS (the Windows default would be a single-byte code page). */
export const INITDB_FLAGS = ['--encoding=UTF8', '--locale=C'];

/** postgres flags for throwaway test clusters (see EmbeddedPgOptions.relaxedDurability). */
export const RELAXED_DURABILITY_FLAGS = [
  '-c',
  'fsync=off',
  '-c',
  'synchronous_commit=off',
  '-c',
  'full_page_writes=off',
];

/** True when the running cluster's template database is UTF-8. */
async function isUtf8Cluster(port: number): Promise<boolean> {
  const client = new pgLib.Client({ connectionString: ownerUrlFor(port, 'postgres') });
  await client.connect();
  try {
    const res = await client.query<{ enc: string }>(
      `select pg_encoding_to_char(encoding) as enc from pg_database where datname = 'template1'`,
    );
    return res.rows[0]?.enc === 'UTF8';
  } finally {
    await client.end();
  }
}

export function ownerUrlFor(port: number, database: string = DATABASE): string {
  return `postgres://${USER}:${PASSWORD}@127.0.0.1:${port}/${database}`;
}

export async function startEmbeddedPg(options: EmbeddedPgOptions): Promise<EmbeddedPg> {
  const root = devRoot();
  const defaultDir = path.join(
    root,
    options.persistent ? 'pg' : `${TEST_DIR_PREFIX}${process.pid}`,
  );
  const dir = path.resolve(options.dir ?? defaultDir);
  assertInside(root, dir);
  await mkdir(root, { recursive: true });
  if (!options.persistent) cleanStaleTestDirs(root);

  // A leftover postmaster.pid is stale when its process is gone; a live one means the dir is in use.
  const existing = readPostmasterPid(dir);
  if (existing) {
    if (isRunning(existing.pid) && isPostgresProcess(existing.pid)) {
      const where = existing.port ? ` on port ${existing.port}` : '';
      throw new Error(`Embedded Postgres already runs for ${dir}${where} (pid ${existing.pid})`);
    }
    rmSync(path.join(dir, 'postmaster.pid'), { force: true });
  }

  const isNew = !existsSync(path.join(dir, 'PG_VERSION'));
  if (isNew) removeDir(root, dir); // a half-initialised dir is unusable
  const EmbeddedPostgres = loadEmbeddedPostgres();

  const quiet = (): void => undefined;
  let initialised = !isNew;
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = options.port ?? (await freePort());
    const pg = new EmbeddedPostgres({
      databaseDir: dir,
      user: USER,
      password: PASSWORD,
      port,
      persistent: true,
      initdbFlags: INITDB_FLAGS,
      postgresFlags: options.relaxedDurability ? RELAXED_DURABILITY_FLAGS : [],
      onLog: quiet,
      onError: quiet,
    });
    try {
      const fresh = !initialised;
      if (fresh) {
        await pg.initialise();
        initialised = true;
      }
      await pg.start();
      if (!fresh && !(await isUtf8Cluster(port))) {
        // A cluster from before the UTF-8 rule is disposable dev data: re-create it.
        await pg.stop();
        removeDir(root, dir);
        initialised = false;
        continue;
      }
    } catch (e) {
      lastError = e;
      await pg.stop().catch(quiet);
      if (options.port !== undefined || !initialised) break;
      continue; // port taken between probe and start: pick another
    }
    return await finish(pg, port);
  }
  throw new Error('Embedded Postgres failed to start', { cause: lastError });

  async function finish(pg: PgInstance, port: number): Promise<EmbeddedPg> {
    let stopped: Promise<void> | undefined;
    // 'exit' handlers must be synchronous: kill the postgres tree, then remove the dir.
    const onExit = (): void => {
      const pm = readPostmasterPid(dir);
      if (pm && isRunning(pm.pid) && isPostgresProcess(pm.pid)) killTree(pm.pid);
      if (!options.persistent) {
        try {
          removeDir(root, dir);
        } catch {
          // ignore
        }
      }
    };
    const onSignal = (): void => {
      void stop().finally(() => process.exit(0));
    };
    const stop = (): Promise<void> => {
      stopped ??= (async () => {
        process.off('exit', onExit);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        await pg.stop().catch(quiet);
        if (!options.persistent) {
          try {
            removeDir(root, dir);
          } catch {
            // best effort; cleanStaleTestDirs retries on the next run
          }
        }
      })();
      return stopped;
    };
    process.on('exit', onExit);
    if (options.handleSignals !== false) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }

    try {
      await pg.createDatabase(DATABASE);
    } catch (e) {
      // Persistent dirs already hold the database from an earlier run.
      if (!/already exists/i.test(String((e as Error).message))) {
        await stop();
        throw e;
      }
    }
    return { ownerUrl: ownerUrlFor(port), port, dir, stop };
  }
}
