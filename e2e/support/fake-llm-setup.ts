import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { BOARD } from './auth.js';

// Helpers for specs that need a connected model (P3-38). The model is the fake server that global
// setup started on a second loopback port; the app under test reaches it like any provider. Provider
// and tiers are made through the admin API with the session cookie and CSRF token, as the UI does.

/** The fake model server's provider base URL (ends in `/v1`). */
export function fakeLlmBaseUrl(): string {
  const url = process.env.ANSON_E2E_FAKE_LLM_URL;
  if (!url) throw new Error('ANSON_E2E_FAKE_LLM_URL is not set: run through `npm run e2e`.');
  return url;
}

function controlUrl(path: string, providerBaseUrl: string = fakeLlmBaseUrl()): string {
  return `${providerBaseUrl.replace(/\/v1$/, '')}/__fake/${path}`;
}

/** What a spec can say about a request: substrings only (JSON travels to the fake's process). */
export interface FakeMatch {
  lastUser?: string;
  toolResult?: string;
  hasToolResults?: boolean;
  prompt?: string;
  tool?: string;
  model?: string;
  stream?: boolean;
}

export interface FakeReply {
  text?: string;
  json?: unknown;
  toolCalls?: { name: string; arguments: unknown }[];
  chunkSize?: number;
  chunkDelayMs?: number;
  delayMs?: number;
  error?: { status: number; message?: string };
}

export interface FakeScript {
  name?: string;
  match?: FakeMatch;
  /** One reply, or replies used in turn for successive matches (the last repeats). */
  reply: FakeReply | FakeReply[];
  times?: number;
}

/** The catch-all that every script list ends with, so an unscripted call still gets an answer. */
export const FALLBACK: FakeScript = { name: 'e2e-default', reply: { text: 'Fake model reply.' } };

/**
 * Replaces the fake's scripts (the first matching one answers) and clears its request log.
 * `providerBaseUrl` names another fake than the shared one (the setup wizard's own, P3-39).
 */
export async function scriptFake(
  scripts: FakeScript[],
  withFallback = true,
  providerBaseUrl?: string,
): Promise<void> {
  const res = await fetch(controlUrl('scripts', providerBaseUrl), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scripts: withFallback ? [...scripts, FALLBACK] : scripts }),
  });
  if (!res.ok) throw new Error(`The fake model server refused its scripts (${res.status}).`);
}

export interface FakeRequestSummary {
  index: number;
  path: string;
  model: string | undefined;
  lastUser: string;
  toolNames: string[];
  toolResults: number;
  matched: boolean;
  scriptName: string | undefined;
}

export async function fakeRequests(providerBaseUrl?: string): Promise<FakeRequestSummary[]> {
  const res = await fetch(controlUrl('requests', providerBaseUrl));
  if (!res.ok) throw new Error(`The fake model server could not list requests (${res.status}).`);
  return ((await res.json()) as { requests: FakeRequestSummary[] }).requests;
}

/** A small typed client for the app's JSON API as the signed-in page's user (cookie plus CSRF token). */
export interface Api {
  get<T = unknown>(path: string): Promise<T>;
  send<T = unknown>(method: 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T>;
  /** Runs a board command over HTTP; fails the test unless it applied or proposed. */
  command<T = unknown>(name: string, input: unknown, board?: string): Promise<T>;
}

export async function apiFor(page: Page): Promise<Api> {
  const request = page.context().request;
  const origin = new URL(page.url()).origin;
  const session = await request.get('/api/auth/session');
  expect(session.ok(), 'GET /api/auth/session').toBe(true);
  const csrf = ((await session.json()) as { csrfToken: string }).csrfToken;
  const headers = { 'X-CSRF-Token': csrf, Origin: origin };
  const api: Api = {
    async get<T>(path: string): Promise<T> {
      const res = await request.get(path);
      expect(res.ok(), `GET ${path} answered ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    },
    async send<T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T> {
      const res = await request.fetch(path, {
        method,
        headers,
        ...(body === undefined ? {} : { data: body }),
      });
      expect(res.ok(), `${method} ${path} answered ${res.status()}: ${await res.text()}`).toBe(
        true,
      );
      return (await res.json()) as T;
    },
    command<T>(name: string, input: unknown, board: string = BOARD): Promise<T> {
      return api.send<T>('POST', `/api/boards/${board}/commands/${name}`, { input });
    },
  };
  return api;
}

interface ProviderRow {
  id: string;
  name: string;
}

/** Name of the provider that the helper below makes. */
export const FAKE_PROVIDER = 'Fake model (e2e)';
export const FAKE_MODEL = 'e2e-model';

/**
 * Connects the fake model server: creates the provider (once) and maps the three tiers to it, through
 * the admin API. Safe to call again; nothing is written when a model is already connected.
 */
export async function connectFakeModel(api: Api): Promise<void> {
  const tiers = await api.get<{ modelConnected: boolean }>('/api/admin/tiers');
  if (tiers.modelConnected) return;
  const listed = await api.get<{ providers: ProviderRow[] }>('/api/admin/providers');
  let id = listed.providers.find((p) => p.name === FAKE_PROVIDER)?.id;
  if (id === undefined) {
    const made = await api.send<{ provider: ProviderRow }>('POST', '/api/admin/providers', {
      name: FAKE_PROVIDER,
      apiFormat: 'chat_completions',
      baseUrl: fakeLlmBaseUrl(),
      path: '/chat/completions',
      timeoutMs: 20_000,
      maxRetries: 0,
    });
    id = made.provider.id;
  }
  await api.send('PUT', '/api/admin/tiers', {
    tiers: (['triage', 'writer', 'planner'] as const).map((tier) => ({
      tier,
      providerId: id,
      model: FAKE_MODEL,
      reasoningEffort: 'none',
      maxOutputTokens: 2048,
      contextWindow: 32768,
    })),
  });
}

export interface MadeItem {
  itemId: string;
  key: string;
  version: number;
}

/** A fresh task on the board, with a unique title, so a spec never depends on another one's data. */
export async function makeItem(api: Api, title: string): Promise<MadeItem> {
  const stamp = Math.random().toString(36).slice(2, 7);
  const out = await api.command<{ value: MadeItem }>('item.create', {
    type: 'task',
    title: `${title} ${stamp}`,
  });
  return out.value;
}

/** Sets the board's mode (Owner only). */
export async function setMode(api: Api, mode: 'autopilot' | 'supervised'): Promise<void> {
  await api.command('autonomy.setMode', { mode });
}

/**
 * Call before every chat message a spec sends. The per-user limit (20 a minute) stays on in the app, so
 * under `--repeat-each` the specs would spend it. The fake server keeps one shared budget (a worker
 * restarts for every repeat pass, so memory in the worker is not shared); this waits only when it is full.
 */
export async function beforeChatMessage(): Promise<void> {
  for (;;) {
    const res = await fetch(controlUrl('send-slot'), { method: 'POST' });
    if (!res.ok) throw new Error(`The fake model server refused a send slot (${res.status}).`);
    const { waitMs } = (await res.json()) as { waitMs: number };
    if (waitMs <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/** Resumes Anson on the board when an earlier test left it paused; any other failure fails the test. */
export async function ensureRunning(api: Api): Promise<void> {
  const status = await api.get<{ paused: boolean }>(`/api/boards/${BOARD}/anson/status`);
  if (status.paused) await api.command('anson.resume', {});
}
