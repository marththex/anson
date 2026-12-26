import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ID,
  column,
  failure,
  makeKit,
  pushLiveUpdate,
  renderSettings,
  restoreEventSource,
} from './settingsTestKit.js';
import type { Kit } from './settingsTestKit.js';

afterEach(() => {
  restoreEventSource();
  jest.useRealTimers();
});

const posted = (kit: Kit, name: string): Array<Record<string, unknown>> =>
  kit.posts.filter((p) => p.name === name).map((p) => p.body);

describe('Board settings tabs', () => {
  it('shows Board, Members, Autonomy and Anson memory to a Member, Account always, Users to Admins only', async () => {
    renderSettings(makeKit({ role: 'member' }));
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Board', 'Members', 'Autonomy', 'Anson memory', 'Account']);
    expect(within(nav).getByRole('link', { name: 'Account' })).toHaveAttribute(
      'href',
      '/settings/account',
    );
  });

  it('adds the Users link for an Admin', async () => {
    renderSettings(makeKit({ admin: true }));
    expect(await screen.findByRole('link', { name: 'Users' })).toHaveAttribute(
      'href',
      '/settings/users',
    );
  });

  it('redirects /settings to the Board tab', async () => {
    renderSettings(makeKit(), '/b/ANS/settings');
    expect(await screen.findByRole('heading', { name: 'Board', level: 2 })).toBeInTheDocument();
    expect(screen.getByLabelText('location')).toHaveTextContent('/b/ANS/settings/board');
  });
});

