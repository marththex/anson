import type { PoolClient } from 'pg';
import { commandError, err, ok } from '../../shared/index.js';
import type { Result } from '../../shared/index.js';
import { redactError, registerSecret } from '../security/redact.js';
import type { SecretValue } from '../security/secret-value.js';
import { loadMigrationFiles, migrationFileName } from './migrations-dir.js';
import type { MigrationFile } from './migrations-dir.js';
import { createPool } from './pool.js';
import { enforceAppPrivileges, ensureRoles, withRoleLock } from './roles.js';

/** Advisory lock key that serializes migration runners (design 3.5). */
export const MIGRATION_LOCK_KEY = 727274;

export interface MigrateOptions {
  /** Owner connection URL. */
  databaseUrl: string | SecretValue;
  /** Password to set on `anson_app` (from the secrets file). */
  appPassword: string;
  /** Directory of `NNNN_name.sql` files. */
  migrationsDir: string;
  /** Receives progress lines (file names and counts only). Defaults to nothing. */
  log?: (line: string) => void;
}

export interface MigrateSummary {
  /** File names applied by this run, in order. */
  applied: string[];
  alreadyApplied: number;
  /** `n applied, m already applied`. */
  line: string;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

function fail(message: string): Result<never> {
  return err(commandError('internal', message));
}

function summaryLine(applied: number, already: number): string {
  return `${applied} applied, ${already} already applied`;
}

/** Steps 4 and 5 of design 3.5. Returns the pending files, or the first problem found. */
function planMigrations(files: MigrationFile[], applied: AppliedRow[]): Result<MigrationFile[]> {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of applied) {
    const file = byVersion.get(row.version);
    const label = migrationFileName(row.version, row.name);
    if (file === undefined || file.name !== row.name) {
      return fail(`migration ${label} was applied but its file is missing`);
    }
    if (file.checksum !== row.checksum) {
      return fail(`migration ${label} was modified after it was applied`);
    }
  }
  for (const [i, file] of files.entries()) {
    if (file.version !== i + 1) {
      const expected = String(i + 1).padStart(4, '0');
      return fail(`migration numbering has a gap: expected ${expected}, found ${file.fileName}`);
    }
  }
  const appliedVersions = new Set(applied.map((r) => r.version));
  const highest = applied.reduce((max, r) => Math.max(max, r.version), 0);
  const pending = files.filter((f) => !appliedVersions.has(f.version));
  for (const file of pending) {
    if (file.version < highest) {
      return fail(
        `migration ${file.fileName} is out of order: version ${String(highest).padStart(4, '0')} is already applied`,
      );
    }
  }
  return ok(pending);
}

async function applyFile(client: PoolClient, file: MigrationFile): Promise<Result<void>> {
  try {
    await client.query('begin');
    await client.query(file.sql);
    await client.query(
      'insert into schema_migrations (version, name, checksum) values ($1, $2, $3)',
      [file.version, file.name, file.checksum],
    );
    await client.query('commit');
    return ok(undefined);
  } catch (e) {
    try {
      await client.query('rollback');
    } catch {
      // The connection is gone; the lock goes with it.
    }
    return fail(`migration ${file.fileName} failed: ${redactError(e)}`);
  }
}

async function applyPending(
  client: PoolClient,
  options: MigrateOptions,
  log: (line: string) => void,
): Promise<Result<MigrateSummary>> {
  const loaded = await loadMigrationFiles(options.migrationsDir);
  if (!loaded.ok) return loaded;
  const rows = await client.query<AppliedRow>(
    'select version, name, checksum from schema_migrations order by version',
  );
  const plan = planMigrations(loaded.value, rows.rows);
  if (!plan.ok) return plan;

  const applied: string[] = [];
  for (const file of plan.value) {
    log(`applying ${file.fileName}`);
    const result = await applyFile(client, file);
    if (!result.ok) return result;
    applied.push(file.fileName);
  }
  const line = summaryLine(applied.length, rows.rows.length);
  log(line);
  return ok({ applied, alreadyApplied: rows.rows.length, line });
}

async function runLocked(
  client: PoolClient,
  options: MigrateOptions,
  url: string,
  log: (line: string) => void,
): Promise<Result<MigrateSummary>> {
  const encoding = await client.query<{ server_encoding: string }>('show server_encoding');
  const serverEncoding = encoding.rows[0]?.server_encoding;
  if (serverEncoding !== 'UTF8') {
    return fail(
      `the database encoding is ${String(serverEncoding)}, but Anson needs UTF8: create the database with ENCODING 'UTF8'`,
    );
  }
  await withRoleLock(url, () => ensureRoles(client, options.appPassword));
  await client.query(
    `create table if not exists schema_migrations (
       version int primary key,
       name text not null,
       checksum text not null,
       applied_at timestamptz not null default now()
     )`,
  );
  // Before any migration runs, and again afterwards even when one fails, so a failed or aborted
  // run still leaves `anson_app` unable to DELETE, TRUNCATE or write `schema_migrations`.
  await enforceAppPrivileges(client);
  let result: Result<MigrateSummary>;
  try {
    result = await applyPending(client, options, log);
  } catch (e) {
    await enforceAppPrivileges(client).catch(() => undefined);
    throw e;
  }
  if (result.ok) {
    await enforceAppPrivileges(client);
  } else {
    await enforceAppPrivileges(client).catch(() => undefined);
  }
  return result;
}

/**
 * Applies pending migrations (design 3.5). Takes the advisory lock, so concurrent runners queue
 * and the later ones find everything applied. Expected failures (a modified, missing, gapped or
 * out-of-order file, or a failing file) come back as an error Result naming the file; messages
 * pass through the redaction registry and never include the password or the connection URL.
 */
export async function runMigrations(options: MigrateOptions): Promise<Result<MigrateSummary>> {
  const log = options.log ?? ((): void => undefined);
  if (options.appPassword === '') return fail('the anson_app password must not be empty');
  registerSecret(options.appPassword);
  const url =
    typeof options.databaseUrl === 'string' ? options.databaseUrl : options.databaseUrl.reveal();
  const pool = createPool(url, { max: 1 });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (e) {
    await pool.end().catch(() => undefined);
    return fail(`cannot connect to the database: ${redactError(e)}`);
  }
  let broken = false;
  client.on('error', () => {
    broken = true;
  });
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await runLocked(client, options, url, log);
    } finally {
      try {
        await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      } catch {
        broken = true; // closing the session releases the lock
      }
    }
  } catch (e) {
    broken = true;
    return fail(`migration run failed: ${redactError(e)}`);
  } finally {
    client.release(broken);
    await pool.end().catch(() => undefined);
  }
}
