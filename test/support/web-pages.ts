import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../../src/web/api/fakeResponse.js';
import { createQueryClient } from '../../src/web/api/query.js';
import { AuthProvider } from '../../src/web/app/auth.js';
import { AppRoutes } from '../../src/web/app/router.js';
import { Announcer } from '../../src/web/components/Announcer.js';
import { InviteAccept } from '../../src/web/pages/InviteAccept.js';
import { Login } from '../../src/web/pages/Login.js';
import { ResetPassword } from '../../src/web/pages/ResetPassword.js';
import type { ReactNode } from 'react';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
export type Calls = () => Array<[string, RequestInit | undefined]>;

export const unauth = { error: { code: 'unauthenticated', message: 'No' } };
export const gone = { error: { code: 'gone', message: 'This link is no longer valid.' } };

export function errorBody(code: string, status: number, extra: object = {}): Response {
  return fakeResponse({ error: { code, message: 'Failed', ...extra } }, status);
}

export interface SetupOptions {
  /** Status of the session read after a successful POST (default 200, signed in). */
  sessionStatus?: number;
  extraRoutes?: ReactNode;
}

/** Mocks fetch at the HTTP boundary and renders the public routes. */
export function renderPublic(
  handlers: Record<string, () => Response | Promise<Response>>,
  path: string,
  options: SetupOptions = {},
): Calls {
  let posted = false;
  const recorded: Array<[string, RequestInit | undefined]> = [];
  const fetchStub: FetchFn = (url, init) => {
    recorded.push([url, init]);
    const handler = handlers[`${init?.method ?? 'GET'} ${url}`];
    if (handler) {
      const res = handler();
      if (init?.method === 'POST') {
        return Promise.resolve(res).then((r) => {
          posted = r.ok;
          return r;
        });
      }
      return Promise.resolve(res);
    }
    if (posted) {
      const status = options.sessionStatus ?? 200;
      return Promise.resolve(
        status === 200
          ? fakeResponse({ csrfToken: 't', user: { id: 'u1' } })
          : errorBody('internal', status),
      );
    }
    return Promise.resolve(fakeResponse(unauth, 401));
  };
  globalThis.fetch = fetchStub as typeof fetch;
  const route = (routePath: string, element: ReactNode): ReactNode =>
    createElement(Route, { path: routePath, element, key: routePath });
  render(
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(
        Announcer,
        null,
        createElement(
          AuthProvider,
          null,
          createElement(
            Routes,
            null,
            route('/login', createElement(Login)),
            route('/invite/:token', createElement(InviteAccept)),
            route('/reset/:token', createElement(ResetPassword)),
            route('/ok/path', createElement('p', null, 'Ok path page')),
            route('/', createElement('p', null, 'Home page')),
            options.extraRoutes,
          ),
        ),
      ),
    ),
  );
  return () => recorded;
}

export function bodyOf(calls: Calls, url: string): unknown {
  // The call that sent a body: a GET of the same path (a list) has none.
  const call = calls().find((c) => c[0] === url && c[1]?.body !== undefined);
  return JSON.parse((call?.[1]?.body as string | undefined) ?? 'null');
}

export interface SettingsUser {
  id: string;
  role: 'admin' | 'user';
  displayName?: string;
  username?: string;
  email?: string;
}

/** Renders the real routes at `path` with a signed-in session; other calls use `handlers`. */
export function renderSettings(
  handlers: Record<string, () => Response | Promise<Response>>,
  path: string,
  user: SettingsUser,
): Calls {
  const recorded: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    recorded.push([url, init]);
    const handler = handlers[`${init?.method ?? 'GET'} ${url}`];
    if (handler) return Promise.resolve(handler());
    if (url === '/api/auth/session') {
      return Promise.resolve(fakeResponse({ csrfToken: 't', user }));
    }
    return Promise.resolve(errorBody('internal', 500));
  }) as typeof fetch;
  render(
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(
        QueryClientProvider,
        { client: createQueryClient({ retry: false }) },
        createElement(Announcer, null, createElement(AuthProvider, null, createElement(AppRoutes))),
      ),
    ),
  );
  return () => recorded;
}
