import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { AnsonStatus } from '../chat/AnsonStatus.js';
import { ModelsTab } from '../settings/ModelsTab.js';
import { Setup } from '../../pages/Setup.js';
import { SHIPPED_STEPS, visibleStep } from './WizardSteps.js';
import { stubFetch } from './wizardTestKit.js';
import type { Call, Handler } from './wizardTestKit.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const provider = {
  id: P1,
  name: 'Local',
  kind: 'llm',
  apiFormat: 'chat_completions',
  baseUrl: 'http://localhost:11434/v1',
  path: '/chat/completions',
  authHeader: 'Authorization',
  authScheme: 'Bearer',
  secretSet: false,
  headersSet: false,
  extraBody: {},
  omitFields: [],
  streamFormat: 'auto',
  timeoutMs: 120_000,
  maxRetries: 2,
  reasoningPassbackField: null,
  capabilities: {},
  archivedAt: null,
};
const tierRow = (tier: string): object => ({
  tier,
  providerId: P1,
  model: 'qwen3:14b',
  reasoningEffort: 'none',
  maxOutputTokens: 4096,
  contextWindow: 32768,
  jsonSchemaMode: null,
  detectedContext: null,
  reasoningEffortSupported: null,
});
const report = {
  plain: { ok: true, ms: 120 },
  toolCall: { ok: true, passed: 3, of: 3, ms: 900 },
  jsonSchema: { ok: true, mode: 'native', ms: 300 },
  streaming: { ok: true, ms: 200, detected: 'sse' },
  reasoningEffort: { effort: 'none', status: 'supported' },
  warnings: [],
};

const progress = (done: string[], skipped: string[] = []): Response =>
  fakeResponse({ step: 'x', done, skipped });
const boards = (...keys: string[]): Response =>
  fakeResponse({ items: keys.map((key) => ({ key, archived: false })), nextCursor: null });

const echo: Handler = (call) => {
  const body = call.body as { done: string[]; skipped: string[] };
  return progress(body.done, body.skipped);
};

interface Backend {
  connected: boolean;
}

/** The server side of step 2: providers and tiers that change when tiers are saved. */
function modelHandlers(backend: Backend): Record<string, Handler> {
  return {
    'GET /api/admin/providers': () => fakeResponse({ providers: [provider] }),
    'GET /api/admin/tiers': () =>
      fakeResponse({
        tiers: backend.connected ? ['triage', 'writer', 'planner'].map(tierRow) : [],
        modelConnected: backend.connected,
      }),
    'PUT /api/admin/tiers': (call) => {
      backend.connected = true;
      const tiers = (call.body as { tiers: Array<{ tier: string }> }).tiers;
      return fakeResponse({ tiers: tiers.map((t) => tierRow(t.tier)), modelConnected: true });
    },
    [`POST /api/admin/providers/${P1}/test`]: () => fakeResponse({ report, stored: true }),
  };
}

