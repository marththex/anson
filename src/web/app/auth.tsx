import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api, useLatest } from '../api/client.js';
import { useAnnouncer } from '../components/Announcer.js';
import type { CommandError, Result } from '../../shared/index.js';

export interface SessionUser {
  id: string;
  displayName?: string;
  username?: string;
  email?: string;
  role?: string;
}

interface SessionInfo {
  csrfToken: string;
  user: SessionUser;
}

export type AuthState =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'error' }
  | { status: 'signed-in'; user: SessionUser };

export interface AuthContextValue {
  state: AuthState;
  /** Re-reads `GET /api/auth/session` (after login, logout or setup). */
  /** Resolves true when the session read shows a signed-in user. */
  refresh: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }): ReactNode {
  const [state, setState] = useState<AuthState>({ status: 'loading' });
  const begin = useLatest();
  // Absent in tests that render the provider alone.
  const queryClient = useContext(QueryClientContext);
  const { reset: resetAnnouncer } = useAnnouncer();
  const lastUserId = useRef<string | undefined>(undefined);

  const apply = useCallback(
    (result: Result<SessionInfo, CommandError>): boolean => {
      const keepOrError = (prev: AuthState): AuthState =>
        prev.status === 'signed-in' ? prev : { status: 'error' };
      if (result.ok) {
        const value = result.value as Partial<SessionInfo> | undefined;
        if (typeof value?.csrfToken === 'string' && value.user) {
          api.setCsrfToken(value.csrfToken);
          // A direct swap (A to B with no signed-out state between): A's cached data goes before
          // B's state is set, so B never renders it.
          if (lastUserId.current !== undefined && lastUserId.current !== value.user.id) {
            queryClient?.clear();
            resetAnnouncer();
          }
          lastUserId.current = value.user.id;
          setState({ status: 'signed-in', user: value.user });
          return true;
        }
        setState(keepOrError);
      } else if (result.error.code === 'unauthenticated') {
        api.setCsrfToken(undefined);
        // The cache outlives the session: empty it so the next user cannot read it.
        queryClient?.clear();
        resetAnnouncer();
        setState({ status: 'signed-out' });
      } else {
        // Outage or server error is not a logout: keep a signed-in state, else offer a retry.
        setState(keepOrError);
      }
      return false;
    },
    [queryClient, resetAnnouncer],
  );

  const refresh = useCallback(async (): Promise<boolean> => {
    const current = begin();
    const result = await api.get<SessionInfo>('/api/auth/session');
    return current() ? apply(result) : false;
  }, [begin, apply]);

  useEffect(() => {
    const controller = new AbortController();
    const current = begin();
    api.get<SessionInfo>('/api/auth/session', controller.signal).then(
      (result) => {
        if (current()) apply(result);
      },
      () => undefined, // aborted on unmount
    );
    return () => controller.abort();
  }, [begin, apply]);

  const value = useMemo(() => ({ state, refresh }), [state, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
