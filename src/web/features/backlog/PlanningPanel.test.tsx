import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { createQueryClient } from '../../api/query.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer } from '../../components/Announcer.js';
import { BacklogPage } from '../../pages/BacklogPage.js';
import { FakeEventSource } from '../live/streamFakes.js';
import golden from '../../../../test/fixtures/capacity-golden.json';
import { capacityProblem } from './PlanningPanel.js';

const GOLD = golden.cases[0]!;
const GOLD_AFTER = golden.cases[1]!;

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface Person {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  daysOff: number;
  focusFactor: number;
}

interface World {
  people: Person[];
  workingDays: number;
  planned: { goal: string; version: number; empty: boolean; startDate: string; endDate: string };
  /** Overrides the answer of a command. */
  command?: (
    name: string,
    input: Record<string, unknown>,
  ) => Response | Promise<Response> | undefined;
  role: string;
  /** Sprint 4 is active (Start is blocked while it is). */
  active: boolean;
  /** A second planned sprint that starts before Sprint 5. */
  earlier?: boolean;
  posts: { name: string; input: Record<string, unknown> }[];
}

function newWorld(): World {
  return {
    people: [
      {
        userId: 'u2',
        username: 'dana',
        displayName: 'Dana',
        role: 'member',
        daysOff: 2,
        focusFactor: 0.8,
      },
      {
        userId: 'u3',
        username: 'eli',
        displayName: 'Eli',
        role: 'owner',
        daysOff: 0,
        focusFactor: 0.5,
      },
    ],
    workingDays: 10,
    planned: {
      goal: '',
      version: 3,
      empty: false,
      startDate: '2027-01-11',
      endDate: '2027-01-22',
    },
    role: 'member',
    active: true,
    posts: [],
  };
}

function capacityOf(world: World): {
  workingDays: number;
  members: unknown[];
  team: { availableDays: number; capacityDays: number };
} {
  let a = 0;
  let c = 0;
  const members = world.people.map((p) => {
    const available = Math.max(0, round2(world.workingDays - p.daysOff));
    const capacity = round2(available * p.focusFactor);
    a += available;
    c += capacity;
    return { ...p, availableDays: available, capacityDays: capacity };
  });
  return {
    workingDays: world.workingDays,
    members,
    team: { availableDays: round2(a), capacityDays: round2(c) },
  };
}

function detailOf(world: World, id: string): unknown {
  if (id === 's1') {
    return {
      id: 's1',
      number: 4,
      name: 'Sprint 4',
      goal: 'Ship it',
      state: 'active',
      startDate: '2026-12-28',
      endDate: '2027-01-08',
      version: 5,
      commitments: { projected: false, itemCount: 2, points: 8, items: [] },
      totals: { itemCount: 3, points: 11, unestimated: 0, completed: { itemCount: 1, points: 3 } },
      items: [
        { id: 'a1', key: 'ANS-1', title: 'Finished', points: 3, statusGroup: 'done' },
        { id: 'a2', key: 'ANS-2', title: 'Half done', points: 5, statusGroup: 'in_progress' },
        { id: 'a3', key: 'ANS-3', title: 'Not started', points: 3, statusGroup: 'todo' },
      ],
      capacity: capacityOf(world),
    };
  }
  const empty = world.planned.empty;
  return {
    id: 's2',
    number: 5,
    name: 'Sprint 5',
    goal: world.planned.goal,
    state: 'planned',
    startDate: world.planned.startDate,
    endDate: world.planned.endDate,
    version: world.planned.version,
    commitments: {
      projected: true,
      itemCount: empty ? 0 : 2,
      points: empty ? 0 : 8,
      items: empty
        ? []
        : [
            { itemId: 'b1', key: 'ANS-7', title: 'Plan A', points: 5, archived: false },
            { itemId: 'b2', key: 'ANS-8', title: 'Plan B', points: null, archived: false },
          ],
    },
    totals: { itemCount: 3, points: 8, unestimated: 1, completed: { itemCount: 0, points: 0 } },
    items: [],
    capacity: capacityOf(world),
  };
}

