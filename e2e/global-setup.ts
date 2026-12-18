import type { E2eServer } from '../scripts/e2e-server.js';
import { startE2eServer } from '../scripts/e2e-server.js';

/**
 * Starts the throwaway app for the `chromium` project (builds first unless ANSON_E2E_BUILD=0).
 * Workers inherit the env vars set here. With ANSON_BASE_URL set (the `smoke` project, Docker
 * Compose) nothing is started.
 */
export default async function globalSetup(): Promise<void> {
  if (process.env.ANSON_BASE_URL) return;
  const server = await startE2eServer();
  process.env.ANSON_E2E_BASE_URL = server.baseUrl;
  process.env.ANSON_SETUP_CODE_FILE = server.setupCodeFile;
  delete process.env.ANSON_SETUP_CODE;
  // Playwright's own teardown runs `globalTeardown`; this module-level handle is reused there.
  (globalThis as { __ansonE2e?: E2eServer }).__ansonE2e = server;
}
