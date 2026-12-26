import type { Browser, BrowserContext, Page } from '@playwright/test';
import { E2E_DEMO_OWNER, startE2eServer } from '../../scripts/e2e-server.js';
import type { E2eServer } from '../../scripts/e2e-server.js';
import { openAs } from '../support/auth.js';
import { apiFor } from '../support/fake-llm-setup.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaConfig } from './config.js';

// Shared setup of the Ollama e2e project (design 2.5): the app with the seeded DEMO board, a
// provider that points at the real Ollama, the three tiers mapped to the model, and the signed-in
// Owner. Global setup starts the app (`startOllamaApp`); a spec's `beforeAll` calls `openOwner`.

/** Name of the provider that `connectOllama` makes. */
export const OLLAMA_PROVIDER = 'Ollama (e2e)';

/**
 * Starts the throwaway app (builds once, unless ANSON_E2E_BUILD=0) with the seeded DEMO board and
 * puts its address and the Owner's password in the environment for the workers. No model server
 * is started: the provider is made by `connectOllama` through the admin API.
 */
export async function startOllamaApp(): Promise<E2eServer> {
  const server = await startE2eServer({
    seedDemo: true,
    label: 'ollama',
    port: undefined,
    fakeLlmPort: undefined,
    setupCodeFile: undefined,
  });
  process.env.ANSON_E2E_OLLAMA_APP_URL = server.baseUrl;
  process.env.ANSON_E2E_OLLAMA_USER = E2E_DEMO_OWNER;
  process.env.ANSON_E2E_OLLAMA_PASSWORD = server.demoPassword;
  return server;
}

interface ProviderRow {
  id: string;
  name: string;
}

/**
 * Creates the provider (`chat_completions`, stream format auto, no secret) and maps all three tiers
 * to the model with `context_window = ANSON_E2E_CONTEXT`, `max_output_tokens` 2048 and reasoning
 * effort `none`, through the admin API. Safe to call again: nothing is written once a model is connected.
 */
export async function connectOllama(api: Api): Promise<void> {
  const config = ollamaConfig();
  const tiers = await api.get<{ modelConnected: boolean }>('/api/admin/tiers');
  if (tiers.modelConnected) return;
  const listed = await api.get<{ providers: ProviderRow[] }>('/api/admin/providers');
  let id = listed.providers.find((p) => p.name === OLLAMA_PROVIDER)?.id;
  if (id === undefined) {
    const made = await api.send<{ provider: ProviderRow }>('POST', '/api/admin/providers', {
      name: OLLAMA_PROVIDER,
      apiFormat: 'chat_completions',
      baseUrl: config.url,
      path: '/chat/completions',
      streamFormat: 'auto',
      // A 16k prompt on a CPU host can take minutes; the spec timeout (180 s) is the real limit.
      timeoutMs: 170_000,
      maxRetries: 0,
    });
    id = made.provider.id;
  }
  await api.send('PUT', '/api/admin/tiers', {
    tiers: (['triage', 'writer', 'planner'] as const).map((tier) => ({
      tier,
      providerId: id,
      model: config.model,
      reasoningEffort: 'none',
      maxOutputTokens: 2048,
      contextWindow: config.contextWindow,
    })),
  });
}

export interface OllamaSession {
  context: BrowserContext;
  page: Page;
  api: Api;
}

/** Signs in as the seeded Owner (demo-alex), connects the model, and returns the page and API client. */
export async function openOwner(browser: Browser): Promise<OllamaSession> {
  const { context, page } = await openAs(browser, E2E_DEMO_OWNER, 'ollama');
  const api = await apiFor(page);
  await connectOllama(api);
  return { context, page, api };
}
