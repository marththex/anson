import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from '../../api/query.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { Announcer } from '../../components/Announcer.js';
import { CreateBoardForm } from './CreateBoardForm.js';
import { suggestKey, timeZoneList } from './boardForm.js';

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fail(code: string, status: number, extra: object = {}): Response {
  return fakeResponse({ error: { code, message: 'Failed', ...extra } }, status);
}

function setup(
  reply: () => Response = () => fakeResponse({ status: 'applied', value: { key: 'PT' } }, 201),
) {
  const calls: Call[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(reply());
  }) as typeof fetch;
  const client = createQueryClient({ retry: false });
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  const onCreated = jest.fn();
  render(
    <QueryClientProvider client={client}>
      <Announcer>
        <CreateBoardForm onCreated={onCreated} />
      </Announcer>
    </QueryClientProvider>,
  );
  const sent = (): unknown => {
    const call = calls.find((c) => c.url === '/api/boards');
    return call?.init?.body === undefined ? undefined : JSON.parse(call.init.body as string);
  };
  return { calls, invalidate, onCreated, sent };
}

describe('CreateBoardForm', () => {
  it('suggests a key from the name and sends the default board', async () => {
    const user = userEvent.setup();
    const { invalidate, onCreated, sent } = setup();
    await user.type(screen.getByLabelText('Board name'), 'Platform Team');
    expect(screen.getByLabelText('Board key')).toHaveValue('PT');
    await user.selectOptions(screen.getByLabelText('Time zone'), 'Europe/London');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('PT'));
    expect(sent()).toEqual({
      input: {
        name: 'Platform Team',
        key: 'PT',
        timezone: 'Europe/London',
        workingDays: [1, 2, 3, 4, 5],
        sprintLengthDays: 14,
        sprintStartDow: 1,
        columns: [
          { name: 'To Do', statusGroup: 'todo' },
          { name: 'In Progress', statusGroup: 'in_progress', wipLimit: 5 },
          { name: 'Review', statusGroup: 'review', wipLimit: 3 },
          { name: 'Done', statusGroup: 'done' },
        ],
        autonomyMode: 'autopilot',
      },
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['boards'] });
  });

  it('keeps a key the person typed when the name changes, and upper-cases it', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText('Board key'), 'ab-c9!');
    expect(screen.getByLabelText('Board key')).toHaveValue('ABC9');
    await user.type(screen.getByLabelText('Board name'), 'Something else');
    expect(screen.getByLabelText('Board key')).toHaveValue('ABC9');
  });

  it('offers the sprint lengths and a zone list without denied names', () => {
    setup();
    const lengths = within(screen.getByLabelText('Sprint length')).getAllByRole('option');
    expect(lengths.map((o) => o.getAttribute('value'))).toEqual(['7', '14', '21', '28']);
    expect(screen.getByLabelText('Sprint length')).toHaveValue('14');
    const zones = timeZoneList();
    expect(zones).toContain('UTC');
    expect(zones).not.toContain('CET');
    expect(zones).not.toContain('EST');
  });

  it('shows errors tied to fields and focuses the first invalid one', async () => {
    const user = userEvent.setup();
    const { calls } = setup();
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    const name = screen.getByLabelText('Board name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(/Enter a board name/);
    expect(screen.getByLabelText('Board key')).toHaveAccessibleDescription(
      /2 to 6 capital letters.*2 to 6 capital letters/,
    );
    expect(calls).toHaveLength(0);
  });

  it('checks working days, WIP limits and the To Do and Done columns', async () => {
    const user = userEvent.setup();
    const { calls } = setup();
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      await user.click(screen.getByRole('checkbox', { name: day }));
    }
    await user.clear(screen.getByLabelText('Column 2 WIP limit (optional)'));
    await user.type(screen.getByLabelText('Column 2 WIP limit (optional)'), '0');
    await user.clear(screen.getByLabelText('Column 3 WIP limit (optional)'));
    await user.type(screen.getByLabelText('Column 3 WIP limit (optional)'), '1000');
    await user.selectOptions(screen.getByLabelText('Column 4 status group'), 'parking_lot');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    const monday = screen.getByRole('checkbox', { name: 'Monday' });
    await waitFor(() => expect(monday).toHaveFocus());
    expect(monday).toHaveAccessibleDescription('Choose at least one working day.');
    expect(screen.getByLabelText('Column 2 WIP limit (optional)')).toBeInvalid();
    expect(screen.getByLabelText('Column 3 WIP limit (optional)')).toBeInvalid();
    expect(screen.getByRole('group', { name: 'Columns' })).toHaveAccessibleDescription(
      /Add at least one Done column/,
    );
    expect(calls).toHaveLength(0);
  });

  it('focuses the columns control when the column rules fail', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    await user.selectOptions(screen.getByLabelText('Column 1 status group'), 'in_progress');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    const add = screen.getByRole('button', { name: 'Add column' });
    await waitFor(() => expect(add).toHaveFocus());
    expect(screen.getByRole('group', { name: 'Columns' })).toHaveAccessibleDescription(
      /Add at least one To Do column/,
    );
  });

  it('adds, moves and removes columns and sends their order, groups and limits', async () => {
    const user = userEvent.setup();
    const { sent, onCreated } = setup();
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Add column' }));
    await user.type(screen.getByLabelText('Column 5 name'), 'Parked');
    await user.selectOptions(screen.getByLabelText('Column 5 status group'), 'parking_lot');
    await user.type(screen.getByLabelText('Column 5 WIP limit (optional)'), '9');
    await user.click(screen.getByRole('button', { name: 'Move up: Parked' }));
    await user.click(screen.getByRole('button', { name: 'Remove: Review' }));
    expect(screen.getByRole('button', { name: 'Move up: To Do' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const input = (sent() as { input: { columns: unknown[] } }).input;
    expect(input.columns).toEqual([
      { name: 'To Do', statusGroup: 'todo' },
      { name: 'In Progress', statusGroup: 'in_progress', wipLimit: 5 },
      { name: 'Parked', statusGroup: 'parking_lot', wipLimit: 9 },
      { name: 'Done', statusGroup: 'done' },
    ]);
  });

  it('sends the chosen autonomy mode, sprint length and start day', async () => {
    const user = userEvent.setup();
    const { sent, onCreated } = setup();
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    expect(screen.getByRole('radio', { name: /Autopilot/ })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: /Supervised/ }));
    await user.selectOptions(screen.getByLabelText('Sprint length'), '28');
    await user.selectOptions(screen.getByLabelText('Sprint start day'), '3');
    await user.click(screen.getByRole('checkbox', { name: 'Saturday' }));
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(sent()).toMatchObject({
      input: {
        autonomyMode: 'supervised',
        sprintLengthDays: 28,
        sprintStartDow: 3,
        workingDays: [1, 2, 3, 4, 5, 6],
      },
    });
  });

  it('shows the key_taken message on the key field', async () => {
    const user = userEvent.setup();
    const { onCreated } = setup(() => fail('key_taken', 409));
    await user.type(screen.getByLabelText('Board name'), 'Platform Team');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    const key = screen.getByLabelText('Board key');
    await waitFor(() => expect(key).toHaveFocus());
    expect(key).toBeInvalid();
    expect(key).toHaveAccessibleDescription(/already used by another board/);
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Create board' })).toBeEnabled();
  });

  it('maps server field errors to the right fields', async () => {
    const user = userEvent.setup();
    setup(() =>
      fail('validation_failed', 422, {
        fields: [
          { path: 'columns.1.wipLimit', message: 'Too big' },
          { path: 'timezone', message: 'must be a valid IANA time zone' },
        ],
      }),
    );
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    const wip = screen.getByLabelText('Column 2 WIP limit (optional)');
    await waitFor(() => expect(wip).toHaveFocus());
    expect(wip).toHaveAccessibleDescription('Column 2: too big.');
    expect(screen.getByLabelText('Time zone')).toHaveAccessibleDescription(
      /Time zone: must be a valid IANA time zone/,
    );
  });

  it('shows a general message for other failures', async () => {
    const user = userEvent.setup();
    setup(() => fail('internal', 500));
    await user.type(screen.getByLabelText('Board name'), 'Ops');
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    expect(await screen.findByText('Could not create the board. Try again.')).toBeInTheDocument();
  });
});

