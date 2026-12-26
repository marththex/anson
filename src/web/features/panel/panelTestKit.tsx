// Test helpers for the right panel: fixtures, a fetch world keyed by "METHOD url", a matchMedia
// stub and a mount function. Used by tests only.
import { act, render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer } from '../../components/Announcer.js';
import { stubFetch } from '../wizard/wizardTestKit.js';
import type { Call, Handler } from '../wizard/wizardTestKit.js';
import { RightPanel } from './RightPanel.js';
import type { ActivityRun, PanelProposal, RunEvent, Suggestion } from './panelApi.js';

export const BASE = '/api/boards/OPS';
export const PENDING = `GET ${BASE}/proposals?status=pending&limit=20`;
export const ACTIVITY = `GET ${BASE}/activity?limit=10`;
export const SUGGESTIONS = `GET ${BASE}/suggestions?status=open&limit=20`;
export const NOTICES = `GET ${BASE}/notices`;
export const command = (name: string): string => `POST ${BASE}/commands/${name}`;

let counter = 0;

export function proposal(over: Partial<PanelProposal> = {}): PanelProposal {
  counter += 1;
  const n = String(counter).padStart(12, '0');
  return {
    id: `00000000-0000-4000-8000-${n}`,
    proposedBy: 'anson',
    commandName: 'item.update',
    input: { itemId: 'i1', expectedVersion: 1, changes: { title: 'New title', points: 5 } },
    itemId: 'i1',
    itemKey: 'OPS-1',
    status: 'pending',
    summary: `Update OPS-1 (${counter})`,
    reason: '',
    preview: [
      { field: 'title', from: 'Old title', to: 'New title' },
      { field: 'points', from: null, to: 5 },
    ],
    createdAt: '2027-01-02T10:00:00.000Z',
    conflict: null,
    stale: false,
    childCount: null,
    changeKeys: ['title', 'points'],
    keyGroups: [],
    ...over,
  };
}

export function runEvent(over: Partial<RunEvent> = {}): RunEvent {
  counter += 1;
  return {
    id: 100 + counter,
    occurredAt: '2027-01-02T09:00:00.000Z',
    type: 'item.updated',
    itemKey: 'OPS-1',
    reason: null,
    approvedBy: null,
    undoable: true,
    undone: false,
    undoOf: null,
    changedFields: ['title'],
    ...over,
  };
}

export function run(over: Partial<ActivityRun> = {}): ActivityRun {
  counter += 1;
  const events = over.events ?? [runEvent()];
  const undoable = events.filter((e) => e.undoable).length;
  const undone = events.filter((e) => e.undoable && e.undone).length;
  return {
    runId: `10000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    startedAt: '2027-01-02T09:00:00.000Z',
    lastEventAt: '2027-01-02T09:05:00.000Z',
    task: 'Tidy the backlog',
    status: 'succeeded',
    trigger: { type: 'request', ref: 'r1' },
    eventCount: events.length,
    undoableCount: undoable,
    undoneCount: undone,
    undoable: undone < undoable,
    undone: undoable > 0 && undone >= undoable,
    events,
    eventsTruncated: false,
    ...over,
  };
}

export function suggestion(over: Partial<Suggestion> = {}): Suggestion {
  counter += 1;
  return {
    id: `20000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    actionType: 'edit_text',
    stats: { window: 50, approved: 48, rate: 0.96 },
    status: 'open',
    ...over,
  };
}

/** The data the panel's reads answer with; tests change it between steps. */
export interface World {
  proposals: PanelProposal[];
  runs: ActivityRun[];
  suggestions: Suggestion[];
  notices: { id: string; summary?: string }[];
  role: 'owner' | 'member' | 'viewer';
}

export function world(over: Partial<World> = {}): World {
  return { proposals: [], runs: [], suggestions: [], notices: [], role: 'member', ...over };
}

export function handlers(w: World, extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u1', role: 'user' } }),
    [`GET ${BASE}`]: () =>
      fakeResponse({
        board: { id: 'b1', key: 'OPS', name: 'Operations', version: 1 },
        columns: [],
        role: w.role,
        membershipRole: w.role,
        sprint: null,
        anson: { userId: 'a', paused: false },
      }),
    [PENDING]: () => fakeResponse({ items: w.proposals, nextCursor: null }),
    [ACTIVITY]: () => fakeResponse({ items: w.runs, nextCursor: null }),
    [SUGGESTIONS]: () => fakeResponse({ items: w.suggestions }),
    [NOTICES]: () => fakeResponse({ items: w.notices, nextCursor: null }),
    ...extra,
  };
}

/** A `matchMedia` whose answer a test sets; listeners are told when it changes. */
export function mockMedia(initial: boolean): {
  set: (matches: boolean) => void;
  restore: () => void;
} {
  const original = window.matchMedia.bind(window);
  let matches = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return matches;
    },
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn),
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return {
    set: (next) => {
      matches = next;
      act(() => listeners.forEach((fn) => fn()));
    },
    restore: () => {
      window.matchMedia = original;
    },
  };
}

export interface Mounted {
  calls: Call[];
  client: QueryClient;
  unmount: () => void;
}

/** The panel inside a loaded board `OPS`, with the fetch world installed. */
export function mountPanel(w: World, extra: Record<string, Handler> = {}): Mounted {
  const calls = stubFetch(handlers(w, extra));
  const client = createQueryClient({ retry: false });
  const view = render(
    <MemoryRouter initialEntries={['/b/OPS']}>
      <QueryClientProvider client={client}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route
                path="/b/:key"
                element={
                  <BoardProvider boardKey="OPS">
                    <RightPanel boardKey="OPS" />
                  </BoardProvider>
                }
              />
            </Routes>
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { calls, client, unmount: view.unmount };
}

/** The command calls made so far, by command name. */
export const commandCalls = (calls: Call[], name: string): Call[] =>
  calls.filter((c) => c.method === 'POST' && c.url === `${BASE}/commands/${name}`);

export const applied = (value: unknown = {}): Response =>
  fakeResponse({ status: 'applied', eventIds: [1], value });

export const failure = (code: string, status: number, extra: object = {}): Response =>
  fakeResponse({ error: { code, message: `${code} message`, ...extra } }, status);
