// One-shot cleanup for the integration harness. DROP DATABASE forces a checkpoint, so test files
// only close their pools; the databases they cloned are dropped here, once, by global teardown
// (external cluster) and by global setup (leftovers of a crashed run).
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { FIXTURE_DIR_PREFIXES, TEMPLATE_DB, TEST_DB_LIKE } from './db-constants';

/** Drops every `t_*` database on the cluster, and optionally the template. Returns the names. */
export async function sweepDatabases(
  url: string,
  options: { template: boolean },
): Promise<string[]> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 120_000 });
  await client.connect();
  const dropped: string[] = [];
  try {
    const res = await client.query<{ datname: string }>(
      `select datname from pg_database where datname like $1 or datname = $2 order by datname`,
      [TEST_DB_LIKE, options.template ? TEMPLATE_DB : ''],
    );
    for (const { datname } of res.rows) {
      // Belt and braces: never drop template0/template1 or anything that is not ours.
      if (datname !== TEMPLATE_DB && !/^t_[a-z0-9_]+$/.test(datname)) continue;
      await client.query(`drop database if exists "${datname.replace(/"/g, '""')}" with (force)`);
      dropped.push(datname);
    }
  } finally {
    await client.end();
  }
  return dropped;
}

/** Removes fixture dirs of crashed runs from `root` (the dev root). Returns the names. */
export function sweepFixtureDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(root)) {
    if (!FIXTURE_DIR_PREFIXES.some((p) => name.startsWith(p))) continue;
    try {
      rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 5 });
      removed.push(name);
    } catch {
      // still locked; the leftovers check reports it
    }
  }
  return removed;
}
