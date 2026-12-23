import type { E2eServer } from '../scripts/e2e-server.js';

/** Stops both throwaway apps gracefully (idempotent): Postgres and the data dirs are removed. */
export default async function globalTeardown(): Promise<void> {
  const holder = globalThis as { __ansonE2e?: E2eServer[] };
  const servers = holder.__ansonE2e ?? [];
  holder.__ansonE2e = undefined;
  // Stop every server even if one fails, then report all failures.
  const results = await Promise.allSettled(servers.map((s) => s.stop()));
  const failures: unknown[] = [];
  for (const r of results) if (r.status === 'rejected') failures.push(r.reason as unknown);
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} e2e server(s) did not stop cleanly.`);
  }
}
