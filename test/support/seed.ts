// Reusable demo seed for integration tests, metrics and eval or e2e fixtures (P2-17). Wraps the
// generator in `src/server/seed/demo.ts`: defaults to seed 1, board `DEMO`, the fixed anchor, a known
// password and an Admin Owner (`demo-alex`), and throws on a refusal so a fixture never limps on.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { seedDemo as runSeed } from '../../src/server/seed/demo';
import type { SeedOptions, SeedSummary } from '../../src/server/seed/demo';
import { appUser } from './db';
import type { TestDb } from './db';

export const DEMO_TEST_PASSWORD = 'demo-password-1';

export type { SeedOptions, SeedSummary };

/** Seeds one demo board in the test database through the runtime (`anson_app`) pool. */
export async function seedDemo(
  db: Pick<TestDb, 'app'>,
  opts: Partial<SeedOptions> = {},
): Promise<SeedSummary> {
  const result = await runSeed(db.app, {
    seed: 1,
    boardKey: 'DEMO',
    password: DEMO_TEST_PASSWORD,
    ownerAdmin: true,
    ...opts,
  });
  if (!result.ok) throw new Error(`seedDemo failed: ${result.error.message}`);
  return result.value;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `main.ts seed-demo <args>` as a child process against the test database (as `anson_app`). */
export function runSeedCli(
  db: Pick<TestDb, 'ownerUrl'>,
  args: readonly string[],
  env: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/server/main.ts', 'seed-demo', ...args],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          LOG_LEVEL: 'silent',
          ANSON_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
          ANSON_DB_PASSWORD: appUser().password,
          ANSON_DATA_DIR: dataDir,
          NODE_ENV: 'test',
          ANSON_DEMO_PASSWORD: '',
          DATABASE_URL: db.ownerUrl,
          ...env,
        },
        windowsHide: true,
      },
    );
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`seed-demo CLI timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const dataDir = mkdtempSync(path.join(tmpdir(), 'anson-seed-'));
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
