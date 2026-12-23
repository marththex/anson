import { screen } from '@testing-library/react';
import { fakeResponse } from '../api/fakeResponse.js';
import { renderSettings } from '../../../test/support/web-pages.js';
import { writeLastBoard } from '../app/boards.js';

const user = { id: 'u1', role: 'user' as const, displayName: 'Una', username: 'una' };
const handlers = { 'GET /api/auth/sessions': () => fakeResponse({ sessions: [] }) };

afterEach(() => window.localStorage.clear());

describe('account settings', () => {
  it('links back to the settings of the last board when one is known', async () => {
    writeLastBoard('u1', 'OPS');
    renderSettings(handlers, '/settings/account', user);
    expect(await screen.findByRole('link', { name: 'Board settings' })).toHaveAttribute(
      'href',
      '/b/OPS/settings/board',
    );
  });

  it('shows no board link when no board is known', async () => {
    renderSettings(handlers, '/settings/account', user);
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.queryByRole('link', { name: 'Board settings' })).not.toBeInTheDocument();
  });
});
