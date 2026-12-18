// Fails when the integration harness left something behind: an embedded Postgres process, a
// `pg-test-*` / `pg-itest-*` data dir, a fixture dir under `.anson-dev/`, or (when DATABASE_URL
// points at an external cluster) `anson_template` or a `t_*` clone. Run it after a test run:
// `npm run check:test-leftovers`. The persistent dev cluster (`.anson-dev/pg`) is not a leftover.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { FIXTURE_DIR_PREFIXES, TEMPLATE_DB, TEST_DB_LIKE } from '../test/support/db-constants.js';
import { devRoot } from './embedded-pg.js';

// `e2e-<pid>` is the data dir of scripts/e2e-server.ts.
const TEST_DIR_PREFIXES = ['pg-test-', 'pg-itest-', 'e2e-', ...FIXTURE_DIR_PREFIXES];

/** Names in `root` that belong to the test harness. */
export function findDirLeftovers(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => TEST_DIR_PREFIXES.some((p) => name.startsWith(p)))
    .sort();
}

/** Command lines of postgres processes that run out of a harness data dir under `root`. */
export function findProcessLeftovers(commandLines: string[], root: string): string[] {
  const norm = (s: string): string => s.replaceAll('\\', '/').toLowerCase();
  const base = `${norm(root)}/`;
  return commandLines.filter((line) => {
    const l = norm(line);
    return TEST_DIR_PREFIXES.some((p) => l.includes(`${base}${p}`));
  });
}

export function postgresCommandLines(): string[] {
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | ForEach-Object { $_.CommandLine }`,
      ],
      { encoding: 'utf8' },
    );
    return out.split(/\r?\n/).filter((l) => l.trim() !== '');
  }
  const out = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
  return out.split('\n').filter((l) => /postgres/.test(l));
}

async function findDatabaseLeftovers(url: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const res = await client.query<{ datname: string }>(
      `select datname from pg_database where datname like $1 or datname = $2 order by datname`,
      [TEST_DB_LIKE, TEMPLATE_DB],
    );
    return res.rows.map((r) => r.datname);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const root = devRoot();
  const problems: string[] = [];
  for (const name of findDirLeftovers(root)) {
    problems.push(`directory left behind: ${path.join(root, name)}`);
  }
  for (const line of findProcessLeftovers(postgresCommandLines(), root)) {
    problems.push(`postgres process left running: ${line}`);
  }
  const url = process.env.DATABASE_URL;
  if (url) {
    try {
      for (const name of await findDatabaseLeftovers(url)) {
        problems.push(`database left behind on DATABASE_URL: ${name}`);
      }
    } catch (e) {
      problems.push(`could not check DATABASE_URL: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (problems.length > 0) {
    console.error(`Test harness left leftovers:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log('No test leftovers.');
}

if (/check-test-leftovers\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
