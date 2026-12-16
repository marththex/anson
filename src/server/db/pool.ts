import pg from 'pg';

export type Pool = pg.Pool;

export interface PoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
}

/** Creates a connection pool. Idle-client errors (server restart, network drop) are swallowed so
 * they cannot crash the process; the failing query itself still reports its own error. */
export function createPool(url: string, options: PoolOptions = {}): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  pool.on('error', () => undefined);
  return pool;
}
