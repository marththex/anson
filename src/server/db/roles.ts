import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { createPool } from './pool.js';

/** The runtime role (design 3.5). It never owns objects and is never granted DELETE or TRUNCATE. */
export const APP_ROLE = 'anson_app';

/** Cluster-wide lock for role setup. Advisory locks are per database, so it is taken on the
 * `postgres` maintenance database, where every runner in the cluster meets. */
export const ROLE_LOCK_KEY = 727275;

const SCRAM_ITERATIONS = 4096;
const SCRAM_SALT_BYTES = 16;
const RETRYABLE_ROLE_ERRORS = new Set(['XX000', '42710', '40001', '40P01']);
const ROLE_ATTEMPTS = 5;

function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * A PostgreSQL SCRAM-SHA-256 verifier for `password`, so the plaintext never appears in
 * statement text (server logs record failing statements). Format:
 * `SCRAM-SHA-256$<iterations>:<salt b64>$<StoredKey b64>:<ServerKey b64>`.
 * Passwords with non-ASCII or control characters return undefined: the server applies SASLprep to
 * those, so they are left to the server to hash.
 */
export function scramVerifier(password: string): string | undefined {
  if (!/^[\x20-\x7e]+$/.test(password)) return undefined;
  const salt = randomBytes(SCRAM_SALT_BYTES);
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, 'sha256');
  const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

function errorCode(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function createOrAlterRole(client: PoolClient, appPassword: string): Promise<void> {
  const existing = await client.query('select 1 from pg_roles where rolname = $1', [APP_ROLE]);
  if (existing.rowCount === 0) {
    try {
      await client.query(`create role ${APP_ROLE} login`);
    } catch (e) {
      if (errorCode(e) !== '42710') throw e; // created by a runner in another database: fine
    }
  }
  const secret = scramVerifier(appPassword) ?? appPassword;
  // `%L` builds the literal on the server. Attributes are reset on every run, so a restored or
  // hand-edited role cannot keep extra powers.
  const alter = await client.query<{ stmt: string }>(
    `select format(
       'alter role %I with login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password %L',
       $1::text, $2::text) as stmt`,
    [APP_ROLE, secret],
  );
  await client.query(alter.rows[0]?.stmt ?? '');
}

/**
 * Creates `anson_app` (LOGIN, no other powers) if missing and, on every run, resets its
 * attributes and password, so a restored database accepts the password in the current secrets
 * file. Then grants CONNECT and schema USAGE, revokes CREATE on `public` from PUBLIC, and sets
 * default privileges: tables the owner creates later start with `SELECT, INSERT` only (each
 * migration grants UPDATE where a table is mutable) and never DELETE. Must run as the owner role.
 * CREATE and ALTER ROLE are cluster-wide, so they retry when another database's runner races.
 */
export async function ensureRoles(client: PoolClient, appPassword: string): Promise<void> {
  if (appPassword === '') throw new Error('the anson_app password must not be empty');
  for (let attempt = 1; ; attempt++) {
    try {
      await createOrAlterRole(client, appPassword);
      break;
    } catch (e) {
      const code = errorCode(e);
      if (attempt >= ROLE_ATTEMPTS || code === undefined || !RETRYABLE_ROLE_ERRORS.has(code)) {
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
  const grant = await client.query<{ stmt: string }>(
    `select format('grant connect on database %I to %I', current_database(), $1::text) as stmt`,
    [APP_ROLE],
  );
  await client.query(grant.rows[0]?.stmt ?? '');
  await client.query(`grant usage on schema public to ${APP_ROLE}`);
  await client.query('revoke create on schema public from public');
  await client.query(
    `alter default privileges in schema public revoke update, delete, truncate on tables from ${APP_ROLE}`,
  );
  await client.query(
    `alter default privileges in schema public grant select, insert on tables to ${APP_ROLE}`,
  );
  await client.query(
    `alter default privileges in schema public grant usage, select on sequences to ${APP_ROLE}`,
  );
}

/**
 * Runs `fn` while holding the cluster-wide role lock. If the maintenance database cannot be
 * reached the lock is skipped; `ensureRoles` still retries on the race errors.
 */
export async function withRoleLock<T>(databaseUrl: string, fn: () => Promise<T>): Promise<T> {
  let maintenanceUrl: string;
  try {
    const url = new URL(databaseUrl);
    url.pathname = '/postgres';
    maintenanceUrl = url.toString();
  } catch {
    return fn();
  }
  const pool = createPool(maintenanceUrl, { max: 1, connectionTimeoutMillis: 5000 });
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('select pg_advisory_lock($1)', [ROLE_LOCK_KEY]);
  } catch {
    client?.release(true);
    client = undefined;
  }
  try {
    return await fn();
  } finally {
    if (client !== undefined) {
      try {
        await client.query('select pg_advisory_unlock($1)', [ROLE_LOCK_KEY]);
        client.release();
      } catch {
        client.release(true);
      }
    }
    await pool.end().catch(() => undefined);
  }
}

/**
 * Deny by default, enforced on every run (also after a failed one): `schema_migrations` is
 * owner-write only, and DELETE, TRUNCATE, TRIGGER and REFERENCES are stripped from every table in
 * `public` for `anson_app` (DELETE and TRUNCATE also for PUBLIC), so a migration that grants them
 * by mistake cannot give the runtime role the power to delete.
 */
export async function enforceAppPrivileges(client: PoolClient): Promise<void> {
  await client.query(
    `revoke insert, update, delete, truncate on schema_migrations from ${APP_ROLE}`,
  );
  await client.query(`grant select on schema_migrations to ${APP_ROLE}`);
  await client.query(
    `revoke delete, truncate, trigger, references on all tables in schema public from ${APP_ROLE}`,
  );
  await client.query(
    `revoke delete, truncate, trigger, references on all tables in schema public from public`,
  );
}
