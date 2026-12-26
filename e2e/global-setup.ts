import type { E2eServer } from '../scripts/e2e-server.js';
import { E2E_DEMO_OWNER, startE2eServer } from '../scripts/e2e-server.js';
import { freePort } from '../scripts/embedded-pg.js';

/**
 * Starts three throwaway apps for the `chromium` project (builds once, unless ANSON_E2E_BUILD=0):
 * - a FRESH one with no user, for `setup-wizard.spec.ts` (which must create the first admin);
 * - a SEEDED one with the DEMO board and a sign-in-able Owner, for every other spec. No model is ever
 *   connected to it, so the "Anson is off" states are real;
 * - a SEEDED "llm" one with the fake model server on a second loopback port (P3-38), for the specs that
 *   need a connected model (chat, autonomy, models settings). Models are instance-wide, so a model
 *   connected there never reaches the other two.
 * Workers inherit the env vars set here. With ANSON_BASE_URL set (the `smoke` project, Docker
 * Compose) nothing is started.
 */
export default async function globalSetup(): Promise<void> {
  if (process.env.ANSON_BASE_URL) return;
  const holder = globalThis as { __ansonE2e?: E2eServer[] };
  const started: E2eServer[] = [];
  holder.__ansonE2e = started;
  try {
    // Every option that an environment variable could set is given, so neither server reads it.
    const fresh = await startE2eServer({
      seedDemo: false,
      port: undefined,
      fakeLlmPort: undefined, // intentional: no spec here needs a fake model server (one starts only when a port is given)
    });
    started.push(fresh);
    process.env.ANSON_E2E_BASE_URL = fresh.baseUrl;
    process.env.ANSON_SETUP_CODE_FILE = fresh.setupCodeFile;
    delete process.env.ANSON_SETUP_CODE;

    const seeded = await startE2eServer({
      build: false, // the fresh start just built
      seedDemo: true,
      label: 'seeded',
      port: undefined,
      fakeLlmPort: undefined, // intentional, as above
      setupCodeFile: undefined,
    });
    started.push(seeded);
    process.env.ANSON_E2E_SEEDED_URL = seeded.baseUrl;
    process.env.ANSON_E2E_DEMO_USER = E2E_DEMO_OWNER;
    process.env.ANSON_E2E_DEMO_PASSWORD = seeded.demoPassword;

    const llm = await startE2eServer({
      build: false,
      seedDemo: true,
      label: 'llm',
      port: undefined,
      fakeLlmPort: await freePort(),
      setupCodeFile: undefined,
    });
    started.push(llm);
    process.env.ANSON_E2E_LLM_URL = llm.baseUrl;
    process.env.ANSON_E2E_LLM_PASSWORD = llm.demoPassword;
    // The fake's provider base URL (ends in /v1); scripts are set through its /__fake/ control routes.
    process.env.ANSON_E2E_FAKE_LLM_URL = llm.fakeLlmUrl ?? '';
  } catch (error) {
    // Playwright runs no teardown after a failed setup: stop what started, keep the start error.
    holder.__ansonE2e = undefined;
    const results = await Promise.allSettled(started.map((s) => s.stop()));
    const stopErrors: unknown[] = [];
    for (const r of results) if (r.status === 'rejected') stopErrors.push(r.reason as unknown);
    for (const reason of stopErrors) {
      console.error(
        `Could not stop a server after the failed start: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
    }
    throw error;
  }
}