function mount(handlers: Record<string, Handler>): Call[] {
  const calls = stubFetch({
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u1', displayName: 'Ada', role: 'admin' } }),
    'GET /api/setup/status': () => fakeResponse({ needsSetup: false }),
    'GET /api/boards': () => boards(),
    'PUT /api/setup/wizard': echo,
    ...handlers,
  });
  render(
    <MemoryRouter initialEntries={['/setup']}>
      <Announcer>
        <AuthProvider>
          <QueryClientProvider client={createQueryClient({ retry: false })}>
            <Routes>
              <Route path="/setup" element={<Setup />} />
              <Route path="/b/:key/board" element={<p>Board page</p>} />
              <Route path="/settings/models" element={<p>Models page</p>} />
            </Routes>
          </QueryClientProvider>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return calls;
}

const puts = (calls: Call[]): unknown[] =>
  calls.filter((c) => c.method === 'PUT' && c.url === '/api/setup/wizard').map((c) => c.body);

describe('wizard step 2: connect a model', () => {
  afterEach(() => window.sessionStorage.clear());

  it('shows the Models tab pieces: providers, tier mapping and Test connection', async () => {
    mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    const heading = await screen.findByRole('heading', { level: 1, name: 'Connect a model' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText('Step 2 of 5: Connect a model')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Local' })).toBeInTheDocument();
    expect(screen.getByLabelText('Triage model')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test connection for Local' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a provider' })).toBeInTheDocument();
  });

  it('skip: shows the note, saves progress, turns Anson visibly off with a Connect a model link', async () => {
    const user = userEvent.setup();
    const calls = mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    await screen.findByRole('heading', { name: 'Connect a model' });
    expect(
      screen.getByText(/If you skip, Anson features stay off and the board works manually/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(
      await screen.findByRole('heading', { name: 'Create the first board' }),
    ).toBeInTheDocument();
    expect(puts(calls)).toEqual([{ done: ['admin'], skipped: ['model', 'project'] }]);
    expect(screen.getByText(/Anson is off: no model is connected/)).toBeInTheDocument();
    expect(screen.getByText(/The board works manually/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
    const items = within(screen.getByRole('navigation', { name: 'Setup progress' })).getAllByRole(
      'listitem',
    );
    expect(items.map((li) => li.textContent)).toEqual([
      'Create the admin account (done)',
      'Connect a model (skipped)',
      'Create the first board (current)',
      'Invite people (to do)',
      'Tell Anson about the project (skipped)',
    ]);
  });

  it('skip, then skip the board: the Setup complete page keeps the Anson-off link', async () => {
    const user = userEvent.setup();
    mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(await screen.findByRole('heading', { name: 'Setup complete' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
  });

  it('resume after a skip: goes to the board step, still shows Anson off, never offers step 5', async () => {
    mount({
      'GET /api/setup/wizard': () => progress(['admin'], ['model', 'project']),
    });
    expect(
      await screen.findByRole('heading', { name: 'Create the first board' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toBeInTheDocument();
    expect(screen.getByText('Step 3 of 5: Create the first board')).toBeInTheDocument();
  });

  it('resume at step 2 when nothing was saved for it', async () => {
    mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    expect(await screen.findByRole('heading', { name: 'Connect a model' })).toBeInTheDocument();
  });

  it('Continue stays off until a model is connected', async () => {
    mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    await screen.findByRole('heading', { name: 'Local' });
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(screen.getByText('Continue is available once a model is connected.')).toBeVisible();
  });

  it('connect: saves the tiers, tests the provider, Continue saves progress and goes to the board step', async () => {
    const user = userEvent.setup();
    const calls = mount({
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin']),
    });
    await screen.findByLabelText('Triage model');
    await user.type(screen.getByLabelText('Triage model'), 'qwen3:14b');
    await user.click(screen.getByRole('button', { name: 'Use one model for all three tiers' }));
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await screen.findByText('Tiers saved.');
    expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/admin/tiers')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Test connection for Local' }));
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/3 of 3 trials passed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close test' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    // One live status line only (the Models tab's); Continue is described by the wizard's line.
    const line = screen.getByText('A model is connected. Continue to the next step.');
    expect(line).toBeVisible();
    expect(line.closest('[role="status"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue' })).toHaveAccessibleDescription(
      /A model is connected/,
    );
    expect(
      screen.getAllByRole('status').filter((n) => /connected/.test(n.textContent ?? '')),
    ).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(
      await screen.findByRole('heading', { name: 'Create the first board' }),
    ).toBeInTheDocument();
    expect(puts(calls)).toEqual([{ done: ['admin', 'model'], skipped: [] }]);
    // Connected: no Anson-off note on the next steps.
    expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument();
  });
});

describe('model settings and the sidebar status', () => {
  it('saving the tiers clears "Anson is off" at once', async () => {
    const user = userEvent.setup();
    const backend = { connected: false };
    stubFetch({
      'GET /api/auth/session': () =>
        fakeResponse({ csrfToken: 'tok', user: { id: 'u1', displayName: 'Ada', role: 'admin' } }),
      ...modelHandlers(backend),
      'GET /api/boards/OPS/anson/prompts': () =>
        fakeResponse({ prompts: [], modelConnected: backend.connected, paused: false }),
    });
    render(
      <MemoryRouter>
        <Announcer>
          <AuthProvider>
            <QueryClientProvider client={createQueryClient({ retry: false })}>
              <AnsonStatus boardKey="OPS" />
              <ModelsTab />
            </QueryClientProvider>
          </AuthProvider>
        </Announcer>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Anson is off/)).toBeInTheDocument();
    await user.type(await screen.findByLabelText('Triage model'), 'qwen3:14b');
    await user.click(screen.getByRole('button', { name: 'Use one model for all three tiers' }));
    await user.click(screen.getByRole('button', { name: 'Save tiers' }));
    await waitFor(() => expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument());
  });
});

describe('wizard step 5 visibility', () => {
  afterEach(() => window.sessionStorage.clear());

  const interview: Record<string, Handler> = {
    'GET /api/boards': () => boards('OPS'),
    'GET /api/boards/OPS/anson/wizard': () =>
      fakeResponse({
        available: true,
        paused: false,
        conversationId: null,
        questions: { asked: 0, left: 8, max: 8 },
      }),
    'POST /api/boards/OPS/anson/wizard/conversation': () =>
      fakeResponse({ conversation: { id: 'c1' } }, 201),
    'GET /api/boards/OPS/anson/wizard/conversations/c1': () =>
      fakeResponse({ conversation: { id: 'c1', kind: 'wizard' }, messages: [] }),
    'GET /api/boards/OPS/proposals?status=pending&limit=200': () => fakeResponse({ items: [] }),
  };

  it('shows step 5 after the invite step when a model is connected, and finishing saves it', async () => {
    const user = userEvent.setup();
    const calls = mount({
      ...interview,
      'GET /api/setup/wizard': () => progress(['admin', 'model', 'board']),
      'POST /api/boards/OPS/invites': () => fakeResponse({}, 500),
    });
    await user.click(await screen.findByRole('button', { name: 'Skip and finish' }));
    const heading = await screen.findByRole('heading', {
      level: 1,
      name: 'Tell Anson about the project',
    });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText('Step 5 of 5: Tell Anson about the project')).toBeInTheDocument();
    expect(puts(calls)).toEqual([{ done: ['admin', 'model', 'board'], skipped: ['invite'] }]);
    await user.click(await screen.findByRole('button', { name: 'Skip and finish' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    expect(puts(calls)[1]).toEqual({
      done: ['admin', 'model', 'board'],
      skipped: ['invite', 'project'],
    });
  });

  it('resumes at step 5 with the board found in the list', async () => {
    mount({
      ...interview,
      'GET /api/setup/wizard': () => progress(['admin', 'model', 'board', 'invite']),
    });
    expect(
      await screen.findByRole('heading', { name: 'Tell Anson about the project' }),
    ).toBeInTheDocument();
    expect(await screen.findByLabelText('Your answer')).toBeInTheDocument();
  });

  it('never shows step 5 when the model was skipped: the wizard ends on the board', async () => {
    const calls = mount({
      ...interview,
      'GET /api/setup/wizard': () => progress(['admin', 'board', 'invite'], ['model', 'project']),
    });
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/anson/wizard'))).toBe(false);
  });

  it('skipping the model after the board step still never shows step 5', async () => {
    const user = userEvent.setup();
    const calls = mount({
      ...interview,
      ...modelHandlers({ connected: false }),
      'GET /api/setup/wizard': () => progress(['admin', 'board', 'invite']),
    });
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/anson/wizard'))).toBe(false);
  });

  it('goes back to the board step when step 5 is next but no board exists', async () => {
    mount({
      'GET /api/boards': () => boards(),
      'GET /api/setup/wizard': () => progress(['admin', 'model', 'board', 'invite']),
    });
    expect(
      await screen.findByRole('heading', { name: 'Create the first board' }),
    ).toBeInTheDocument();
  });

  it('visibleStep treats step 5 as settled when the model or the board was skipped', () => {
    expect(SHIPPED_STEPS).toEqual(['admin', 'model', 'board', 'invite', 'project']);
    expect(visibleStep(['admin', 'board', 'invite'], ['model'])).toBe('complete');
    expect(visibleStep(['admin', 'model'], ['board', 'invite'])).toBe('complete');
    expect(visibleStep(['admin', 'model', 'board', 'invite'], [])).toBe('project');
  });
});
