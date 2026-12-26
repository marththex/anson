import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { createQueryClient } from '../api/query.js';
import { AuthProvider } from '../app/auth.js';
import { Announcer } from '../components/Announcer.js';
import { Setup } from './Setup.js';
import { flush } from '../features/wizard/wizardTestKit.js';

type Handler = (init: RequestInit | undefined) => Response | Promise<Response>;
interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** Model and interview steps skipped: these tests are about the board and invite steps. */
const MANUAL = ['model', 'project'];

const admin = { id: 'u1', displayName: 'Ada Admin', role: 'admin' };

function wizardBody(done: string[], skipped: string[] = []): Response {
  return fakeResponse({ step: 'x', done, skipped });
}

function mount(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      url,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const all: Record<string, Handler> = {
      'GET /api/auth/session': () => fakeResponse({ csrfToken: 'tok', user: admin }),
      'GET /api/setup/status': () => fakeResponse({ needsSetup: false }),
      'GET /api/boards': () => fakeResponse({ items: [], nextCursor: null }),
      ...handlers,
    };
    const handler = all[`${method} ${url}`];
    return Promise.resolve(
      handler ? handler(init) : fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404),
    );
  }) as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={['/setup']}>
      <Announcer>
        <AuthProvider>
          <QueryClientProvider client={createQueryClient({ retry: false })}>
            <Routes>
              <Route path="/setup" element={<Setup />} />
              <Route path="/b/:key/board" element={<p>Board page</p>} />
            </Routes>
          </QueryClientProvider>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return Object.assign(calls, { unmount: view.unmount });
}

const echo: Handler = (init) => {
  const body = JSON.parse(init?.body as string) as { done: string[]; skipped: string[] };
  return wizardBody(body.done, body.skipped);
};

const created = (): Response =>
  fakeResponse({ status: 'applied', value: { key: 'OPS' }, eventIds: [] }, 201);

async function createBoard(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(await screen.findByLabelText('Board name'), 'Ops');
  await user.click(screen.getByRole('button', { name: 'Create board' }));
}

const boardList = (...keys: string[]): Response =>
  fakeResponse({ items: keys.map((key) => ({ key, archived: false })), nextCursor: null });
const failBody = (code: string, status: number): Response =>
  fakeResponse({ error: { code, message: 'x' } }, status);

