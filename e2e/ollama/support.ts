import { expect } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { E2E_DEMO_OWNER, startE2eServer } from '../../scripts/e2e-server.js';
import type { E2eServer } from '../../scripts/e2e-server.js';
import { openAs } from '../support/auth.js';
import { apiFor } from '../support/fake-llm-setup.js';
import type { Api } from '../support/fake-llm-setup.js';
import type { AutonomyActionType, AutonomyLevel } from '../../src/shared/index.js';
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
      // A 16k prompt on a CPU host can take minutes; the spec timeouts (900 s, set by each spec over the project's 180 s) are the real limit.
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

export interface StoredMessage {
  id: string;
  role: string;
  text?: string;
  partial?: true;
  runId: string | null;
}

/** Every stored assistant message that belongs to a run, in any of the signed-in user's threads. */
export async function assistantMessages(api: Api, board: string): Promise<StoredMessage[]> {
  const list = await api.get<{ items: { id: string }[] }>(
    `/api/boards/${board}/anson/conversations`,
  );
  const found: StoredMessage[] = [];
  for (const item of list.items) {
    const thread = await api.get<{ messages: StoredMessage[] }>(
      `/api/boards/${board}/anson/conversations/${item.id}`,
    );
    found.push(...thread.messages.filter((m) => m.role === 'assistant' && m.runId !== null));
  }
  return found;
}

/** Ids of the assistant messages that exist now, taken before a send so a retry cannot pass on leftovers. */
export async function knownAssistantIds(api: Api, board: string): Promise<Set<string>> {
  return new Set((await assistantMessages(api, board)).map((m) => m.id));
}

/**
 * Waits until the run that a send started has ended: a stored assistant message that was not in
 * `known` exists (the API is the source of truth; a CPU host can take minutes), then the chat shows
 * no Stop button (the run-end event removed it) and no draft marker. A run that calls tools stores
 * one assistant message per model turn, so the Stop button, not the first message, says it is over.
 * Returns the new messages, oldest first. Reading the run through POST .../runs/:id/cancel would
 * cancel it, so that is not used.
 */
export async function waitForFinishedRun(
  page: Page,
  api: Api,
  board: string,
  known: ReadonlySet<string>,
  timeoutMs = 240_000,
): Promise<StoredMessage[]> {
  const fresh = async (): Promise<StoredMessage[]> =>
    (await assistantMessages(api, board)).filter((m) => !known.has(m.id));
  await expect
    .poll(async () => (await fresh()).length > 0, { timeout: timeoutMs, intervals: [2_000] })
    .toBe(true);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, {
    timeout: timeoutMs,
  });
  await expect(page.getByText('(draft, may change)')).toHaveCount(0);
  return fresh();
}

/** The tokens the board's daily budget shows as used. */
export async function usedTokens(api: Api, board: string): Promise<number> {
  const status = await api.get<{ budget: { usedTokens: number } }>(
    `/api/boards/${board}/anson/status`,
  );
  return status.budget.usedTokens;
}

/**
 * Puts the board's Anson settings in a known state at the start of a spec: the mode, the levels
 * named in `levels` (setting `draft_story` also ends the drafting warm-up), and Anson resumed. The
 * shared app persists across specs in the one worker, so a spec must never rely on what an earlier
 * spec left (mode, levels, which provider the tiers use; the provider name is not fixed either).
 */
export async function resetAnsonState(
  api: Api,
  board: string,
  setup: {
    mode: 'autopilot' | 'supervised';
    levels?: Partial<Record<AutonomyActionType, AutonomyLevel>>;
  },
): Promise<void> {
  await api.command('autonomy.setMode', { mode: setup.mode }, board);
  for (const [actionType, level] of Object.entries(setup.levels ?? {})) {
    await api.command('autonomy.setLevel', { actionType, level }, board);
  }
  const status = await api.get<{ paused: boolean }>(`/api/boards/${board}/anson/status`);
  if (status.paused) await api.command('anson.resume', {}, board);
}