function install(world: World): void {
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    await Promise.resolve();
    if (url === '/api/auth/session') {
      return fakeResponse({ csrfToken: 'tok', user: { id: 'me', role: 'member' } });
    }
    if (url === '/api/boards/ANS') {
      return fakeResponse({
        board: { id: 'b1', key: 'ANS', name: 'Anson', version: 1 },
        columns: [{ id: 'c1', name: 'To Do', version: 1 }],
        role: world.role,
        membershipRole: world.role,
        sprint: null,
        anson: null,
      });
    }
    if (url.startsWith('/api/boards/ANS/sprints?')) {
      return fakeResponse({
        items: [
          { id: 's2', number: 5, name: 'Sprint 5', state: 'planned', startDate: '2027-01-11' },
          ...(world.earlier
            ? [{ id: 's3', number: 6, name: 'Sprint 6', state: 'planned', startDate: '2027-01-01' }]
            : []),
          ...(world.active ? [{ id: 's1', number: 4, name: 'Sprint 4', state: 'active' }] : []),
        ],
        nextCursor: null,
      });
    }
    const detail = /^\/api\/boards\/ANS\/sprints\/(s\d)$/.exec(url);
    if (detail) return fakeResponse({ sprint: detailOf(world, detail[1] ?? '') });
    if (url === '/api/boards/ANS/members') {
      return fakeResponse({ items: [], nextCursor: null });
    }
    if (url.startsWith('/api/boards/ANS/items?')) {
      return fakeResponse({ items: [], nextCursor: null });
    }
    const command = /^\/api\/boards\/ANS\/commands\/(.+)$/.exec(url);
    if (command && init?.method === 'POST') {
      const name = command[1] ?? '';
      const input = (JSON.parse(init.body as string) as { input: Record<string, unknown> }).input;
      world.posts.push({ name, input });
      const custom = await world.command?.(name, input);
      if (custom) return custom;
      if (name === 'sprint.setCapacity') {
        const person = world.people.find((p) => p.userId === input['userId']);
        if (person) {
          person.daysOff = input['daysOff'] as number;
          person.focusFactor = input['focusFactor'] as number;
        }
      }
      if (name === 'sprint.update') {
        if (typeof input['goal'] === 'string') world.planned.goal = input['goal'];
        world.planned.version += 1;
      }
      return fakeResponse({ status: 'applied', value: { carried: [{}, {}], name: 'Sprint 6' } });
    }
    return fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404);
  }) as unknown as typeof fetch;
}

function renderBacklog(path = '/b/ANS/backlog'): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route
                path="/b/:key/*"
                element={
                  <BoardProvider boardKey="ANS">
                    <BacklogPage debounceMs={0} />
                  </BoardProvider>
                }
              />
            </Routes>
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const original = globalThis.EventSource;
beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  globalThis.EventSource = original;
});

async function planned(): Promise<HTMLElement> {
  return screen.findByRole('group', { name: 'Planning for Sprint 5' });
}

