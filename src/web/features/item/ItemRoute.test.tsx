import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ReactNode } from 'react';
import { useCloseItem } from './ItemRoute.js';

// `useNavigate` is replaced by a spy so the test sees which way Close goes. The position in the
// history is React Router's `window.history.state.idx`.
const mockNavigate = jest.fn();
jest.mock('react-router', () => ({
  ...jest.requireActual<typeof import('react-router')>('react-router'),
  useNavigate: () => mockNavigate,
}));

function CloseButton(): ReactNode {
  const close = useCloseItem('ANS');
  return (
    <button type="button" onClick={close}>
      Close it
    </button>
  );
}

const withBackground = {
  pathname: '/b/ANS/items/ANS-1',
  // A restored entry: it has its own key.
  key: 'restored',
  state: { background: { page: 'backlog', pathname: '/b/ANS/backlog', search: '' } },
};

function setup(idx: number | undefined): void {
  window.history.replaceState(idx === undefined ? null : { idx }, '');
  render(
    <MemoryRouter initialEntries={[withBackground]}>
      <CloseButton />
    </MemoryRouter>,
  );
}

describe('useCloseItem', () => {
  beforeEach(() => mockNavigate.mockClear());
  afterEach(() => window.history.replaceState(null, ''));

  it('goes back one step, once, when there is an earlier entry', async () => {
    setup(2);
    const button = screen.getByRole('button', { name: 'Close it' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith(-1);
  });

  it('opens the Board instead when the entry is the first one (a step back would do nothing)', async () => {
    setup(0);
    await userEvent.click(screen.getByRole('button', { name: 'Close it' }));
    expect(mockNavigate).toHaveBeenCalledWith('/b/ANS/board', { replace: true });
  });

  it('opens the Board when the history position is unknown', async () => {
    setup(undefined);
    await userEvent.click(screen.getByRole('button', { name: 'Close it' }));
    expect(mockNavigate).toHaveBeenCalledWith('/b/ANS/board', { replace: true });
  });
});
