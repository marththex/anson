import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardSwitcher } from '../../app/BoardSwitcher.js';
import { Announcer } from '../../components/Announcer.js';
import { CreateFirstBoard, NewBoardPage } from './BoardCreatePages.js';

function mount(path: string, boards: unknown[]): void {
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    if (url === '/api/auth/session') {
      return Promise.resolve(fakeResponse({ csrfToken: 't', user: { id: 'u1', role: 'user' } }));
    }
    if (url === '/api/boards' && init?.method === 'POST') {
      return Promise.resolve(fakeResponse({ status: 'applied', value: { key: 'PT' } }, 201));
    }
    if (url === '/api/boards') return Promise.resolve(fakeResponse({ items: boards }));
    return Promise.resolve(fakeResponse({}, 404));
  }) as typeof fetch;
  render(
    <MemoryRouter initialEntries={[path]}>
      <Announcer>
        <AuthProvider>
          <QueryClientProvider client={createQueryClient({ retry: false })}>
            <BoardSwitcher />
            <Routes>
              <Route path="/" element={<CreateFirstBoard />} />
              <Route path="/boards/new" element={<NewBoardPage />} />
              <Route path="/b/:key/board" element={<p>Board page</p>} />
            </Routes>
          </QueryClientProvider>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
}

describe('board create pages', () => {
  it('Cancel goes to the start page when there is no in-app history', async () => {
    const user = userEvent.setup();
    mount('/boards/new', []);
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(
      await screen.findByRole('heading', { name: 'Create your first board' }),
    ).toBeInTheDocument();
  });

  it('creates the first board at / and opens it', async () => {
    const user = userEvent.setup();
    mount('/', []);
    expect(screen.getByRole('heading', { name: 'Create your first board' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Board name'), 'Platform Team');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
  });

  it('opens the same form from the switcher New board link', async () => {
    const user = userEvent.setup();
    mount('/', [
      {
        id: 'b1',
        key: 'ANS',
        name: 'Anson',
        archived: false,
        role: 'owner',
        membershipRole: 'owner',
      },
    ]);
    await user.click(await screen.findByRole('link', { name: 'New board' }));
    const heading = await screen.findByRole('heading', { name: 'New board' });
    await waitFor(() => expect(heading).toHaveFocus());
    await user.type(screen.getByLabelText('Board name'), 'Platform Team');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
  });
});
