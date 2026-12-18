import { Navigate, Route, Routes, useParams } from 'react-router';
import type { ReactNode } from 'react';
import { InviteAccept } from '../pages/InviteAccept.js';
import { Login } from '../pages/Login.js';
import { ResetPassword } from '../pages/ResetPassword.js';
import { Settings as SettingsPage } from '../pages/Settings.js';
import { Setup } from '../pages/Setup.js';
import { useAuth } from './auth.js';

function Page({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  return (
    <section>
      <h1>{title}</h1>
      {children}
    </section>
  );
}

function SessionError(): ReactNode {
  const { refresh } = useAuth();
  return (
    <Page title="Cannot reach Anson">
      <p role="alert">The session could not be checked. Try again.</p>
      <button type="button" onClick={() => void refresh()}>
        Retry
      </button>
    </Page>
  );
}

function Home(): ReactNode {
  const { state } = useAuth();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error') return <SessionError />;
  if (state.status === 'signed-in') return <Navigate to="/settings/account" replace />;
  return <Navigate to="/login" replace />;
}

function Settings(): ReactNode {
  const { tab } = useParams();
  const { state } = useAuth();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error') return <SessionError />;
  if (state.status === 'signed-out') return <Navigate to="/login" replace />;
  return <SettingsPage tab={tab} />;
}

export function NotFound(): ReactNode {
  return (
    <Page title="Not found">
      <p>This page does not exist.</p>
    </Page>
  );
}

/** Phase 1 routes (design 16.2). Screens are placeholders until their tasks land. */
export function AppRoutes(): ReactNode {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route path="/invite/:token" element={<InviteAccept />} />
      <Route path="/reset/:token" element={<ResetPassword />} />
      <Route path="/settings/:tab" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