describe('Board tab role gating', () => {
  it.each(['member', 'viewer'] as const)('is read-only for a %s', async (role) => {
    renderSettings(makeKit({ role }));
    expect(await screen.findByText('Only an Owner can change these settings.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save board settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archive board' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add column' })).not.toBeInTheDocument();
    expect(screen.getByText('Europe/London')).toBeInTheDocument();
    expect(screen.getByText('In Progress (In Progress, WIP limit 5)')).toBeInTheDocument();
  });

  it('is editable for an Owner, with the key read-only', async () => {
    renderSettings(makeKit());
    const key = await screen.findByLabelText('Board key');
    expect(key).toHaveAttribute('readonly');
    expect(key).toHaveValue('ANS');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/London');
    expect(screen.getByLabelText('Sprint length')).toHaveValue('14');
    expect(screen.getByLabelText('Sprint start day')).toHaveValue('1');
    expect(screen.getByRole('checkbox', { name: 'Monday' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Saturday' })).not.toBeChecked();
  });

  it('turns read-only when the board is archived, and offers Restore to Admins only', async () => {
    const kit = makeKit({ admin: true });
    kit.board.archived = true;
    renderSettings(kit);
    expect(await screen.findByText(/This board is archived and read-only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save board settings' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restore board' }));
    await waitFor(() => expect(posted(kit, 'board.restore')).toEqual([{ expectedVersion: 3 }]));
    expect(await screen.findByRole('button', { name: 'Archive board' })).toBeInTheDocument();
  });

  it('tells an Owner who is not an Admin that only an Admin can restore', async () => {
    const kit = makeKit();
    kit.board.archived = true;
    renderSettings(kit);
    expect(
      await screen.findByText('Only an Admin can restore an archived board.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore board' })).not.toBeInTheDocument();
  });
});

describe('Board tab save', () => {
  it('sends only the changed fields with the board version', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const name = await screen.findByLabelText('Board name');
    expect(screen.getByRole('button', { name: 'Save board settings' })).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'Platform');
    await user.click(screen.getByRole('checkbox', { name: 'Friday' }));
    await user.selectOptions(screen.getByLabelText('Sprint length'), '21');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    await waitFor(() =>
      expect(posted(kit, 'board.update')).toEqual([
        { expectedVersion: 3, name: 'Platform', workingDays: [1, 2, 3, 4], sprintLengthDays: 21 },
      ]),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save board settings' })).toBeDisabled(),
    );
    // The saved values stay, and a second edit builds on the new version.
    expect(screen.getByLabelText('Board name')).toHaveValue('Platform');
    await user.selectOptions(screen.getByLabelText('Sprint start day'), '3');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    await waitFor(() => expect(posted(kit, 'board.update')).toHaveLength(2));
    expect(posted(kit, 'board.update')[1]).toEqual({ expectedVersion: 4, sprintStartDow: 3 });
  });

  it('blocks an empty name and no working days without calling the server', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const name = await screen.findByLabelText('Board name');
    await user.clear(name);
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      await user.click(screen.getByRole('checkbox', { name: day }));
    }
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    expect(await screen.findByLabelText('Board name')).toHaveAccessibleDescription(
      'Enter a board name of up to 100 characters.',
    );
    expect(screen.getByRole('checkbox', { name: 'Monday' })).toHaveAccessibleDescription(
      'Choose at least one working day.',
    );
    expect(posted(kit, 'board.update')).toEqual([]);
    await waitFor(() => expect(screen.getByLabelText('Board name')).toHaveFocus());
  });

  it('shows a version conflict and loads the latest settings', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const name = await screen.findByLabelText('Board name');
    // Someone else renames the board first; the view stays stale until it is refetched.
    kit.override = (post) => {
      if (post.name !== 'board.update') return undefined;
      kit.override = undefined;
      kit.board.name = 'Renamed elsewhere';
      kit.board.version = 4;
      return failure('version_conflict', 409, 'Version conflict.', { current: { version: 4 } });
    };
    await user.clear(name);
    await user.type(name, 'Mine');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    expect(
      await screen.findByText(/Someone else changed this while you were editing/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load latest settings' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Board name')).toHaveValue('Renamed elsewhere'),
    );
    expect(screen.queryByText(/Someone else changed this/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Board name'), '!');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    await waitFor(() => expect(posted(kit, 'board.update')).toHaveLength(2));
    expect(posted(kit, 'board.update')[1]).toMatchObject({ expectedVersion: 4 });
  });

  it('maps a server field error to the field', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.name === 'board.update'
        ? failure('validation_failed', 422, 'No', {
            fields: [{ path: 'timezone', message: 'must be a valid IANA time zone' }],
          })
        : undefined;
    renderSettings(kit);
    await user.selectOptions(await screen.findByLabelText('Time zone'), 'UTC');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    expect(await screen.findByLabelText('Time zone')).toHaveAccessibleDescription(
      /Time zone: must be a valid IANA time zone\./,
    );
  });

  it('shows a plain message when the server forbids the change', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) => (post.name === 'board.update' ? failure('forbidden', 403) : undefined);
    renderSettings(kit);
    await user.type(await screen.findByLabelText('Board name'), 'x');
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    expect(await screen.findByText('Only an Owner can change this.')).toBeInTheDocument();
  });
});