describe('columns editor focus', () => {
  afterEach(() => jest.useRealTimers());

  /** Lets the 2 s Announcer batch flush without waiting. */
  const flushAnnouncer = (): void => {
    act(() => {
      jest.advanceTimersByTime(2100);
    });
  };

  it('keeps focus on the moved column button and announces the move', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    setup();
    await user.click(screen.getByRole('button', { name: 'Move down: To Do' }));
    expect(screen.getByRole('button', { name: 'Move down: To Do' })).toHaveFocus();
    flushAnnouncer();
    expect(screen.getByText('To Do moved to position 2 of 4')).toBeInTheDocument();
  });

  it('moves focus to the sibling button when the pressed one becomes disabled', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('button', { name: 'Move up: In Progress' }));
    expect(screen.getByRole('button', { name: 'Move up: In Progress' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move down: In Progress' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Move down: Review' }));
    expect(screen.getByRole('button', { name: 'Move down: Review' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move up: Review' })).toHaveFocus();
  });

  it('focuses the next Remove button after a remove, then the previous, then Add column', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    setup();
    await user.click(screen.getByRole('button', { name: 'Add column' }));
    await user.click(screen.getByRole('button', { name: 'Remove: In Progress' }));
    expect(screen.getByRole('button', { name: 'Remove: Review' })).toHaveFocus();
    flushAnnouncer();
    expect(screen.getByText('In Progress removed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove: Column 4' }));
    expect(screen.getByRole('button', { name: 'Remove: Done' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Remove: Review' }));
    expect(screen.getByRole('button', { name: 'Add column' })).toHaveFocus();
  });
});

describe('double submit', () => {
  it('sends one request and stays busy until the page moves on', async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    globalThis.fetch = () => {
      posts += 1;
      return pending;
    };
    const onCreated = jest.fn();
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <CreateBoardForm onCreated={onCreated} />
        </Announcer>
      </QueryClientProvider>,
    );
    await user.type(screen.getByLabelText('Board name'), 'Ops{Enter}{Enter}');
    expect(posts).toBe(1);
    release(fakeResponse({ status: 'applied', value: { key: 'OPS' } }, 201));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('OPS'));
    expect(screen.getByRole('button', { name: 'Creating board' })).toBeDisabled();
    await user.type(screen.getByLabelText('Board name'), '{Enter}');
    expect(posts).toBe(1);
  });
});

describe('suggestKey', () => {
  it('uses initials for several words and a prefix for one', () => {
    expect(suggestKey('Platform Team')).toBe('PT');
    expect(suggestKey('Anson')).toBe('ANSO');
    expect(suggestKey('  ')).toBe('');
    expect(suggestKey('2 fast')).toBe('');
  });
});