describe('capacity', () => {
  it('shows available and capacity days and the team total from the server, in the header too', async () => {
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    const dana = within(panel).getByRole('row', { name: /Dana/ });
    // 10 working days - 2 off = 8 available; 8 x 0.8 = 6.4.
    expect(
      within(dana).getByRole('cell', { name: String(GOLD.members[0]!.availableDays) }),
    ).toBeInTheDocument();
    expect(
      within(dana).getByRole('cell', { name: String(GOLD.members[0]!.capacityDays) }),
    ).toBeInTheDocument();
    const team = within(panel).getByRole('row', { name: /Team total/ });
    expect(
      within(team).getByRole('cell', { name: String(GOLD.team.availableDays) }),
    ).toBeInTheDocument();
    expect(
      within(team).getByRole('cell', { name: String(GOLD.team.capacityDays) }),
    ).toBeInTheDocument();
    const section = screen.getByRole('region', { name: 'Sprint 5 (Planned)' });
    expect(within(section).getAllByText(/Team capacity: 11.4 days/).length).toBeGreaterThan(0);
    const active = screen.getByRole('region', { name: 'Sprint 4 (Active)' });
    expect(within(active).getAllByText(/Team capacity: 11.4 days/).length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Backlog' }).textContent).not.toMatch(/capacity/i);
  });

  it('saves one person with sprint.setCapacity and shows the new server numbers', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    const days = within(panel).getByLabelText('Days off for Dana');
    await user.clear(days);
    await user.type(days, '3.5');
    await user.click(within(panel).getByRole('button', { name: 'Save capacity for Dana' }));
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.setCapacity',
        input: { sprintId: 's2', userId: 'u2', daysOff: 3.5, focusFactor: 0.8 },
      }),
    );
    // 10 - 3.5 = 6.5 available; 6.5 x 0.8 = 5.2.
    const dana = await within(panel).findByRole('row', { name: /Dana/ });
    await waitFor(() => {
      expect(
        within(dana).getByRole('cell', { name: String(GOLD_AFTER.members[0]!.availableDays) }),
      ).toBeInTheDocument();
    });
    expect(
      within(dana).getByRole('cell', { name: String(GOLD_AFTER.members[0]!.capacityDays) }),
    ).toBeInTheDocument();
  });

  it('refuses days off the server would refuse, without posting', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    const days = within(panel).getByLabelText('Days off for Dana');
    await user.clear(days);
    await user.type(days, '0.3');
    await user.click(within(panel).getByRole('button', { name: 'Save capacity for Dana' }));
    expect(await within(panel).findByText(/whole or half day/)).toBeInTheDocument();
    expect(world.posts).toEqual([]);
    expect(capacityProblem('11', '0.8', 10)).toMatch(/between 0 and 10/);
    expect(capacityProblem('1', '1.5', 10)).toMatch(/Focus factor/);
    expect(capacityProblem('1', '0.333', 10)).toMatch(/two decimals/);
    expect(capacityProblem('1', '0.8', 10)).toBeUndefined();
  });

  it('shows the server error for a capacity save in the row', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.command = (name) =>
      name === 'sprint.setCapacity'
        ? fakeResponse(
            { error: { code: 'invalid_state', message: 'A completed sprint cannot be changed.' } },
            409,
          )
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    const focus = within(panel).getByLabelText('Focus factor for Eli');
    await user.clear(focus);
    await user.type(focus, '0.6');
    await user.click(within(panel).getByRole('button', { name: 'Save capacity for Eli' }));
    expect(await within(panel).findByText(/completed sprint cannot be changed/)).toBeVisible();
  });
});

describe('sprint details', () => {
  it('sends only the changed goal with the version', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    expect(within(panel).getByRole('button', { name: 'Save sprint details' })).toBeDisabled();
    await user.type(within(panel).getByLabelText('Sprint goal'), 'Launch the beta');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.update',
        input: { sprintId: 's2', expectedVersion: 3, goal: 'Launch the beta' },
      }),
    );
    expect(await within(panel).findByText(/Goal: Launch the beta/)).toBeInTheDocument();
  });

  it('shows overlapping dates in plain language inside the panel', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.command = (name) =>
      name === 'sprint.update'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The dates overlap another sprint.',
                fields: [{ path: 'startDate', message: 'overlaps a planned or active sprint' }],
              },
            },
            422,
          )
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    const start = within(panel).getByLabelText('Start date');
    await user.clear(start);
    await user.type(start, '2027-01-05');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    const alert = await within(panel).findByText(/The dates overlap another sprint\./);
    expect(alert.textContent).not.toMatch(/Start date|startDate/);
  });

  it('hides every control from a viewer', async () => {
    const world = newWorld();
    world.role = 'viewer';
    install(world);
    renderBacklog();
    const panel = await planned();
    expect(within(panel).queryByRole('button')).toBeNull();
    expect(within(panel).queryByLabelText('Days off for Dana')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create sprint' })).toBeNull();
    expect(within(panel).getByRole('row', { name: /Dana/ })).toBeInTheDocument();
  });
});

