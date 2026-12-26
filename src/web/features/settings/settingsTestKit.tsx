// Test helper for the settings tabs: a small in-memory board server behind `fetch`, and a render
// of the real settings route. Used by tests only.
import { act, render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { ReactNode } from 'react';
import type { ZodType } from 'zod';
import {
  boardArchiveInput,
  boardRestoreInput,
  boardUpdateInput,
  columnArchiveInput,
  columnCreateInput,
  columnReorderInput,
  columnUpdateInput,
  memberRemoveInput,
  memberSetRoleInput,
} from '../../../shared/commands/boards.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer } from '../../components/Announcer.js';
import { BoardSettings } from '../../pages/BoardSettings.js';
import { FakeEventSource } from '../live/streamFakes.js';

/** Command inputs are checked against the shared schemas, so ids must be real UUIDs. */
export const ID = {
  c1: '00000000-0000-4000-8000-0000000000c1',
  c2: '00000000-0000-4000-8000-0000000000c2',
  c3: '00000000-0000-4000-8000-0000000000c3',
  c4: '00000000-0000-4000-8000-0000000000c4',
  me: '00000000-0000-4000-8000-00000000000a',
  bob: '00000000-0000-4000-8000-00000000000b',
  anson: '00000000-0000-4000-8000-00000000000c',
};

export interface FakeColumn {
  id: string;
  name: string;
  statusGroup: string;
  wipLimit: number | null;
  rank: string;
  version: number;
}

export interface FakeMember {
  userId: string;
  username: string;
  displayName: string;
  kind: 'human' | 'anson';
  isActive: boolean;
  role: 'owner' | 'member' | 'viewer';
  joinedAt: string;
  capacity: null;
}

export interface FakeBoard {
  id: string;
  key: string;
  name: string;
  timezone: string;
  workingDays: number[];
  sprintLengthDays: number;
  sprintStartDow: number;
  staleDays: number;
  archived: boolean;
  createdAt: string;
  version: number;
}

/** An open board invite as the server lists it. */
export interface FakeInvite {
  id: string;
  boardRole: 'owner' | 'member' | 'viewer';
  createdBy: { id: string; displayName: string };
  createdAt: string;
  expiresAt: string;
}

export function invite(id: string, boardRole: FakeInvite['boardRole'] = 'viewer'): FakeInvite {
  return {
    id,
    boardRole,
    createdBy: { id: ID.me, displayName: 'Me' },
    createdAt: '2030-01-01T00:00:00.000Z',
    expiresAt: '2030-01-02T00:00:00.000Z',
  };
}

export interface Post {
  url: string;
  name: string;
  body: Record<string, unknown>;
}

export interface Kit {
  board: FakeBoard;
  columns: FakeColumn[];
  members: FakeMember[];
  posts: Post[];
  /** Answers a command or invite request instead of the built-in behaviour. */
  override?: ((post: Post) => Response | undefined) | undefined;
  /** Answers a GET before the built-in routes (extra tabs add their own reads). */
  get?: ((url: string) => Response | undefined) | undefined;
  role: 'owner' | 'member' | 'viewer';
  admin: boolean;
  /** Makes the members list answer 500. */
  membersFail?: boolean;
  /** The open board invites the list route serves. Create and revoke change it. */
  invites: FakeInvite[];
  /** Makes the invite list answer 500. */
  invitesFail?: boolean;
}

export function column(id: string, name: string, statusGroup: string, extra = {}): FakeColumn {
  return { id, name, statusGroup, wipLimit: null, rank: id, version: 1, ...extra };
}

export function member(
  userId: string,
  displayName: string,
  role: FakeMember['role'],
  kind: FakeMember['kind'] = 'human',
): FakeMember {
  return {
    userId,
    username: displayName.toLowerCase(),
    displayName,
    kind,
    isActive: true,
    role,
    joinedAt: '2026-12-01T00:00:00.000Z',
    capacity: null,
  };
}

export function makeKit(extra: Partial<Kit> = {}): Kit {
  return {
    board: {
      id: 'b1',
      key: 'ANS',
      name: 'Anson',
      timezone: 'Europe/London',
      workingDays: [1, 2, 3, 4, 5],
      sprintLengthDays: 14,
      sprintStartDow: 1,
      staleDays: 7,
      archived: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      version: 3,
    },
    columns: [
      column(ID.c1, 'To Do', 'todo'),
      column(ID.c2, 'In Progress', 'in_progress', { wipLimit: 5 }),
      column(ID.c3, 'Done', 'done'),
    ],
    members: [
      member(ID.me, 'Me', 'owner'),
      member(ID.bob, 'Bob', 'member'),
      member(ID.anson, 'Anson', 'member', 'anson'),
    ],
    posts: [],
    invites: [],
    role: 'owner',
    admin: false,
    ...extra,
  };
}

const ok = (value: unknown): Response =>
  fakeResponse({ status: 'applied', value, eventIds: [] }, 200);

/** The shared input schema of each command the fake serves: a wrong body fails the test. */
const SCHEMAS: Record<string, ZodType> = {
  'board.update': boardUpdateInput,
  'board.archive': boardArchiveInput,
  'board.restore': boardRestoreInput,
  'column.update': columnUpdateInput,
  'column.reorder': columnReorderInput,
  'column.archive': columnArchiveInput,
  'column.create': columnCreateInput,
  'member.setRole': memberSetRoleInput,
  'member.remove': memberRemoveInput,
};

function apply(kit: Kit, name: string, input: Record<string, unknown>): Response {
  const checked = SCHEMAS[name]?.safeParse(input);
  if (checked && !checked.success) {
    return failure('validation_failed', 422, 'The command input does not match the schema.', {
      fields: checked.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const find = (): FakeColumn | undefined => kit.columns.find((c) => c.id === input.columnId);
  const target = find();
  switch (name) {
    case 'board.update': {
      const fields = { ...input };
      delete fields.expectedVersion;
      Object.assign(kit.board, fields);
      kit.board.version += 1;
      return ok({ version: kit.board.version });
    }
    case 'board.archive':
      kit.board.archived = true;
      kit.board.version += 1;
      return ok({ version: kit.board.version });
    case 'board.restore':
      kit.board.archived = false;
      kit.board.version += 1;
      return ok({ version: kit.board.version });
    case 'column.update':
      if (target) {
        if (typeof input.name === 'string') target.name = input.name;
        if (input.wipLimit !== undefined) target.wipLimit = input.wipLimit as number | null;
        target.version += 1;
      }
      return ok({});
    case 'column.reorder':
      if (target) {
        kit.columns = kit.columns.filter((c) => c !== target);
        kit.columns.splice(input.position as number, 0, target);
        target.version += 1;
      }
      return ok({});
    case 'column.archive':
      kit.columns = kit.columns.filter((c) => c !== target);
      return ok({ movedItemCount: 2 });
    case 'column.create':
      kit.columns.splice(input.position as number, 0, {
        id: `00000000-0000-4000-8000-00000000d${String(kit.columns.length).padStart(3, '0')}`,
        name: input.name as string,
        statusGroup: input.statusGroup as string,
        wipLimit: (input.wipLimit as number | undefined) ?? null,
        rank: 'z',
        version: 1,
      });
      return ok({});
    case 'member.setRole': {
      const who = kit.members.find((m) => m.userId === input.userId);
      if (who) who.role = input.role as FakeMember['role'];
      return ok({});
    }
    case 'member.remove':
      kit.members = kit.members.filter((m) => m.userId !== input.userId);
      return ok({});
    default:
      return fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404);
  }
}

export function failure(code: string, status: number, message = 'Failed', extra = {}): Response {
  return fakeResponse({ error: { code, message, ...extra } }, status);
}

export function installKit(kit: Kit): void {
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/auth/session') {
      return Promise.resolve(
        fakeResponse({
          csrfToken: 'tok',
          user: { id: ID.me, role: kit.admin ? 'admin' : 'user', displayName: 'Me' },
        }),
      );
    }
    if (method === 'GET') {
      const extra = kit.get?.(url);
      if (extra) return Promise.resolve(extra);
    }
    if (method === 'GET' && url === '/api/boards/ANS') {
      return Promise.resolve(
        fakeResponse({
          board: kit.board,
          columns: kit.columns,
          role: kit.role,
          membershipRole: kit.role,
          sprint: null,
          anson: null,
        }),
      );
    }
    if (method === 'GET' && url === '/api/boards/ANS/members') {
      if (kit.membersFail) return Promise.resolve(failure('internal', 500));
      return Promise.resolve(fakeResponse({ items: kit.members, sprint: null, nextCursor: null }));
    }
    if (method === 'GET' && url === '/api/boards/ANS/invites') {
      if (kit.invitesFail) return Promise.resolve(failure('internal', 500));
      if (kit.role !== 'owner') return Promise.resolve(failure('forbidden', 403));
      return Promise.resolve(fakeResponse({ items: kit.invites, nextCursor: null }));
    }
    if (method === 'POST') {
      const body = JSON.parse((init?.body as string | undefined) ?? '{}') as {
        input?: Record<string, unknown>;
      } & Record<string, unknown>;
      const name = /\/commands\/([^/]+)$/.exec(url)?.[1] ?? url;
      const post: Post = { url, name, body: body.input ?? body };
      kit.posts.push(post);
      const forced = kit.override?.(post);
      if (forced) return Promise.resolve(forced);
      if (url.includes('/commands/')) return Promise.resolve(apply(kit, name, post.body));
      const revoked = /\/invites\/([^/]+)\/revoke$/.exec(url)?.[1];
      if (revoked !== undefined) {
        kit.invites = kit.invites.filter((i) => i.id !== revoked);
        return Promise.resolve(fakeResponse({ ok: true }));
      }
      if (url === '/api/boards/ANS/invites') {
        const made = invite(
          `i${kit.invites.length + 1}`,
          post.body.role as FakeInvite['boardRole'],
        );
        kit.invites.push(made);
        return Promise.resolve(
          fakeResponse(
            {
              invite: { id: made.id, boardRole: made.boardRole, expiresAt: made.expiresAt },
              link: 'http://localhost/invite/SECRET',
            },
            201,
          ),
        );
      }
    }
    return Promise.resolve(failure('not_found', 404));
  }) as typeof fetch;
}

function Where(): ReactNode {
  const location = useLocation();
  return <output aria-label="location">{location.pathname}</output>;
}

const originalEventSource = globalThis.EventSource;

/** Installs the fake server and renders the board settings route at `path`. */
export function renderSettings(kit: Kit, path = '/b/ANS/settings/board'): QueryClient {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  installKit(kit);
  const client = createQueryClient({ retry: false });
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route path="/" element={<p>Home page</p>} />
              <Route
                path="/b/:key/settings/:tab?"
                element={
                  <BoardProvider boardKey="ANS">
                    <BoardSettings />
                    <Where />
                  </BoardProvider>
                }
              />
              <Route path="/settings/account" element={<p>Account page</p>} />
            </Routes>
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return client;
}

/**
 * What a live-update frame does: refetch everything for the board. A resync frame (the stream
 * reopening after a gap) does the same, so this helper stands for both.
 */
export async function pushLiveUpdate(client: QueryClient): Promise<void> {
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['board', 'ANS'] });
  });
}

export function restoreEventSource(): void {
  globalThis.EventSource = originalEventSource;
}
