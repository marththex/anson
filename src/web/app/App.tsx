import { BrowserRouter } from 'react-router';
import type { ReactNode } from 'react';
import { Announcer } from '../components/Announcer.js';
import '../styles/global.css';
import { AuthProvider } from './auth.js';
import { SignOut } from './SignOut.js';
import { AppRoutes } from './router.js';

export function Shell(): ReactNode {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="app-header">
        <strong>Anson</strong>
        <SignOut />
      </header>
      <main id="main" tabIndex={-1}>
        <AppRoutes />
      </main>
    </>
  );
}

export function App(): ReactNode {
  return (
    <BrowserRouter>
      <Announcer>
        <AuthProvider>
          <Shell />
        </AuthProvider>
      </Announcer>
    </BrowserRouter>
  );
}