describe('create sprint dialog', () => {
  it('creates with only the filled fields and reports overlap inside the dialog', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    let fail = true;
    world.command = (name) =>
      name === 'sprint.create' && fail
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The dates overlap another sprint.',
                fields: [{ path: 'startDate', message: 'overlaps a planned or active sprint' }],
              },
            },
            422,
          )
        : undefined;
    install(world);
    renderBacklog();
    await planned();
    const opener = screen.getByRole('button', { name: 'Create sprint' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Create sprint' });
    await user.click(within(dialog).getByRole('button', { name: 'Create sprint' }));
    expect(within(dialog).getByText('Choose a start date.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Start date'), '2027-01-11');
    await user.click(within(dialog).getByRole('button', { name: 'Create sprint' }));
    expect(await within(dialog).findByText(/The dates overlap another sprint\./)).toBeVisible();
    expect(world.posts[0]).toEqual({ name: 'sprint.create', input: { startDate: '2027-01-11' } });
    fail = false;
    await user.click(within(dialog).getByRole('button', { name: 'Create sprint' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Sprint 6 created.')).toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('closes on Escape and gives focus back to the opener', async () => {
    const user = userEvent.setup();
    install(newWorld());
    renderBacklog();
    await planned();
    const opener = screen.getByRole('button', { name: 'Create sprint' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Create sprint' });
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });
});

describe('start sprint dialog', () => {
  it('shows the server commitment and capacity, then starts', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    install(world);
    renderBacklog();
    const panel = await planned();
    const opener = within(panel).getByRole('button', { name: 'Start sprint' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Start Sprint 5' });
    expect(
      within(dialog).getByText(/commits 2 items and 8\s+points \(1 without points\)/),
    ).toBeVisible();
    expect(
      within(dialog).getByText(/Team capacity: 11.4 days \(18\s+available days\)/),
    ).toBeVisible();
    expect(within(dialog).getByText(/ANS-8 Plan B \(no points\)/)).toBeVisible();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Start sprint' }));
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.start',
        input: { sprintId: 's2', expectedVersion: 3 },
      }),
    );
    expect(await screen.findByText('Sprint 5 started.')).toBeInTheDocument();
  });

  it('needs an explicit confirmation to start an empty sprint', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    world.planned.empty = true;
    install(world);
    renderBacklog();
    const panel = await planned();
    await user.click(within(panel).getByRole('button', { name: 'Start sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Start Sprint 5' });
    const start = within(dialog).getByRole('button', { name: 'Start sprint' });
    expect(start).toBeDisabled();
    await user.click(
      within(dialog).getByRole('checkbox', { name: 'Start with no committed items' }),
    );
    await user.click(start);
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.start',
        input: { sprintId: 's2', expectedVersion: 3, allowEmpty: true },
      }),
    );
  });

  it('shows a refusal inside the dialog and keeps it open', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    world.command = (name) =>
      name === 'sprint.start'
        ? fakeResponse(
            { error: { code: 'invalid_state', message: 'Another sprint is already active.' } },
            409,
          )
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    await user.click(within(panel).getByRole('button', { name: 'Start sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Start Sprint 5' });
    await user.click(within(dialog).getByRole('button', { name: 'Start sprint' }));
    expect(await within(dialog).findByText('Another sprint is already active.')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Start Sprint 5' })).toBeInTheDocument();
  });

  it('disables Start while another sprint is active', async () => {
    install(newWorld());
    renderBacklog();
    const panel = await planned();
    expect(within(panel).getByRole('button', { name: 'Start sprint' })).toBeDisabled();
    expect(within(panel).getByText(/Another sprint is active/)).toBeInTheDocument();
  });
});

