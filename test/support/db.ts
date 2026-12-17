// Integration database helpers (design 2.3). Global setup migrates `anson_template` once and sets
// the `anson_app` password once, from TEST_APP_PASSWORD. Every test file then clones the template
// with `createTestDb()`. TEST_APP_PASSWORD is the only source of that password: tests never set or
// reset the cluster-wide `anson_app` role themselves.
import { randomBytes } from 'node:crypto';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import { TEMPLATE_DB, TEST_APP_PASSWORD } from './db-constants';

export { TEMPLATE_DB, TEST_APP_PASSWORD };

export interface TestDb {
  /** Name of the cloned database (`t_<random>`). */
  name: string;
  ownerUrl: string;
  appUrl: string;
  /** Connected as the database owner (DDL, fixtures, assertions). */
  owner: Pool;
  /** Connected as `anson_app`, the runtime role. */
  app: Pool;
  /** Closes both pools. The database itself is dropped by the single sweep in global teardown (and
   * setup), because DROP DATABASE forces a checkpoint and is slow when each file does it. Safe to
   * call twice. */
  drop(): Promise<void>;
  /** Closes both pools and drops the database now (for tests of dropping itself). Safe to call twice. */
  dropNow(): Promise<void>;
}

export interface TestDbOptions {
  /** Max connections per pool. Default 4. */
  max?: number;
}

/** The cluster's owner URL that global setup exported. */
export function clusterUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') throw new Error('DATABASE_URL is not set (global setup)');
  return url;
}

/** `base` pointed at `database`, optionally logging in as another user. */
export function urlForDatabase(
  base: string,
  database: string,
  user?: { name: string; password: string },
): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  if (user) {
    url.username = encodeURIComponent(user.name);
    url.password = encodeURIComponent(user.password);
  }
  return url.toString();
}

/** `anson_app` credentials from the shared password source. */
export function appUser(): { name: string; password: string } {
  return { name: 'anson_app', password: TEST_APP_PASSWORD };
}

async function dropDatabase(base: string, name: string): Promise<void> {
  const admin = createPool(base, { max: 1 });
  try {
    await admin.query(`drop database if exists ${name} with (force)`);
  } finally {
    await admin.end();
  }
}

const CLONE_ATTEMPTS = 40;

async function cloneTemplate(base: string, name: string): Promise<void> {
  const admin = createPool(base, { max: 1, connectionTimeoutMillis: 120_000 });
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await admin.query(`create database ${name} template ${TEMPLATE_DB}`);
        return;
      } catch (e) {
        // 55006: the template is briefly in use by a concurrent clone.
        if (attempt >= CLONE_ATTEMPTS || (e as { code?: string }).code !== '55006') throw e;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50 * attempt, 500)));
      }
    }
  } finally {
    await admin.end();
  }
}

/** Clones the migrated template into a fresh database for one test file. Call `drop()` (closes the pools) in afterAll. */
export async function createTestDb(options: TestDbOptions = {}): Promise<TestDb> {
  const base = clusterUrl();
  const name = `t_${randomBytes(6).toString('hex')}`;
  await cloneTemplate(base, name);
  const ownerUrl = urlForDatabase(base, name);
  const appUrl = urlForDatabase(base, name, appUser());
  const max = options.max ?? 4;
  const owner = createPool(ownerUrl, { max });
  const app = createPool(appUrl, { max });
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= (async () => {
      await app.end().catch(() => undefined);
      await owner.end().catch(() => undefined);
    })();
    return closed;
  };
  let dropped: Promise<void> | undefined;
  const dropNow = (): Promise<void> => {
    dropped ??= (async () => {
      await close();
      await dropDatabase(base, name);
    })();
    return dropped;
  };
  return { name, ownerUrl, appUrl, owner, app, drop: close, dropNow };
}