describe('columns editor', () => {
  it('renames a column and clears its WIP limit with the column version', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const name = await screen.findByLabelText('Column 2 name');
    expect(screen.getByRole('button', { name: 'Save: In Progress' })).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'Doing');
    await user.clear(screen.getByLabelText('Column 2 WIP limit (optional)'));
    await user.click(screen.getByRole('button', { name: 'Save: In Progress' }));
    await waitFor(() =>
      expect(posted(kit, 'column.update')).toEqual([
        { columnId: ID.c2, expectedVersion: 1, name: 'Doing', wipLimit: null },
      ]),
    );
    await waitFor(() => expect(screen.getByLabelText('Column 2 name')).toHaveValue('Doing'));
    expect(screen.getByRole('button', { name: 'Save: Doing' })).toBeDisabled();
  });

  it('sets a WIP limit and rejects a bad one before calling the server', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const wip = await screen.findByLabelText('Column 1 WIP limit (optional)');
    await user.type(wip, '0');
    await user.click(screen.getByRole('button', { name: 'Save: To Do' }));
    expect(
      await screen.findByText('The WIP limit must be a whole number from 1 to 999, or empty.'),
    ).toBeInTheDocument();
    expect(posted(kit, 'column.update')).toEqual([]);
    await user.clear(wip);
    await user.type(wip, '4');
    await user.click(screen.getByRole('button', { name: 'Save: To Do' }));
    await waitFor(() =>
      expect(posted(kit, 'column.update')).toEqual([
        { columnId: ID.c1, expectedVersion: 1, wipLimit: 4 },
      ]),
    );
  });

  it('shows a column conflict, drops the edit and shows the latest column', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) => {
      if (post.name !== 'column.update') return undefined;
      kit.override = undefined;
      const c = kit.columns[0];
      if (c) Object.assign(c, { name: 'Backlog', version: 2 });
      return failure('version_conflict', 409);
    };
    renderSettings(kit);
    const name = await screen.findByLabelText('Column 1 name');
    await user.clear(name);
    await user.type(name, 'Mine');
    await user.click(screen.getByRole('button', { name: 'Save: To Do' }));
    expect(await screen.findByText(/This column was changed by someone else/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Column 1 name')).toHaveValue('Backlog'));
  });

  it('moves a column, keeps focus on the pressed button and announces it', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    const kit = makeKit();
    renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Move down: To Do' }));
    await waitFor(() =>
      expect(posted(kit, 'column.reorder')).toEqual([
        { columnId: ID.c1, expectedVersion: 1, position: 1 },
      ]),
    );
    await waitFor(() => expect(screen.getByLabelText('Column 2 name')).toHaveValue('To Do'));
    expect(screen.getByRole('button', { name: 'Move down: To Do' })).toHaveFocus();
    act(() => {
      jest.advanceTimersByTime(2100);
    });
    expect(screen.getByText('To Do moved to position 2 of 3')).toBeInTheDocument();
  });

  it('moves focus to the sibling button when the pressed one becomes disabled', async () => {
    const user = userEvent.setup();
    renderSettings(makeKit());
    await user.click(await screen.findByRole('button', { name: 'Move up: In Progress' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Move up: In Progress' })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: 'Move down: In Progress' })).toHaveFocus();
  });

  it('archives a column with a move-to column and focuses the next Archive button', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.columns.splice(2, 0, column(ID.c4, 'Review', 'review'));
    renderSettings(kit);
    const opener = await screen.findByRole('button', { name: 'Archive: To Do' });
    await user.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Archive To Do?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const target = within(dialog).getByLabelText('Move cards to');
    // Same status group first, else the next column.
    expect(target).toHaveValue(ID.c2);
    await user.selectOptions(target, ID.c3);
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    await waitFor(() =>
      expect(posted(kit, 'column.archive')).toEqual([
        { columnId: ID.c1, expectedVersion: 1, moveItemsTo: ID.c3 },
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive To Do?' })).not.toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('Column 4 name')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Archive: In Progress' })).toHaveFocus(),
    );
  });

  it('returns focus to the Archive button when the dialog is cancelled', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const opener = await screen.findByRole('button', { name: 'Archive: In Progress' });
    await user.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Archive In Progress?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(posted(kit, 'column.archive')).toEqual([]);
  });

  it('shows the server reason inside the dialog when a column cannot be archived', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.name === 'column.archive'
        ? failure('invalid_state', 409, 'A board needs at least one Done column.')
        : undefined;
    renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive: Done' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive Done?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    expect(
      await within(dialog).findByText('A board needs at least one Done column.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Column 3 name')).toBeInTheDocument();
  });

  it('adds a column at the end', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    await user.type(await screen.findByLabelText('New column name'), 'Review');
    await user.selectOptions(screen.getByLabelText('New column status group'), 'review');
    await user.type(screen.getByLabelText('New column WIP limit (optional)'), '3');
    await user.click(screen.getByRole('button', { name: 'Add column' }));
    await waitFor(() =>
      expect(posted(kit, 'column.create')).toEqual([
        { name: 'Review', statusGroup: 'review', position: 3, wipLimit: 3 },
      ]),
    );
    expect(await screen.findByLabelText('Column 4 name')).toHaveValue('Review');
    expect(screen.getByLabelText('New column name')).toHaveValue('');
  });

  it('refuses an empty new column name without calling the server', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Add column' }));
    expect(await screen.findByText('Enter a name of up to 60 characters.')).toBeInTheDocument();
    expect(posted(kit, 'column.create')).toEqual([]);
  });

  it('disables Archive when only two columns are left', async () => {
    const kit = makeKit();
    kit.columns = [column(ID.c1, 'To Do', 'todo'), column(ID.c3, 'Done', 'done')];
    renderSettings(kit);
    expect(await screen.findByRole('button', { name: 'Archive: To Do' })).toBeDisabled();
  });
});

