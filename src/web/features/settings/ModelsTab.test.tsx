import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { createElement } from 'react';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { Announcer } from '../../components/Announcer.js';
import { PROBE_COST_WARNING } from '../../../shared/providers.js';
import { errorBody, renderSettings } from '../../../../test/support/web-pages.js';
import { ModelsTab } from './ModelsTab.js';
import type {
  ConnectionReportView,
  ProviderRowView,
  TierRowView,
  TiersTestResponse,
} from './modelTypes.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const SECRET = 'sk-super-secret-value-123';

function provider(extra: Partial<ProviderRowView> = {}): ProviderRowView {
  return {
    id: P1,
    name: 'Local',
    kind: 'llm',
    apiFormat: 'chat_completions',
    baseUrl: 'http://localhost:11434/v1',
    path: '/chat/completions',
    authHeader: 'Authorization',
    authScheme: 'Bearer',
    secretSet: true,
    headersSet: false,
    extraBody: {},
    omitFields: [],
    streamFormat: 'auto',
    timeoutMs: 120_000,
    maxRetries: 2,
    reasoningPassbackField: null,
    capabilities: {},
    archivedAt: null,
    ...extra,
  };
}

function tier(name: TierRowView['tier'], extra: Partial<TierRowView> = {}): TierRowView {
  return {
    tier: name,
    providerId: P1,
    model: 'qwen3:14b',
    reasoningEffort: name === 'triage' ? 'none' : name === 'writer' ? 'low' : 'medium',
    maxOutputTokens: 4096,
    contextWindow: 32768,
    jsonSchemaMode: null,
    detectedContext: null,
    reasoningEffortSupported: null,
    ...extra,
  };
}

const allTiers = (): TierRowView[] => [tier('triage'), tier('writer'), tier('planner')];

function report(extra: Partial<ConnectionReportView> = {}): ConnectionReportView {
  return {
    plain: { ok: true, ms: 120 },
    toolCall: { ok: true, passed: 3, of: 3, ms: 900 },
    jsonSchema: { ok: true, mode: 'native', ms: 300 },
    streaming: { ok: true, ms: 200, detected: 'sse' },
    reasoningEffort: { effort: 'none', status: 'supported' },
    warnings: [],
    ...extra,
  };
}

interface Call {
  method: string;
  url: string;
  signal: AbortSignal | undefined;
  body: Record<string, unknown> | undefined;
}

interface Fake {
  providers: ProviderRowView[];
  tiers: TierRowView[];
  calls: Call[];
  /** Answers a request instead of the built-in behaviour (return undefined to fall through). */
  override?: ((call: Call) => Response | Promise<Response> | undefined) | undefined;
}

const callsTo = (fake: Fake, method: string, url: string): Call[] =>
  fake.calls.filter((c) => c.method === method && c.url === url);

function makeFake(extra: Partial<Fake> = {}): Fake {
  return { providers: [provider()], tiers: allTiers(), calls: [], ...extra };
}

function install(fake: Fake): void {
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const call: Call = { method, url, body, signal: init?.signal ?? undefined };
    fake.calls.push(call);
    const forced = fake.override?.(call);
    if (forced !== undefined) return Promise.resolve(forced);
    const tiersView = { tiers: fake.tiers, modelConnected: fake.tiers.length === 3 };
    if (method === 'GET' && url === '/api/admin/providers') {
      return Promise.resolve(fakeResponse({ providers: fake.providers }));
    }
    if (method === 'GET' && url === '/api/admin/tiers') {
      return Promise.resolve(fakeResponse(tiersView));
    }
    if (method === 'POST' && url === '/api/admin/providers') {
      const made = provider({
        id: P2,
        name: String(body?.name),
        baseUrl: String(body?.baseUrl),
        secretSet: body?.secret !== undefined,
      });
      fake.providers.push(made);
      return Promise.resolve(fakeResponse({ provider: made }, 201));
    }
    const patched = /^\/api\/admin\/providers\/([^/]+)$/.exec(url)?.[1];
    if (method === 'PATCH' && patched !== undefined) {
      const found = fake.providers.find((p) => p.id === patched);
      if (!found) return Promise.resolve(errorBody('not_found', 404));
      if (body?.secret !== undefined) found.secretSet = body.secret !== null;
      if (typeof body?.name === 'string') found.name = body.name;
      if (typeof body?.archived === 'boolean') found.archivedAt = body.archived ? 'x' : null;
      return Promise.resolve(fakeResponse({ provider: found }));
    }
    if (method === 'PUT' && url === '/api/admin/tiers') {
      fake.tiers = (body?.tiers as Array<Record<string, unknown>>).map((t) =>
        tier(t.tier as TierRowView['tier'], t),
      );
      return Promise.resolve(fakeResponse({ tiers: fake.tiers, modelConnected: true }));
    }
    return Promise.resolve(fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404));
  }) as typeof fetch;
}

let unmountTab: () => void = () => undefined;

function renderTab(fake: Fake = makeFake()): Fake {
  install(fake);
  const view = render(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client: createQueryClient({ retry: false }) },
        createElement(Announcer, null, createElement(ModelsTab)),
      ),
    ),
  );
  unmountTab = view.unmount;
  return fake;
}

