import type { E2eServer } from '../scripts/e2e-server.js';

/** Stops the throwaway app gracefully (idempotent): Postgres and both dirs are removed. */
export default async function globalTeardown(): Promise<void> {
  const holder = globalThis as { __ansonE2e?: E2eServer };
  const server = holder.__ansonE2e;
  holder.__ansonE2e = undefined;
  await server?.stop();
}