describe('archive board', () => {
  it('asks first, returns focus on cancel, and sends the version on confirm', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const opener = await screen.findByRole('button', { name: 'Archive board' });
    await user.click(opener);
    let dialog = await screen.findByRole('dialog', { name: 'Archive Anson?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(posted(kit, 'board.archive')).toEqual([]);

    await user.click(opener);
    dialog = await screen.findByRole('dialog', { name: 'Archive Anson?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive board' }));
    await waitFor(() => expect(posted(kit, 'board.archive')).toEqual([{ expectedVersion: 3 }]));
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('shows why an archive failed', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.name === 'board.archive' ? failure('version_conflict', 409) : undefined;
    renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive board' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive Anson?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive board' }));
    expect(
      await screen.findByText(/Someone else changed this while you were editing/),
    ).toBeInTheDocument();
  });
});

describe('archive dialog uses live data (M1)', () => {
  it('sends the new version and shows the new name after another Owner changed the column', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const client = renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    await screen.findByRole('dialog', { name: 'Archive To Do?' });
    Object.assign(kit.columns[0] ?? {}, { name: 'Backlog', version: 2 });
    await pushLiveUpdate(client);
    const dialog = await screen.findByRole('dialog', { name: 'Archive Backlog?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    await waitFor(() =>
      expect(posted(kit, 'column.archive')).toEqual([
        { columnId: ID.c1, expectedVersion: 2, moveItemsTo: ID.c2 },
      ]),
    );
  });

  it('retries with the fresh version after a version conflict', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    kit.override = (post) => {
      if (post.name !== 'column.archive') return undefined;
      kit.override = undefined;
      Object.assign(kit.columns[0] ?? {}, { version: 5 });
      return failure('version_conflict', 409);
    };
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive To Do?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    expect(
      await within(dialog).findByText(/This column was changed by someone else/),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Column 1 name')).toBeInTheDocument());
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    await waitFor(() => expect(posted(kit, 'column.archive')).toHaveLength(2));
    expect(posted(kit, 'column.archive')[1]).toMatchObject({ expectedVersion: 5 });
  });

  it('resets a move-to column that was archived elsewhere, and says so', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const client = renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive To Do?' });
    await user.selectOptions(within(dialog).getByLabelText('Move cards to'), ID.c3);
    kit.columns = kit.columns.filter((c) => c.id !== ID.c3);
    await pushLiveUpdate(client);
    expect(
      await within(dialog).findByText(/The column you chose was archived elsewhere/),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Move cards to')).toHaveValue(ID.c2);
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    await waitFor(() =>
      expect(posted(kit, 'column.archive')).toEqual([
        { columnId: ID.c1, expectedVersion: 1, moveItemsTo: ID.c2 },
      ]),
    );
  });

  it('closes the dialog with a notice when the column is gone', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const client = renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    await screen.findByRole('dialog', { name: 'Archive To Do?' });
    kit.columns = kit.columns.filter((c) => c.id !== ID.c1);
    await pushLiveUpdate(client);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText(/archived or removed elsewhere/)).toBeInTheDocument();
  });

  it('closes the dialog with a notice when archiving fails because someone else archived the column', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    kit.override = (post) => {
      if (post.name !== 'column.archive') return undefined;
      kit.columns = kit.columns.filter((c) => c.id !== ID.c1);
      return failure('not_found', 404);
    };
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive To Do?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText(/archived or removed elsewhere/)).toBeInTheDocument();
  });

  it('gives an archive validation error its own text', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.name === 'column.archive' ? failure('validation_failed', 422) : undefined;
    renderSettings(kit);
    await user.click(await screen.findByRole('button', { name: 'Archive: To Do' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive To Do?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive column' }));
    expect(
      await within(dialog).findByText('The column to move cards to is not valid. Choose another.'),
    ).toBeInTheDocument();
  });
});

