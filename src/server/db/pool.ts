import pg from 'pg';
import { registerSecret } from '../security/redact.js';

export type Pool = pg.Pool;

export interface PoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
}

/** Registers the URL's password (raw and decoded) so `redact` removes it from error text. */
export function registerUrlPassword(url: string): void {
  try {
    const { password } = new URL(url);
    registerSecret(password);
    registerSecret(decodeURIComponent(password));
  } catch {
    // Not a parseable URL: pg will report that itself.
  }
}

/** Creates a connection pool. Idle-client errors (server restart, network drop) are swallowed so
 * they cannot crash the process; the failing query itself still reports its own error. */
export function createPool(url: string, options: PoolOptions = {}): Pool {
  registerUrlPassword(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  pool.on('error', () => undefined);
  return pool;
}