describe('setup wizard steps 3 and 4 (model skipped)', () => {
  afterEach(() => window.sessionStorage.clear());

  it('lists all five steps with the model and interview steps skipped', async () => {
    mount({ 'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL) });
    const progress = await screen.findByRole('navigation', { name: 'Setup progress' });
    const items = within(progress).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'Create the admin account (done)',
      'Connect a model (skipped)',
      'Create the first board (current)',
      'Invite people (to do)',
      'Tell Anson about the project (skipped)',
    ]);
  });

  it('creates the board, saves progress, makes an invite link and ends on the board', async () => {
    const user = userEvent.setup();
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'POST /api/boards': created,
      'PUT /api/setup/wizard': echo,
      'POST /api/boards/OPS/invites': () =>
        fakeResponse(
          {
            invite: { id: 'i1', boardRole: 'viewer', expiresAt: '2030-01-01T00:00:00.000Z' },
            link: 'http://localhost/invite/SECRET',
          },
          201,
        ),
    });
    await createBoard(user);
    const heading = await screen.findByRole('heading', { name: 'Invite people' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      done: ['admin', 'board'],
      skipped: MANUAL,
    });
    expect(calls.find((c) => c.method === 'PUT')?.headers['X-CSRF-Token']).toBe('tok');
    expect(screen.getByText('Step 4 of 5: Invite people')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Board role'), 'viewer');
    await user.click(screen.getByRole('button', { name: 'Create invite link' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite link for a Viewer' });
    expect(within(dialog).getByLabelText('Link')).toHaveValue('http://localhost/invite/SECRET');
    expect(calls.find((c) => c.url === '/api/boards/OPS/invites')?.body).toEqual({
      role: 'viewer',
    });
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    // The link is shown once: only the role and expiry stay.
    expect(screen.queryByDisplayValue('http://localhost/invite/SECRET')).not.toBeInTheDocument();
    expect(screen.getByText(/Viewer invite, expires/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('SECRET');

    await user.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts[1]?.body).toEqual({ done: ['admin', 'board', 'invite'], skipped: MANUAL });
  });

  it('skips the invite step and still ends on the board', async () => {
    const user = userEvent.setup();
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'POST /api/boards': created,
      'PUT /api/setup/wizard': echo,
    });
    await createBoard(user);
    await user.click(await screen.findByRole('button', { name: 'Skip and finish' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts[1]?.body).toEqual({
      done: ['admin', 'board'],
      skipped: ['model', 'invite', 'project'],
    });
  });

  it('clears the remembered board when the wizard finishes', async () => {
    const user = userEvent.setup();
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'POST /api/boards': created,
      'PUT /api/setup/wizard': echo,
    });
    await createBoard(user);
    await screen.findByRole('button', { name: 'Skip and finish' });
    expect(window.sessionStorage.getItem('anson.wizardBoard')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Skip and finish' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    expect(window.sessionStorage.getItem('anson.wizardBoard')).toBeNull();
  });

  it('can revoke a link from the dialog', async () => {
    const user = userEvent.setup();
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () =>
        fakeResponse({ items: [{ key: 'OPS', archived: false }], nextCursor: null }),
      'POST /api/boards/OPS/invites': () =>
        fakeResponse(
          {
            invite: { id: 'i1', boardRole: 'member', expiresAt: '2030-01-01T00:00:00.000Z' },
            link: 'http://x/invite/T',
          },
          201,
        ),
      'POST /api/boards/OPS/invites/i1/revoke': () => fakeResponse({}),
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke invite' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls.some((c) => c.url === '/api/boards/OPS/invites/i1/revoke')).toBe(true);
    expect(screen.getByRole('button', { name: 'Skip and finish' })).toBeInTheDocument();
  });

  it('resumes at the invite step with the board found in the list', async () => {
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () =>
        fakeResponse({ items: [{ key: 'OPS', archived: false }], nextCursor: null }),
    });
    expect(await screen.findByRole('heading', { name: 'Invite people' })).toBeInTheDocument();
    expect(screen.getByText('Step 4 of 5: Invite people')).toBeInTheDocument();
  });

  it('goes back to the board step when step 3 is saved but no board exists', async () => {
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () => fakeResponse({ items: [], nextCursor: null }),
    });
    expect(
      await screen.findByRole('heading', { name: 'Create the first board' }),
    ).toBeInTheDocument();
  });

  it('leaves for the board when every shown step is done', async () => {
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board', 'invite'], MANUAL),
      'GET /api/boards': () =>
        fakeResponse({ items: [{ key: 'OPS', archived: false }], nextCursor: null }),
    });
    expect(await screen.findByText('Board page')).toBeInTheDocument();
  });

  it('skipping the board step skips the invite step and shows Setup complete', async () => {
    const user = userEvent.setup();
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'PUT /api/setup/wizard': echo,
    });
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(await screen.findByRole('heading', { name: 'Setup complete' })).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      done: ['admin'],
      skipped: ['model', 'board', 'invite', 'project'],
    });
  });

  it('keeps going to the invite step when saving progress fails', async () => {
    const user = userEvent.setup();
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'POST /api/boards': created,
      'PUT /api/setup/wizard': () =>
        fakeResponse({ error: { code: 'internal', message: 'x' } }, 500),
    });
    await createBoard(user);
    expect(await screen.findByRole('heading', { name: 'Invite people' })).toBeInTheDocument();
  });

  it('shows a problem when the invite link cannot be created', async () => {
    const user = userEvent.setup();
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () =>
        fakeResponse({ items: [{ key: 'OPS', archived: false }], nextCursor: null }),
      'POST /api/boards/OPS/invites': () =>
        fakeResponse({ error: { code: 'forbidden', message: 'No' } }, 403),
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    expect(
      await screen.findByText('Could not create the invite link. Try again.'),
    ).toBeInTheDocument();
  });

  it('invites to the board made in step 3, not the first by name', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem(
      'anson.wizardBoard',
      JSON.stringify({ userId: 'u1', key: 'OPS' }),
    );
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () => boardList('AAA', 'OPS'),
      'POST /api/boards/OPS/invites': () => failBody('forbidden', 403),
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/boards/OPS/invites')).toBe(true));
  });

  it('falls back to the first board when no key was saved', async () => {
    const user = userEvent.setup();
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () => boardList('AAA', 'OPS'),
      'POST /api/boards/AAA/invites': () => failBody('forbidden', 403),
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/boards/AAA/invites')).toBe(true));
  });

  it('shows step 4 and saves the board step when a board exists but step 3 is not saved', async () => {
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'GET /api/boards': () => boardList('OPS'),
      'PUT /api/setup/wizard': echo,
    });
    expect(await screen.findByRole('heading', { name: 'Invite people' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Board name')).not.toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      done: ['admin', 'board'],
      skipped: MANUAL,
    });
  });

  it('shows Try again, not "no board", when the board list cannot be read', async () => {
    const user = userEvent.setup();
    let reads = 0;
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board', 'invite'], MANUAL),
      'GET /api/boards': () => (++reads === 1 ? failBody('internal', 500) : boardList('OPS')),
    });
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
  });

  it('ignores a board list that arrives after unmount', async () => {
    let release: (res: Response) => void = () => undefined;
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'GET /api/boards': () => slow,
    });
    await waitFor(() => expect(calls.some((c) => c.url === '/api/boards')).toBe(true));
    calls.unmount();
    release(boardList('OPS'));
    await slow;
    await flush();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('says so when invite links are rate limited', async () => {
    const user = userEvent.setup();
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () => boardList('OPS'),
      'POST /api/boards/OPS/invites': () => failBody('rate_limited', 429),
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    expect(await screen.findByText('Too many invite links. Try again later.')).toBeInTheDocument();
  });

  it('shows a revoke failure and sends one revoke for a double click', async () => {
    const user = userEvent.setup();
    let revokes = 0;
    let release: (res: Response) => void = () => undefined;
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin', 'board'], MANUAL),
      'GET /api/boards': () => boardList('OPS'),
      'POST /api/boards/OPS/invites': () =>
        fakeResponse(
          {
            invite: { id: 'i1', boardRole: 'member', expiresAt: '2030-01-01T00:00:00.000Z' },
            link: 'http://x/invite/T',
          },
          201,
        ),
      'POST /api/boards/OPS/invites/i1/revoke': () => {
        revokes += 1;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    await user.dblClick(await screen.findByRole('button', { name: 'Revoke invite' }));
    expect(revokes).toBe(1);
    release(failBody('internal', 500));
    expect(await screen.findByText('Could not revoke the invite. Try again.')).toBeInTheDocument();
  });

  it('disables Skip while the board is being created', async () => {
    const user = userEvent.setup();
    mount({
      'GET /api/setup/wizard': () => wizardBody(['admin'], MANUAL),
      'GET /api/boards': () => boardList(),
      'POST /api/boards': () => new Promise<Response>(() => undefined),
    });
    await createBoard(user);
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeDisabled();
  });
});
