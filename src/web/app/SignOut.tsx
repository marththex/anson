import { useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { api, useLatest } from '../api/client.js';
import { clearWizardBoard } from '../features/wizard/wizardBoard.js';
import { useAnnouncer } from '../components/Announcer.js';
import { useAuth } from './auth.js';
import { clearLastBoard } from './boards.js';

/** Header control for a signed-in user: ends the session, then shows the login page. */
export function SignOut(): ReactNode {
  const { state, refresh } = useAuth();
  const { announce, alert } = useAnnouncer();
  const navigate = useNavigate();
  const begin = useLatest();
  const [busy, setBusy] = useState(false);
  if (state.status !== 'signed-in') return null;

  const onClick = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    const current = begin();
    const result = await api.post('/api/auth/logout');
    if (!current()) return;
    setBusy(false);
    // An already ended session (unauthenticated) is as good as signed out.
    if (!result.ok && result.error.code !== 'unauthenticated') {
      alert('Could not sign out. Try again.');
      return;
    }
    clearLastBoard();
    clearWizardBoard();
    await refresh();
    announce('Signed out');
    void navigate('/login', { replace: true });
    // Focus moves to the main region so keyboard users start at the login page.
    document.getElementById('main')?.focus();
  };

  return (
    <button type="button" disabled={busy} onClick={() => void onClick()}>
      Sign out
    </button>
  );
}