describe('complete sprint dialog', () => {
  it('lists only unfinished items, defaults to the next sprint and sends the choices', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
    await user.click(within(active).getByRole('button', { name: 'Complete sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Complete Sprint 4' });
    const list = within(dialog).getByRole('list', { name: 'Unfinished items' });
    expect(within(list).queryByText(/Finished/)).toBeNull();
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog).getByLabelText('Carry unfinished items to')).toHaveValue('next_sprint');
    expect(within(dialog).getByLabelText('Carry ANS-2 to')).toHaveValue('next_sprint');
    await user.selectOptions(within(dialog).getByLabelText('Carry ANS-2 to'), 'backlog');
    await user.selectOptions(within(dialog).getByLabelText('Carry ANS-3 to'), 's2');
    await user.click(within(dialog).getByRole('button', { name: 'Complete sprint' }));
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.complete',
        input: {
          sprintId: 's1',
          expectedVersion: 5,
          defaultCarryOver: 'next_sprint',
          carryOver: [
            { itemId: 'a2', to: 'backlog' },
            { itemId: 'a3', to: 's2' },
          ],
        },
      }),
    );
    expect(
      await screen.findByText('Sprint 4 completed. 2 items carried over.'),
    ).toBeInTheDocument();
  });

  it('changing the default moves every item without its own choice', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
    await user.click(within(active).getByRole('button', { name: 'Complete sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Complete Sprint 4' });
    await user.selectOptions(within(dialog).getByLabelText('Carry ANS-3 to'), 's2');
    await user.selectOptions(within(dialog).getByLabelText('Carry unfinished items to'), 'backlog');
    expect(within(dialog).getByLabelText('Carry ANS-2 to')).toHaveValue('backlog');
    expect(within(dialog).getByLabelText('Carry ANS-3 to')).toHaveValue('s2');
    await user.click(within(dialog).getByRole('button', { name: 'Complete sprint' }));
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.complete',
        input: {
          sprintId: 's1',
          expectedVersion: 5,
          defaultCarryOver: 'backlog',
          carryOver: [{ itemId: 'a3', to: 's2' }],
        },
      }),
    );
  });

  it('shows a refusal inside the dialog', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.command = (name) =>
      name === 'sprint.complete'
        ? fakeResponse({ error: { code: 'version_conflict', message: 'Version conflict.' } }, 409)
        : undefined;
    install(world);
    renderBacklog();
    const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
    await user.click(within(active).getByRole('button', { name: 'Complete sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Complete Sprint 4' });
    await user.click(within(dialog).getByRole('button', { name: 'Complete sprint' }));
    expect(await within(dialog).findByText(/was changed by someone else/)).toBeVisible();
  });
});

describe('Clear filters', () => {
  it('moves focus to the Search field', async () => {
    const user = userEvent.setup();
    install(newWorld());
    renderBacklog('/b/ANS/backlog?type=bug');
    await planned();
    await user.click(await screen.findByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveFocus());
  });
});