const isTest = (call: Call): boolean => call.method === 'POST' && call.url.endsWith('/test');

describe('ModelsTab: providers', () => {
  it('lists providers with the key shown as "set" and never shows a secret value', async () => {
    renderTab(
      makeFake({ providers: [provider(), provider({ id: P2, name: 'Other', secretSet: false })] }),
    );
    const local = (await screen.findByRole('heading', { name: 'Local' })).closest('li');
    const other = screen.getByRole('heading', { name: 'Other' }).closest('li');
    expect(within(local as HTMLElement).getByText(/API key: set\./)).toBeInTheDocument();
    expect(within(other as HTMLElement).getByText(/API key: not set\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('shows every provider field of REQ-PROV-01 with a label, and the extra_body help text', async () => {
    const user = userEvent.setup();
    renderTab(makeFake({ providers: [] }));
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    for (const label of [
      'Name',
      'Request format',
      'Base URL',
      'Path',
      'Auth header name',
      'Auth scheme',
      'API key',
      'Extra headers',
      'Extra body (JSON)',
      'Omitted fields',
      'Streaming format',
      'Timeout (seconds)',
      'Retries',
      'Reasoning pass-back field',
    ]) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }
    // Defaults (REQ-PROV-01#3).
    expect(screen.getByLabelText('Auth header name')).toHaveValue('Authorization');
    expect(screen.getByLabelText('Auth scheme')).toHaveValue('Bearer');
    expect(screen.getByLabelText('Timeout (seconds)')).toHaveValue('120');
    expect(screen.getByLabelText('Retries')).toHaveValue('2');
    expect(screen.getByLabelText('Streaming format')).toHaveValue('auto');
    const help = screen.getByLabelText('Extra body (JSON)').getAttribute('aria-describedby') ?? '';
    const text = document.getElementById(help.split(' ')[0] ?? '')?.textContent ?? '';
    expect(text).toMatch(/not secret/);
    expect(text).toMatch(/credential/);
    expect(text).toMatch(/API key or Extra headers/);
    expect(text).toMatch(/prompt_cache_key/);
    expect(text).toMatch(/stop_token/);
    expect(screen.getByLabelText('API key')).toHaveAttribute('type', 'password');
  });

  it('the Ollama preset fills fields only and saves nothing', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.selectOptions(screen.getByLabelText('Request format'), 'responses');
    await user.click(screen.getByRole('button', { name: 'Fill in the Ollama preset' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Ollama');
    expect(screen.getByLabelText('Request format')).toHaveValue('chat_completions');
    expect(screen.getByLabelText('Base URL')).toHaveValue('http://localhost:11434/v1');
    expect(screen.getByLabelText('Path')).toHaveValue('/chat/completions');
    expect(fake.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(screen.getByText(/Nothing is saved until you press Save/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider created.');
    const post = callsTo(fake, 'POST', '/api/admin/providers')[0]?.body;
    expect(post).toMatchObject({
      name: 'Ollama',
      apiFormat: 'chat_completions',
      baseUrl: 'http://localhost:11434/v1',
      path: '/chat/completions',
    });
    expect(post).not.toHaveProperty('secret');
  });

  it('the secret is write-only: the key input starts empty, is sent once, and is emptied', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    await user.click(await screen.findByRole('button', { name: 'Edit Local' }));
    const key = screen.getByLabelText('API key');
    expect(key).toHaveValue('');
    expect(screen.getByText(/A key is set\. It is never shown/)).toBeInTheDocument();
    // Unchanged form: nothing to save, and no request is made.
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Nothing to save: no field was changed.')).toBeInTheDocument();
    expect(callsTo(fake, 'PATCH', `/api/admin/providers/${P1}`)).toHaveLength(0);
    await user.type(key, SECRET);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider saved.');
    const sent = callsTo(fake, 'PATCH', `/api/admin/providers/${P1}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ secret: SECRET });
    expect(document.body.textContent).not.toContain(SECRET);
    // The next edit again starts empty.
    await user.click(await screen.findByRole('button', { name: 'Edit Local' }));
    expect(screen.getByLabelText('API key')).toHaveValue('');
  });

  it('removes a stored key only when the checkbox is ticked', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    await user.click(await screen.findByRole('button', { name: 'Edit Local' }));
    await user.click(screen.getByRole('checkbox', { name: 'Remove the stored API key' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider saved.');
    expect(callsTo(fake, 'PATCH', `/api/admin/providers/${P1}`)[0]?.body).toEqual({ secret: null });
  });

  it('creates a provider with the typed fields, headers and extra body', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'Cloud');
    await user.type(screen.getByLabelText('Base URL'), 'https://api.example.test/v1');
    await user.type(screen.getByLabelText('API key'), SECRET);
    await user.type(screen.getByLabelText('Extra headers'), 'X-Org: team-1');
    await user.click(screen.getByLabelText('Extra body (JSON)'));
    await user.paste('{"top_p": 0.9}');
    await user.type(screen.getByLabelText('Omitted fields'), 'store, user');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider created.');
    expect(callsTo(fake, 'POST', '/api/admin/providers')[0]?.body).toMatchObject({
      name: 'Cloud',
      apiFormat: 'chat_completions',
      baseUrl: 'https://api.example.test/v1',
      secret: SECRET,
      extraHeaders: { 'X-Org': 'team-1' },
      extraBody: { top_p: 0.9 },
      omitFields: ['store', 'user'],
      timeoutMs: 120000,
      maxRetries: 2,
      streamFormat: 'auto',
    });
  });

  it('checks the form before sending and focuses the first problem', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.click(screen.getByLabelText('Extra body (JSON)'));
    await user.paste('[1]');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter a name.', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveFocus();
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Extra body (JSON)')).toHaveAttribute('aria-invalid', 'true');
    expect(callsTo(fake, 'POST', '/api/admin/providers')).toHaveLength(0);
  });

  it('highlights the field named by the server path; extraBody and extraHeaders paths stop at the field', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    fake.override = (call) =>
      call.method === 'POST' && call.url === '/api/admin/providers'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The request is not valid.',
                fields: [
                  { path: 'baseUrl', message: 'The URL must start with http:// or https://.' },
                  {
                    path: 'extraBody',
                    message:
                      'This extra_body key looks like a credential, and extra_body is not secret.',
                  },
                  { path: 'extraHeaders', message: 'A header value must be 1 to 4096 characters.' },
                ],
              },
            },
            422,
          )
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'Bad');
    await user.type(screen.getByLabelText('Base URL'), 'ftp://x');
    await user.type(screen.getByLabelText('API key'), SECRET);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('The URL must start with http:// or https://.', { selector: 'p' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Base URL')).toHaveFocus();
    expect(screen.getByLabelText('Extra body (JSON)')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Extra headers')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Name')).not.toHaveAttribute('aria-invalid');
    // The typed secret is gone from the form and from the page.
    expect(screen.getByLabelText('API key')).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('drops a field path that carries a key, so a pasted key is never echoed', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    fake.override = (call) =>
      call.method === 'POST' && call.url === '/api/admin/providers'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The request is not valid.',
                fields: [{ path: 'secretKeyName.value', message: 'Invalid value.' }],
              },
            },
            422,
          )
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'Bad');
    await user.type(screen.getByLabelText('Base URL'), 'http://x.test');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Fix these problems and try again.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('secretKeyName');
  });

  it('shows a taken name as a problem on the Name field', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    const taken = 'A provider with this name already exists.';
    fake.override = (call) =>
      call.method === 'POST' && call.url === '/api/admin/providers'
        ? fakeResponse(
            {
              error: {
                code: 'key_taken',
                message: taken,
                fields: [{ path: 'name', message: taken }],
              },
            },
            409,
          )
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'Local');
    await user.type(screen.getByLabelText('Base URL'), 'http://x.test');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true'),
    );
  });

  it('archives and restores a provider, and shows the server reason when it is in use', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      call.method === 'PATCH' && call.body?.archived === true
        ? fakeResponse(
            {
              error: {
                code: 'invalid_state',
                message:
                  'This provider is used by a model tier. Map the tiers to another provider.',
              },
            },
            409,
          )
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Archive Local' }));
    expect(await screen.findByText(/used by a model tier/)).toHaveAttribute('role', 'alert');
    fake.override = undefined;
    await user.click(screen.getByRole('button', { name: 'Archive Local' }));
    expect(await screen.findByText('Local archived.')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Restore Local' }));
    expect(await screen.findByText('Local restored.')).toBeInTheDocument();
  });
});

describe('ModelsTab: tier mapping', () => {
  it('lists triage, writer and planner in that order with all five fields', async () => {
    renderTab();
    const groups = await screen.findAllByRole('group');
    expect(groups.map((g) => g.querySelector('legend')?.textContent)).toEqual([
      'Triage',
      'Writer',
      'Planner',
    ]);
    for (const t of ['Triage', 'Writer', 'Planner']) {
      expect(screen.getByLabelText(`${t} provider`)).toHaveValue(P1);
      expect(screen.getByLabelText(`${t} model`)).toHaveValue('qwen3:14b');
      expect(screen.getByLabelText(`${t} reasoning effort`)).toBeInTheDocument();
      expect(screen.getByLabelText(`${t} max output tokens`)).toHaveValue('4096');
      expect(screen.getByLabelText(`${t} context window (tokens)`)).toHaveValue('32768');
    }
    expect(screen.getByLabelText('Writer reasoning effort')).toHaveValue('low');
  });

  it('"Use one model for all three tiers" copies the triage provider and model, then Save sends all three', async () => {
    const user = userEvent.setup();
    const fake = renderTab(
      makeFake({
        providers: [provider(), provider({ id: P2, name: 'Cloud' })],
        tiers: [
          tier('triage'),
          tier('writer', { providerId: P2, model: 'big' }),
          tier('planner', { providerId: P2, model: 'bigger' }),
        ],
      }),
    );
    await screen.findByLabelText('Writer model');
    await user.click(screen.getByRole('button', { name: 'Use one model for all three tiers' }));
    for (const t of ['Writer', 'Planner']) {
      expect(screen.getByLabelText(`${t} provider`)).toHaveValue(P1);
      expect(screen.getByLabelText(`${t} model`)).toHaveValue('qwen3:14b');
    }
    // Only fills: no request yet, and the other fields are kept.
    expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(screen.getByLabelText('Planner reasoning effort')).toHaveValue('medium');
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await screen.findByText('Tiers saved.');
    const body = callsTo(fake, 'PUT', '/api/admin/tiers')[0]?.body as {
      tiers: Array<Record<string, unknown>>;
    };
    expect(body.tiers.map((t) => [t.tier, t.providerId, t.model])).toEqual([
      ['triage', P1, 'qwen3:14b'],
      ['writer', P1, 'qwen3:14b'],
      ['planner', P1, 'qwen3:14b'],
    ]);
    expect(body.tiers[2]).toMatchObject({
      reasoningEffort: 'medium',
      maxOutputTokens: 4096,
      contextWindow: 32768,
    });
  });

  it('a new setup starts from the defaults and maps all three tiers with the Ollama values', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ tiers: [] }));
    await screen.findByLabelText('Triage model');
    expect(screen.getByLabelText('Triage reasoning effort')).toHaveValue('none');
    expect(screen.getByLabelText('Writer reasoning effort')).toHaveValue('low');
    expect(screen.getByLabelText('Planner reasoning effort')).toHaveValue('medium');
    expect(screen.getByText(/No model is connected yet/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Triage model'), 'qwen3:14b');
    await user.click(screen.getByRole('button', { name: 'Use one model for all three tiers' }));
    await user.click(
      screen.getByRole('button', { name: 'Fill in the Ollama values for all tiers' }),
    );
    expect(screen.getByLabelText('Planner reasoning effort')).toHaveValue('none');
    expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await screen.findByText('Tiers saved.');
    const body = callsTo(fake, 'PUT', '/api/admin/tiers')[0]?.body as {
      tiers: Array<Record<string, unknown>>;
    };
    expect(body.tiers.map((t) => t.reasoningEffort)).toEqual(['none', 'none', 'none']);
    expect(body.tiers.every((t) => t.model === 'qwen3:14b' && t.providerId === P1)).toBe(true);
    expect(await screen.findByText(/A model is connected/)).toBeInTheDocument();
  });

  it('puts a validation error on the field of the tier the path names', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      call.method === 'PUT'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'x',
                fields: [
                  { path: 'tiers.1.model', message: 'Invalid value.' },
                  { path: 'tiers.2.contextWindow', message: 'Invalid value.' },
                ],
              },
            },
            422,
          )
        : undefined;
    await screen.findByLabelText('Writer model');
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Writer model')).toHaveAttribute('aria-invalid', 'true'),
    );
    expect(screen.getByLabelText('Writer model')).toHaveFocus();
    expect(screen.getByLabelText('Planner context window (tokens)')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(screen.getByLabelText('Triage model')).not.toHaveAttribute('aria-invalid');
  });

  it('checks tier values before sending', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    const model = await screen.findByLabelText('Triage model');
    await user.clear(model);
    await user.clear(screen.getByLabelText('Writer context window (tokens)'));
    await user.type(screen.getByLabelText('Writer context window (tokens)'), '12');
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    expect(
      await screen.findByText('Triage: enter the model name.', { selector: 'a' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Writer: enter a context window/, { selector: 'a' }),
    ).toBeInTheDocument();
    expect(callsTo(fake, 'PUT', '/api/admin/tiers')).toHaveLength(0);
  });

  it('shows what the probe found as "at least N", and a tier whose effort was rejected', async () => {
    renderTab(
      makeFake({
        tiers: [
          tier('triage', { detectedContext: 8192 }),
          tier('writer', { reasoningEffortSupported: false }),
          tier('planner'),
        ],
      }),
    );
    expect(await screen.findByText(/at least 8192 tokens/)).toBeInTheDocument();
    expect(screen.getByText(/rejected reasoning effort for this model/)).toBeInTheDocument();
  });
});

describe('ModelsTab: Test connection', () => {
  async function openTest(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(await screen.findByRole('button', { name: 'Test connection for Local' }));
  }

  it('shows plain, tool call "3 of 3", JSON schema mode, streaming, timings and the effort result', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      isTest(call) ? fakeResponse({ report: report(), stored: true }) : undefined;
    await openTest(user);
    expect(screen.getByLabelText('Model to test')).toHaveValue('qwen3:14b');
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/3 of 3 trials passed/)).toBeInTheDocument();
    expect(screen.getByText(/Plain call:/).closest('li')).toHaveTextContent('Passed (120 ms)');
    expect(screen.getByText(/JSON schema:/).closest('li')).toHaveTextContent('Mode: native');
    expect(screen.getByText(/Streaming:/).closest('li')).toHaveTextContent('server-sent events');
    expect(screen.getByText(/Reasoning effort:/).closest('li')).toHaveTextContent('accepted');
    expect(screen.getByText('The result was saved.')).toBeInTheDocument();
    expect(callsTo(fake, 'POST', `/api/admin/providers/${P1}/test`)[0]?.body).toEqual({
      model: 'qwen3:14b',
    });
  });

  it('shows the reliability warning for 1 or 2 of 3, prompt-only schema, and a failed check', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    const reply = (r: ConnectionReportView): void => {
      fake.override = (call) =>
        isTest(call) ? fakeResponse({ report: r, stored: true }) : undefined;
    };
    reply(
      report({
        toolCall: { ok: true, passed: 2, of: 3, ms: 5, warn: 'unreliable' },
        jsonSchema: { ok: true, mode: 'prompt_only', ms: 1 },
      }),
    );
    await openTest(user);
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/2 of 3 trials passed/)).toBeInTheDocument();
    expect(
      screen.getByText(/does not make tool calls reliably; Anson may fail on multi-step tasks/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Mode: prompt only/)).toBeInTheDocument();
    reply(
      report({
        toolCall: { ok: false, passed: 0, of: 3, ms: 5, error: 'The model made no tool call.' },
        jsonSchema: { ok: false, mode: 'failed', ms: 1, error: 'Not valid JSON.' },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/0 of 3 trials passed/)).toBeInTheDocument();
    expect(screen.getByText(/Tool call:/).closest('li')).toHaveTextContent('Failed');
    expect(screen.getByText(/The model made no tool call\./)).toBeInTheDocument();
    expect(screen.getByText(/JSON schema:/).closest('li')).toHaveTextContent('Mode: failed');
  });

  it('shows errors as plain text without any secret, and a failed request as a short message', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      isTest(call)
        ? fakeResponse({
            report: report({
              plain: {
                ok: false,
                ms: 3,
                error: 'The provider answered 401 (authentication failed).',
              },
              toolCall: { ok: false, passed: 0, of: 3, ms: 0, inconclusive: true },
              streaming: { ok: false, ms: 0, skipped: true },
            }),
            stored: false,
          })
        : undefined;
    await openTest(user);
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/authentication failed/)).toBeInTheDocument();
    expect(screen.getByText(/Tool call:/).closest('li')).toHaveTextContent('Inconclusive');
    expect(screen.getByText(/Streaming:/).closest('li')).toHaveTextContent('Skipped');
    expect(screen.queryByLabelText('API key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
    fake.override = () =>
      fakeResponse({ error: { code: 'internal', message: `raw ${SECRET}` } }, 500);
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('The test could not run. Try again.')).toHaveAttribute(
      'role',
      'alert',
    );
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it.each([
    ['provider_changed', 'provider settings'],
    ['tier_changed', 'tier settings'],
  ] as const)('shows notStoredReason %s', async (reason, words) => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      isTest(call)
        ? fakeResponse({ report: report(), stored: false, notStoredReason: reason })
        : undefined;
    await openTest(user);
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    const alert = await screen.findByText(/settings changed while the test ran/);
    expect(alert).toHaveTextContent('Run it again.');
    expect(alert).toHaveTextContent(words);
    expect(screen.queryByText('The result was saved.')).not.toBeInTheDocument();
  });

  it('shows the 409 "Restore the provider first" message for an archived provider', async () => {
    const user = userEvent.setup();
    const fake = renderTab(
      makeFake({ providers: [provider({ archivedAt: '2026-12-01T00:00:00Z' })], tiers: [] }),
    );
    fake.override = (call) =>
      isTest(call)
        ? fakeResponse(
            {
              error: {
                code: 'invalid_state',
                message: 'This provider is archived. Restore the provider first, then test it.',
              },
            },
            409,
          )
        : undefined;
    await openTest(user);
    await user.type(screen.getByLabelText('Model to test'), 'm');
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Restore the provider first/)).toHaveAttribute('role', 'alert');
  });

  it('shows the probe cost warning before the probe can start, sends probe=1, and shows "at least N" with the warning', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    const probe = {
      requested: 31_000,
      reported: 16_386,
      ok: false,
      detected: 15_000,
      step: 50,
      cause: 'cut' as const,
      warn: 'The server cut the prompt; its context is at least 15000 tokens. Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or set context_window to about 15000.',
      calls: 3,
      ms: 4000,
    };
    fake.override = (call) =>
      call.method === 'POST' && call.url.startsWith(`/api/admin/providers/${P1}/test`)
        ? fakeResponse({ report: report({ contextProbe: probe }), stored: true })
        : undefined;
    await openTest(user);
    const box = screen.getByRole('checkbox', { name: 'Also probe the context size' });
    // The cost warning is on screen, and tied to the option, before anything runs.
    expect(screen.getAllByText(PROBE_COST_WARNING).length).toBeGreaterThan(0);
    expect(box).toHaveAccessibleDescription(PROBE_COST_WARNING);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    await user.click(box);
    await user.clear(screen.getByLabelText('Context window to probe (tokens)'));
    await user.type(screen.getByLabelText('Context window to probe (tokens)'), '32768');
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/The context is at least 15000 tokens/)).toBeInTheDocument();
    expect(screen.getByText(/Raise OLLAMA_CONTEXT_LENGTH \(32768 or more\)/)).toBeInTheDocument();
    const sent = callsTo(fake, 'POST', `/api/admin/providers/${P1}/test?probe=1`);
    expect(sent[0]?.body).toEqual({ model: 'qwen3:14b', contextWindow: 32768 });
  });

  it('shows when the capabilities were last tested, and that an untested provider has none', async () => {
    renderTab(
      makeFake({
        providers: [
          provider({
            capabilities: {
              toolCallsReliable: true,
              jsonSchemaMode: 'native',
              streaming: 'sse',
              testedAt: '2026-12-20T09:30:00.000Z',
            },
          }),
          provider({ id: P2, name: 'Fresh', capabilities: {} }),
          provider({
            id: '33333333-3333-4333-8333-333333333333',
            name: 'Old',
            capabilities: { jsonSchemaMode: 'prompt_only' },
          }),
        ],
      }),
    );
    const item = async (name: string): Promise<HTMLElement> =>
      (await screen.findByRole('heading', { name })).closest('li') as HTMLElement;
    expect(await item('Local')).toHaveTextContent(
      /From the latest test: tool calls reliable \(3 of 3\), JSON schema native, streaming sse\./,
    );
    expect(await item('Local')).toHaveTextContent(/Last test that saved results: .*2026/);
    expect(await item('Fresh')).toHaveTextContent('Not tested yet.');
    expect(await item('Old')).toHaveTextContent('Time of the last test not recorded.');
  });

  it('ignores the late answer of a cancelled test and shows the newer one', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    const late: Array<(r: Response) => void> = [];
    fake.override = (call) =>
      isTest(call) ? new Promise<Response>((resolve) => late.push(resolve)) : undefined;
    await openTest(user);
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel test' }));
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(late).toHaveLength(2);
    late[1]?.(fakeResponse({ report: report({ plain: { ok: true, ms: 222 } }), stored: true }));
    expect(await screen.findByText(/Passed \(222 ms\)/)).toBeInTheDocument();
    // The first request answers afterwards and must not replace the newer report.
    await act(async () => {
      late[0]?.(fakeResponse({ report: report({ plain: { ok: true, ms: 111 } }), stored: true }));
      await Promise.resolve();
    });
    expect(screen.getByText(/Passed \(222 ms\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Passed \(111 ms\)/)).not.toBeInTheDocument();
  });

  it('per tier: Test connection shows each tier report; Probe again runs probe=only and shows "at least N"', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    const tested: TiersTestResponse = {
      tiers: allTiers(),
      modelConnected: true,
      results: [
        { tier: 'triage', report: report(), stored: true, sharedWith: ['writer', 'planner'] },
        {
          tier: 'writer',
          report: report({ plain: { ok: true, ms: 77 } }),
          stored: false,
          notStoredReason: 'tier_changed',
        },
        { tier: 'planner', report: report(), stored: true },
      ],
    };
    fake.override = (call) =>
      call.url === '/api/admin/tiers/test' ? fakeResponse(tested) : undefined;
    await screen.findByLabelText('Triage model');
    await user.click(screen.getByRole('button', { name: 'Test connection for writer' }));
    const groups = await screen.findAllByRole('group');
    await within(groups[0] as HTMLElement).findByText(/3 of 3 trials passed/);
    expect(within(groups[0] as HTMLElement).getByText(/tested once/)).toBeInTheDocument();
    expect(within(groups[1] as HTMLElement).getByText(/Passed \(77 ms\)/)).toBeInTheDocument();
    expect(
      within(groups[1] as HTMLElement).getByText(/tier settings changed while the test ran/),
    ).toBeInTheDocument();

    const probeResult: TiersTestResponse = {
      tiers: (['triage', 'writer', 'planner'] as const).map((t) =>
        tier(t, { detectedContext: 15_000 }),
      ),
      modelConnected: true,
      results: (['triage', 'writer', 'planner'] as const).map((t) => ({
        tier: t,
        stored: true,
        probe: {
          requested: 31_000,
          reported: 16_386,
          ok: false,
          detected: 15_000,
          step: 50,
          cause: 'cut' as const,
          warn: 'The server cut the prompt; its context is at least 15000 tokens. Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or set context_window to about 15000.',
          calls: 2,
          ms: 10,
        },
      })),
    };
    fake.override = (call) =>
      call.url === '/api/admin/tiers/test?probe=only' ? fakeResponse(probeResult) : undefined;
    expect(screen.getByText(PROBE_COST_WARNING)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Probe again for triage' }));
    expect((await screen.findAllByText(/The context is at least 15000 tokens/)).length).toBe(3);
    expect(screen.getAllByText(/Raise OLLAMA_CONTEXT_LENGTH/)).toHaveLength(3);
    expect(await screen.findAllByText(/Context found by the probe: at least 15000/)).toHaveLength(
      3,
    );
    expect(callsTo(fake, 'POST', '/api/admin/tiers/test?probe=only')).toHaveLength(1);
  });

  it('keeps the tier test button focusable while a test runs (aria-disabled, not disabled)', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) =>
      call.url === '/api/admin/tiers/test' ? new Promise<Response>(() => undefined) : undefined;
    await screen.findByLabelText('Triage model');
    const button = screen.getByRole('button', { name: 'Test connection for triage' });
    button.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    expect(button).not.toBeDisabled();
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(callsTo(fake, 'POST', '/api/admin/tiers/test')).toHaveLength(1);
  });

  it('does not test tiers that are not saved yet', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ tiers: [] }));
    await screen.findByLabelText('Triage model');
    const button = screen.getByRole('button', { name: 'Test connection for triage' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(callsTo(fake, 'POST', '/api/admin/tiers/test')).toHaveLength(0);
  });
});

describe('ModelsTab: review round 1', () => {
  const never = (): Promise<Response> => new Promise<Response>(() => undefined);

  it('moves focus into the form when it opens, and back to the button on Cancel', async () => {
    const user = userEvent.setup();
    renderTab(makeFake({ providers: [] }));
    const add = await screen.findByRole('button', { name: 'Add a provider' });
    add.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'Add a provider' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Add a provider' })).toHaveFocus();
  });

  it('moves focus back to the Edit button after Save', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: 'Edit Local' }));
    expect(screen.getByRole('heading', { name: 'Edit Local' })).toHaveFocus();
    await user.type(screen.getByLabelText('Name'), ' 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider saved.');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Edit Local/ })).toHaveFocus());
  });

  it('keeps Cancel inactive while a save runs, sends one request for a double Save, and refreshes after', async () => {
    const user = userEvent.setup();
    const fake = renderTab(makeFake({ providers: [] }));
    let release: (r: Response) => void = () => undefined;
    fake.override = (call) =>
      call.method === 'POST' && call.url === '/api/admin/providers'
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'New');
    await user.type(screen.getByLabelText('Base URL'), 'http://x.test');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('button', { name: 'Saving' }));
    expect(callsTo(fake, 'POST', '/api/admin/providers')).toHaveLength(1);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await user.click(cancel);
    expect(screen.getByRole('heading', { name: 'Add a provider' })).toBeInTheDocument();
    fake.providers.push(provider({ id: P2, name: 'New' }));
    fake.override = undefined;
    release(fakeResponse({ provider: provider({ id: P2, name: 'New' }) }, 201));
    expect(await screen.findByRole('heading', { name: 'New' })).toBeInTheDocument();
  });

  it('does not let a second click start a second Archive or provider test', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) => (call.method === 'PATCH' ? never() : undefined);
    await user.click(await screen.findByRole('button', { name: 'Archive Local' }));
    await user.click(screen.getByRole('button', { name: 'Archive Local' }));
    expect(fake.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    fake.override = (call) => (isTest(call) ? never() : undefined);
    await user.click(screen.getByRole('button', { name: 'Test connection for Local' }));
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(fake.calls.filter(isTest)).toHaveLength(1);
  });

  it('sends one request for a double Save of the tiers', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) => (call.method === 'PUT' ? never() : undefined);
    await screen.findByLabelText('Triage model');
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await user.click(screen.getByRole('button', { name: 'Saving' }));
    expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('aborts a running provider test and a running tier test when the tab goes away', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    fake.override = (call) => (call.method === 'POST' ? never() : undefined);
    await user.click(await screen.findByRole('button', { name: 'Test connection for Local' }));
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    await user.click(screen.getByRole('button', { name: 'Test connection for triage' }));
    const signals = fake.calls.filter((c) => c.method === 'POST').map((c) => c.signal);
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s !== undefined && !s.aborted)).toBe(true);
    unmountTab();
    expect(signals.every((s) => s?.aborted === true)).toBe(true);
  });

  it('keeps the tier drafts and a running test when a provider is added', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    await user.clear(await screen.findByLabelText('Writer model'));
    await user.type(screen.getByLabelText('Writer model'), 'draft-model');
    fake.override = (call) => (call.url === '/api/admin/tiers/test' ? never() : undefined);
    await user.click(screen.getByRole('button', { name: 'Test connection for triage' }));
    const testSignal = fake.calls.find((c) => c.url === '/api/admin/tiers/test')?.signal;
    fake.override = undefined;
    await user.click(screen.getByRole('button', { name: 'Add a provider' }));
    await user.type(screen.getByLabelText('Name'), 'Extra');
    await user.type(screen.getByLabelText('Base URL'), 'http://y.test');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Provider created.');
    expect(await screen.findByRole('heading', { name: 'Extra' })).toBeInTheDocument();
    expect(screen.getByLabelText('Writer model')).toHaveValue('draft-model');
    expect(testSignal?.aborted).toBe(false);
    expect(screen.getByRole('button', { name: 'Cancel test' })).toBeInTheDocument();
  });

  it('a late tier test answer after Save does not bring old results back', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    let late: (r: Response) => void = () => undefined;
    fake.override = (call) =>
      call.url === '/api/admin/tiers/test'
        ? new Promise<Response>((resolve) => {
            late = resolve;
          })
        : undefined;
    await user.click(await screen.findByRole('button', { name: 'Test connection for triage' }));
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await screen.findByText('Tiers saved.');
    expect(screen.queryByRole('button', { name: 'Cancel test' })).not.toBeInTheDocument();
    await act(async () => {
      late(
        fakeResponse({
          tiers: allTiers(),
          modelConnected: true,
          results: [
            { tier: 'triage', report: report({ plain: { ok: true, ms: 999 } }), stored: true },
          ],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByText(/Passed \(999 ms\)/)).not.toBeInTheDocument();
  });

  it('keeps the page and the drafts when a background refetch fails, and offers Retry', async () => {
    const user = userEvent.setup();
    const fake = renderTab();
    await user.clear(await screen.findByLabelText('Writer model'));
    await user.type(screen.getByLabelText('Writer model'), 'unsaved');
    fake.override = (call) => (call.method === 'GET' ? errorBody('internal', 500) : undefined);
    await user.click(screen.getByRole('button', { name: 'Archive Local' }));
    expect(await screen.findByText(/The latest refresh failed/)).toBeInTheDocument();
    expect(screen.getByLabelText('Writer model')).toHaveValue('unsaved');
    fake.override = undefined;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(screen.queryByText(/The latest refresh failed/)).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Writer model')).toHaveValue('unsaved');
  });

  it('says in the probe control that it runs on all three tiers', async () => {
    renderTab();
    const probe = await screen.findByRole('button', { name: 'Probe again for triage' });
    expect(probe).toHaveAccessibleDescription(/full-window probe/);
    expect(probe).toHaveAccessibleDescription(/all three tiers/);
    expect(probe.getAttribute('aria-describedby')?.split(' ')).toHaveLength(2);
  });

  it('does not switch to another provider panel while one is open (nothing typed is lost)', async () => {
    const user = userEvent.setup();
    renderTab(makeFake({ providers: [provider(), provider({ id: P2, name: 'Other' })] }));
    await user.click(await screen.findByRole('button', { name: 'Edit Local' }));
    await user.type(screen.getByLabelText('Name'), ' typed');
    await user.click(screen.getByRole('button', { name: 'Edit Other' }));
    expect(screen.getByRole('button', { name: 'Edit Other' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByLabelText('Name')).toHaveValue('Local typed');
  });

  it('keeps Add, Edit and Test inactive, with a hint, only while a panel is open', async () => {
    const user = userEvent.setup();
    renderTab();
    const add = await screen.findByRole('button', { name: 'Add a provider' });
    const edit = screen.getByRole('button', { name: 'Edit Local' });
    const test = screen.getByRole('button', { name: 'Test connection for Local' });
    for (const b of [add, edit, test]) {
      expect(b).not.toHaveAttribute('aria-disabled');
      expect(b).not.toHaveAccessibleDescription();
    }
    await user.click(edit);
    await user.type(screen.getByLabelText('Name'), ' typed');
    for (const name of ['Add a provider', 'Edit Local', 'Test connection for Local']) {
      const b = screen.getByRole('button', { name });
      expect(b).toHaveAttribute('aria-disabled', 'true');
      expect(b).toHaveAccessibleDescription('Close the open panel first.');
      await user.click(b);
    }
    expect(screen.getByLabelText('Name')).toHaveValue('Local typed');
    expect(screen.queryByRole('heading', { name: 'Add a provider' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    for (const name of ['Add a provider', 'Edit Local', 'Test connection for Local']) {
      const b = screen.getByRole('button', { name });
      expect(b).not.toHaveAttribute('aria-disabled');
      expect(b).not.toHaveAccessibleDescription();
    }
  });

  it('masks typed extra headers', async () => {
    const user = userEvent.setup();
    renderTab(makeFake({ providers: [] }));
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    expect(screen.getByLabelText('Extra headers')).toHaveClass('masked-text');
  });
});

describe('ModelsTab: loading, errors and access', () => {
  it('shows a loading state, then offers Retry when the lists cannot load', async () => {
    const user = userEvent.setup();
    const fake = makeFake();
    let failing = true;
    fake.override = (call) =>
      failing && call.method === 'GET' ? errorBody('internal', 500) : undefined;
    renderTab(fake);
    expect(screen.getByRole('status')).toHaveTextContent('Loading model settings');
    expect(await screen.findByText(/Could not load the model settings\./)).toHaveAttribute(
      'role',
      'alert',
    );
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Local' })).toBeInTheDocument();
  });

  it('shows a clear no-access message when the server answers 403', async () => {
    const fake = makeFake();
    fake.override = () => errorBody('forbidden', 403);
    renderTab(fake);
    expect(await screen.findByText('Only an admin can manage models.')).toBeInTheDocument();
  });

  it('offers no connection test for a transcription provider', async () => {
    renderTab(
      makeFake({ providers: [provider({ kind: 'transcription', name: 'Voice' })], tiers: [] }),
    );
    await screen.findByRole('heading', { name: 'Voice' });
    expect(
      screen.queryByRole('button', { name: 'Test connection for Voice' }),
    ).not.toBeInTheDocument();
  });
});

describe('Settings page: Models tab is for admins only', () => {
  const admin = { id: 'a1', role: 'admin' as const, displayName: 'Ada', username: 'ada' };
  const handlers = {
    'GET /api/admin/providers': () => fakeResponse({ providers: [provider()] }),
    'GET /api/admin/tiers': () => fakeResponse({ tiers: allTiers(), modelConnected: true }),
  };

  it('shows the Models link and tab to an admin', async () => {
    renderSettings(handlers, '/settings/models', admin);
    expect(await screen.findByRole('link', { name: 'Models' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Models' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Local' })).toBeInTheDocument();
  });

  it('hides the tab from a non-admin and sends the route to Account', async () => {
    renderSettings(
      { 'GET /api/auth/sessions': () => fakeResponse({ sessions: [] }) },
      '/settings/models',
      { id: 'u9', role: 'user', displayName: 'Una', username: 'una' },
    );
    expect(await screen.findByRole('heading', { name: 'Profile' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Models' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Models' })).not.toBeInTheDocument();
  });
});
