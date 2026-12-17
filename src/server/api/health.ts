import type { FastifyInstance } from 'fastify';
import { commandError, err, ok } from '../../shared/index.js';
import type { Result } from '../../shared/index.js';
import { PUBLIC_ROUTE_CONFIG } from '../auth/hook.js';
import { loadMigrationFiles } from '../db/migrations-dir.js';
import type { Pool } from '../db/pool.js';
import { redact } from '../security/redact.js';

export const BEHIND_MESSAGE = 'database is behind; run the migrate service';

export interface MigrationState {
  /** Highest version recorded in `schema_migrations`. */
  applied: number;
  /** Highest version among the files on disk. */
  expected: number;
}

/** Answers "is the database reachable and are migrations current?". */
export interface HealthProbe {
  check(): Promise<Result<MigrationState>>;
}

const MISSING_TABLE = '42P01';
export const HEALTH_QUERY_TIMEOUT_MS = 4000;

/**
 * Reads the highest applied version (as the runtime role) and compares it with the files
 * shipped with the app (design 3.5). Behind means fewer versions applied than files on disk.
 */
export async function checkMigrations(
  pool: Pool,
  migrationsDir: string,
): Promise<Result<MigrationState>> {
  const files = await loadMigrationFiles(migrationsDir);
  if (!files.ok) return files;
  const expected = files.value.reduce((max, f) => Math.max(max, f.version), 0);
  let applied: number;
  try {
    const query = pool.query<{ version: number }>(
      'select coalesce(max(version), 0)::int as version from schema_migrations',
    );
    // Bounds both connection wait and query time, so a hung database cannot pile up handlers.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('health query timed out')),
        HEALTH_QUERY_TIMEOUT_MS,
      );
    });
    let result: Awaited<typeof query>;
    try {
      result = await Promise.race([query, timeout]);
    } finally {
      clearTimeout(timer);
    }
    applied = result.rows[0]?.version ?? 0;
  } catch (e) {
    if ((e as { code?: unknown }).code === MISSING_TABLE) {
      return err(commandError('internal', BEHIND_MESSAGE));
    }
    return err(commandError('internal', 'the database cannot be reached'));
  }
  if (applied < expected) return err(commandError('internal', BEHIND_MESSAGE));
  return ok({ applied, expected });
}

export function createHealthProbe(pool: Pool, migrationsDir: string): HealthProbe {
  return { check: () => checkMigrations(pool, migrationsDir) };
}

/** Registers `GET /api/health`: `{ok, version}` with 200, or `{ok:false, version}` with 503. */
export function registerHealthRoute(
  app: FastifyInstance,
  probe: HealthProbe,
  version: string,
): void {
  app.get('/api/health', { config: PUBLIC_ROUTE_CONFIG }, async (request, reply) => {
    let result: Result<MigrationState>;
    try {
      result = await probe.check();
    } catch {
      result = err(commandError('internal', 'health check failed'));
    }
    if (result.ok) return { ok: true, version };
    request.log.warn({ reason: redact(result.error.message) }, 'health check failed');
    return reply.status(503).send({ ok: false, version });
  });
}