describe('dialog behaviour', () => {
  it('ignores Escape and disables Cancel while Start runs, and posts once', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    let release: (r: Response) => void = () => undefined;
    world.command = (name) =>
      name === 'sprint.start'
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    await user.click(within(panel).getByRole('button', { name: 'Start sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Start Sprint 5' });
    const start = within(dialog).getByRole('button', { name: 'Start sprint' });
    await user.click(start);
    await user.click(start);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(screen.getByRole('dialog', { name: 'Start Sprint 5' })).toBeInTheDocument();
    release(fakeResponse({ status: 'applied', value: {} }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(world.posts.filter((p) => p.name === 'sprint.start')).toHaveLength(1);
  });

  it('closes Start and Complete on Escape and gives focus back to the opener', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    install(world);
    renderBacklog();
    const panel = await planned();
    const start = within(panel).getByRole('button', { name: 'Start sprint' });
    await user.click(start);
    screen
      .getByRole('dialog', { name: 'Start Sprint 5' })
      .dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(start).toHaveFocus();
  });

  it('closes Complete on Escape and gives focus back to the opener', async () => {
    const user = userEvent.setup();
    install(newWorld());
    renderBacklog();
    const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
    const complete = within(active).getByRole('button', { name: 'Complete sprint' });
    await user.click(complete);
    screen
      .getByRole('dialog', { name: 'Complete Sprint 4' })
      .dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(complete).toHaveFocus();
  });

  it('puts focus on the sprint heading after Start', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    install(world);
    renderBacklog();
    const panel = await planned();
    await user.click(within(panel).getByRole('button', { name: 'Start sprint' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Start Sprint 5' })).getByRole('button', {
        name: 'Start sprint',
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Sprint 5 (Planned)' })).toHaveFocus(),
    );
  });

  it('puts focus on the Backlog heading after Complete, or the page heading under a Sprint filter', async () => {
    for (const path of ['/b/ANS/backlog', '/b/ANS/backlog?sprint=active']) {
      const user = userEvent.setup();
      const world = newWorld();
      world.command = (name) => {
        if (name === 'sprint.complete') world.active = false;
        return undefined;
      };
      install(world);
      renderBacklog(path);
      const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
      await user.click(within(active).getByRole('button', { name: 'Complete sprint' }));
      await user.click(
        within(screen.getByRole('dialog', { name: 'Complete Sprint 4' })).getByRole('button', {
          name: 'Complete sprint',
        }),
      );
      const expected = path.includes('?')
        ? screen.getByRole('heading', { level: 1, name: 'Backlog' })
        : screen.getByRole('heading', { level: 2, name: 'Backlog' });
      await waitFor(() => expect(expected).toHaveFocus());
      cleanup();
    }
  });

  it('names the next sprint by earliest start date', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.earlier = true;
    install(world);
    renderBacklog();
    const active = await screen.findByRole('group', { name: 'Planning for Sprint 4' });
    await user.click(within(active).getByRole('button', { name: 'Complete sprint' }));
    const dialog = screen.getByRole('dialog', { name: 'Complete Sprint 4' });
    expect(
      within(dialog.querySelector('select') as HTMLElement).getByRole('option', {
        name: 'Next sprint (Sprint 6)',
      }),
    ).toBeInTheDocument();
  });

  it('makes the committed-items list keyboard reachable', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.active = false;
    install(world);
    renderBacklog();
    const panel = await planned();
    await user.click(within(panel).getByRole('button', { name: 'Start sprint' }));
    expect(screen.getByRole('list', { name: 'Items that will be committed' })).toHaveAttribute(
      'tabindex',
      '0',
    );
  });
});

