import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { devRoot, startEmbeddedPg } from '../../scripts/embedded-pg.js';

const run = promisify(execFile);

async function versionOf(url: string): Promise<string> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const res = await client.query<{ version: string }>('select version()');
    return res.rows[0]?.version ?? '';
  } finally {
    await client.end();
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Jest's module system cannot load the ESM-only embedded-postgres package, so the lifecycle check
// runs the real harness in a child Node process (the global setup runs outside the sandbox).
const lifecycleScript = `
import('./scripts/embedded-pg.ts').then(async ({ startEmbeddedPg }) => {
  const fs = await import('node:fs');
  const dir = process.argv[1];
  const inst = await startEmbeddedPg({ dir, persistent: false });
  const pid = Number(fs.readFileSync(dir + '/postmaster.pid', 'utf8').split(/\\r?\\n/)[0]);
  const version = await new Promise((resolve, reject) => {
    import('pg').then(({ default: pg }) => {
      const c = new pg.Client({ connectionString: inst.ownerUrl });
      c.connect().then(() => c.query('select version()')).then((r) => c.end().then(() => resolve(r.rows[0].version))).catch(reject);
    });
  });
  const aliveBeforeStop = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
  await inst.stop();
  await inst.stop();
  console.log('RESULT ' + JSON.stringify({ pid, version, aliveBeforeStop, url: inst.ownerUrl }));
}).catch((e) => { console.error(e); process.exit(1); });
`;

describe('embedded Postgres harness', () => {
  it('exports a working DATABASE_URL from global setup', async () => {
    const url = process.env.DATABASE_URL;
    expect(url).toBeTruthy();
    expect(await versionOf(url as string)).toMatch(/PostgreSQL 17\./);
  });

  it('starts, serves PostgreSQL 17, and leaves no process or directory after stop', async () => {
    const dir = path.join(devRoot(), `pg-itest-${process.pid}`);
    const { stdout } = await run(
      process.execPath,
      ['--import', 'tsx', '-e', lifecycleScript, dir],
      { cwd: process.cwd(), timeout: 25000 },
    );
    const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
    const result = JSON.parse((line ?? 'RESULT {}').slice(7)) as {
      pid: number;
      version: string;
      aliveBeforeStop: boolean;
      url: string;
    };
    expect(result.version).toMatch(/PostgreSQL 17\./);
    expect(result.aliveBeforeStop).toBe(true);
    expect(result.url).toMatch(/\/anson$/);
    expect(existsSync(dir)).toBe(false);
    expect(alive(result.pid)).toBe(false);
  });

  it('refuses a data directory outside .anson-dev', async () => {
    await expect(
      startEmbeddedPg({ dir: path.join(process.cwd(), 'not-allowed'), persistent: false }),
    ).rejects.toThrow(/outside/);
  });
});
