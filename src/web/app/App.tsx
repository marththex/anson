import { useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router';
import type { ReactNode } from 'react';
import { Announcer } from '../components/Announcer.js';
import '../styles/global.css';
import { AuthProvider } from './auth.js';
import { createQueryClient } from '../api/query.js';
import { Shell } from './Shell.js';

export function App(): ReactNode {
  const [queryClient] = useState(() => createQueryClient());
  return (
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <Announcer>
          <AuthProvider>
            <Shell />
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </BrowserRouter>
  );
}