describe('drafts and errors', () => {
  function conflict(world: World): void {
    world.command = (name) => {
      if (name !== 'sprint.update') return undefined;
      // Someone else changed the goal first.
      world.planned.goal = 'Theirs';
      world.planned.version += 1;
      return fakeResponse(
        { error: { code: 'version_conflict', message: 'Version conflict.' } },
        409,
      );
    };
  }

  it('keeps the typed name when only the goal changed elsewhere, and follows the goal', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    conflict(world);
    install(world);
    renderBacklog();
    const panel = await planned();
    const name = within(panel).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Renamed');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    expect(await within(panel).findByText(/was changed by someone else/)).toBeVisible();
    await waitFor(() => expect(within(panel).getByLabelText('Sprint goal')).toHaveValue('Theirs'));
    expect(name).toHaveValue('Renamed');
  });

  it('keeps the typed goal after a version conflict and shows the latest beside it', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    conflict(world);
    install(world);
    renderBacklog();
    const panel = await planned();
    const goal = within(panel).getByLabelText('Sprint goal');
    await user.type(goal, 'Mine');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    expect(
      await within(panel).findByText(/Changed by someone else\. Latest: Theirs/),
    ).toBeVisible();
    expect(goal).toHaveValue('Mine');
    expect(goal).toHaveAccessibleDescription(/Latest: Theirs/);
  });

  it('does not enable Save for a stored goal with edge whitespace', async () => {
    const world = newWorld();
    world.planned.goal = '  Ship it  ';
    install(world);
    renderBacklog();
    const panel = await planned();
    expect(within(panel).getByRole('button', { name: 'Save sprint details' })).toBeDisabled();
  });

  it('refreshes the board view after a save', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    const views = (): number =>
      (globalThis.fetch as jest.Mock<unknown, [string]>).mock.calls.filter(
        (c) => c[0] === '/api/boards/ANS',
      ).length;
    const before = views();
    await user.type(within(panel).getByLabelText('Sprint goal'), 'Go');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    await waitFor(() => expect(views()).toBeGreaterThan(before));
  });

  it('says "end date" in plain words and marks the field invalid', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.command = (name) =>
      name === 'sprint.update'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The end date is before the start date.',
                fields: [{ path: 'endDate', message: 'must be on or after startDate' }],
              },
            },
            422,
          )
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    const end = within(panel).getByLabelText('End date');
    await user.clear(end);
    await user.type(end, '2027-01-01');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    const text = await within(panel).findByText(/End date must be on or after the start date\./);
    expect(text.textContent).not.toMatch(/startDate|endDate/);
    expect(end).toHaveAttribute('aria-invalid', 'true');
    expect(end).toHaveAccessibleDescription(/End date must be/);
  });

  it('marks both dates invalid for an overlap', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    world.command = (name) =>
      name === 'sprint.update'
        ? fakeResponse(
            {
              error: {
                code: 'validation_failed',
                message: 'The dates overlap another sprint.',
                fields: [{ path: 'startDate', message: 'overlaps a planned or active sprint' }],
              },
            },
            422,
          )
        : undefined;
    install(world);
    renderBacklog();
    const panel = await planned();
    const end = within(panel).getByLabelText('End date');
    await user.clear(end);
    await user.type(end, '2027-02-01');
    await user.click(within(panel).getByRole('button', { name: 'Save sprint details' }));
    const alert = await within(panel).findByText('The dates overlap another sprint.');
    expect(alert.textContent).not.toMatch(/Start date/);
    expect(end).toHaveAttribute('aria-invalid', 'true');
    expect(within(panel).getByLabelText('Start date')).toHaveAttribute('aria-invalid', 'true');
  });

  it('saves a capacity row with Enter in an input and marks a bad value invalid', async () => {
    const user = userEvent.setup();
    const world = newWorld();
    install(world);
    renderBacklog();
    const panel = await planned();
    const days = within(panel).getByLabelText('Days off for Dana');
    await user.clear(days);
    await user.type(days, '0.3{Enter}');
    expect(await within(panel).findByText(/whole or half day/)).toBeVisible();
    expect(days).toHaveAttribute('aria-invalid', 'true');
    expect(days).toHaveAccessibleDescription(/whole or half day/);
    await user.clear(days);
    await user.type(days, '1{Enter}');
    await waitFor(() =>
      expect(world.posts).toContainEqual({
        name: 'sprint.setCapacity',
        input: { sprintId: 's2', userId: 'u2', daysOff: 1, focusFactor: 0.8 },
      }),
    );
  });
});

describe('numbers the server normalises', () => {
  it.each([
    ['Days off for Dana', '1.0', '1'],
    ['Focus factor for Dana', '0.50', '0.5'],
  ])('%s typed as %s settles after a save', async (label, typed, shown) => {
    const user = userEvent.setup();
    install(newWorld());
    renderBacklog();
    const panel = await planned();
    const input = within(panel).getByLabelText(label);
    await user.clear(input);
    await user.type(input, typed);
    const save = within(panel).getByRole('button', { name: 'Save capacity for Dana' });
    await user.click(save);
    await waitFor(() => expect(input).toHaveValue(Number(shown)));
    await waitFor(() => expect(save).toBeDisabled());
    expect(within(panel).queryByText(/Changed by someone else/)).toBeNull();
  });
});