describe('live updates while editing (L7)', () => {
  it('keeps unsaved board edits and saves against the old version', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const client = renderSettings(kit);
    const name = await screen.findByLabelText('Board name');
    await user.clear(name);
    await user.type(name, 'Mine');
    Object.assign(kit.board, { name: 'Theirs', version: 4 });
    await pushLiveUpdate(client);
    expect(screen.getByLabelText('Board name')).toHaveValue('Mine');
    kit.override = (post) =>
      post.name === 'board.update' ? failure('version_conflict', 409) : undefined;
    await user.click(screen.getByRole('button', { name: 'Save board settings' }));
    expect(
      await screen.findByText(/Someone else changed this while you were editing/),
    ).toBeInTheDocument();
    expect(posted(kit, 'board.update')[0]).toMatchObject({ expectedVersion: 3 });
  });

  it('adopts a live change while the form has no edits', async () => {
    const kit = makeKit();
    const client = renderSettings(kit);
    await screen.findByLabelText('Board name');
    Object.assign(kit.board, { name: 'Theirs', version: 4 });
    await pushLiveUpdate(client);
    await waitFor(() => expect(screen.getByLabelText('Board name')).toHaveValue('Theirs'));
  });

  it('keeps an unsaved column edit and saves against the version it started from', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const client = renderSettings(kit);
    const name = await screen.findByLabelText('Column 1 name');
    await user.clear(name);
    await user.type(name, 'Mine');
    Object.assign(kit.columns[0] ?? {}, { name: 'Theirs', version: 2 });
    await pushLiveUpdate(client);
    expect(screen.getByLabelText('Column 1 name')).toHaveValue('Mine');
    kit.override = (post) =>
      post.name === 'column.update' ? failure('version_conflict', 409) : undefined;
    await user.click(await screen.findByRole('button', { name: 'Save: Theirs' }));
    await waitFor(() => expect(posted(kit, 'column.update')).toHaveLength(1));
    expect(posted(kit, 'column.update')[0]).toMatchObject({ expectedVersion: 1 });
    await waitFor(() => expect(screen.getByLabelText('Column 1 name')).toHaveValue('Theirs'));
  });
});

describe('form details', () => {
  it('says sprint changes apply to sprints planned later', async () => {
    renderSettings(makeKit());
    expect(await screen.findByLabelText('Sprint length')).toHaveAccessibleDescription(
      /Applies to sprints you plan later/,
    );
    expect(screen.getByLabelText('Sprint start day')).toHaveAccessibleDescription(
      /running sprints keep their dates/,
    );
  });

  it('saves a column row with Enter and links a WIP error to its field', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit);
    const wip = await screen.findByLabelText('Column 1 WIP limit (optional)');
    await user.type(wip, 'x{Enter}');
    expect(posted(kit, 'column.update')).toEqual([]);
    expect(wip).toHaveAccessibleDescription(
      'The WIP limit must be a whole number from 1 to 999, or empty.',
    );
    expect(wip).toHaveAttribute('aria-invalid', 'true');
    await user.clear(wip);
    await user.type(wip, '6{Enter}');
    await waitFor(() =>
      expect(posted(kit, 'column.update')).toEqual([
        { columnId: ID.c1, expectedVersion: 1, wipLimit: 6 },
      ]),
    );
  });
});
