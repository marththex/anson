import { AsyncLocalStorage } from 'node:async_hooks';
import type { PoolClient, QueryResultRow } from 'pg';
import type { CommandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Pool } from './pool.js';
import { mapPgError } from './sql.js';

/** A query handle bound to one transaction. Values always travel as `$n` parameters. */
export interface Tx {
  /** Runs a statement and returns typed rows. Throws the raw pg error on failure. */
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<R[]>;
  /** Like `query`, but maps database errors (unique, foreign key, check) to a Result.
   * The transaction is aborted by such an error, so return the error from the callback. */
  tryQuery<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<Result<R[], CommandError>>;
}

const active = new AsyncLocalStorage<ReadonlySet<Pool>>();

/** How often a transaction runs in total when PostgreSQL aborts it as a deadlock victim. */
export const TX_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 15;

/** SQLSTATE 40P01 (deadlock detected) and 40001 (serialization failure): the whole transaction can be re-run. */
export function isRetryableError(e: unknown): boolean {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return code === '40P01' || code === '40001';
}

function backoff(attempt: number): Promise<void> {
  const ms = RETRY_BASE_MS * attempt * (0.5 + Math.random());
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTx(client: PoolClient): Tx {
  const query = async <R extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<R[]> => (await client.query<R>(text, [...values])).rows;
  return {
    query,
    async tryQuery<R extends QueryResultRow>(text: string, values: readonly unknown[] = []) {
      try {
        return ok(await query<R>(text, values));
      } catch (e) {
        // A deadlock or serialization failure is not an answer for the caller: it must reach
        // `withTx`, which re-runs the whole transaction.
        if (isRetryableError(e)) throw e;
        return err(mapPgError(e));
      }
    },
  };
}

/**
 * Runs `fn` in a transaction: COMMIT when it returns an ok Result, ROLLBACK when it returns an
 * error Result or throws (the throw is re-raised). Nesting on the same pool is a bug and throws
 * before a second connection is taken, because it would not see the first one's writes.
 *
 * When PostgreSQL aborts the transaction with a deadlock (40P01) or a serialization failure
 * (40001), the whole callback runs again, up to `TX_MAX_ATTEMPTS` times in total with a short
 * jittered pause, and then the error is thrown. The callback must therefore have no side effects
 * outside the transaction (no HTTP call, no file write, no in-memory counter); `pg_notify` is
 * fine because it only fires on commit. The primary defence is still the lock order of
 * AGENTS.md (per-board lock first where board data is written, then `users` rows in ascending id,
 * then dependent rows): this is the safety net.
 */
export async function withTx<T, E = CommandError>(
  pool: Pool,
  fn: (tx: Tx) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const outer = active.getStore();
  if (outer?.has(pool)) {
    throw new Error('withTx: nested transaction on the same pool is not supported');
  }
  const client = await pool.connect();
  let broken = false;
  // A backend dying mid-transaction emits 'error' on the client; without a listener that is an
  // unhandled process error. The failing query rejects, which rolls back and destroys the client.
  const onClientError = (): void => {
    broken = true;
  };
  client.on('error', onClientError);
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await client.query('BEGIN');
        const result = await active.run(new Set([...(outer ?? []), pool]), () =>
          fn(makeTx(client)),
        );
        await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
        return result;
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true; // connection is unusable: discard it instead of returning it to the pool
        }
        if (broken || !isRetryableError(e) || attempt >= TX_MAX_ATTEMPTS) throw e;
        await backoff(attempt);
      }
    }
  } finally {
    client.off('error', onClientError);
    client.release(broken);
  }
}
