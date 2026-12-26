import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AUTOPILOT_PRESET, SUPERVISED_PRESET } from '../../../shared/autonomy.js';
import { makeFake, SUGGESTION_ID, wireFake } from './autonomyTestKit.js';
import type { AutonomyFake } from './autonomyTestKit.js';
import { ACTION_ROWS } from './autonomyTypes.js';
import { failure, makeKit, renderSettings, restoreEventSource } from './settingsTestKit.js';
import type { Kit } from './settingsTestKit.js';

afterEach(() => restoreEventSource());

const PATH = '/b/ANS/settings/autonomy';

function open(
  role: Kit['role'] = 'owner',
  fakeExtra: Partial<AutonomyFake> = {},
): { kit: Kit; fake: AutonomyFake } {
  const kit = makeKit({ role });
  const fake = makeFake(fakeExtra);
  wireFake(kit, fake);
  renderSettings(kit, PATH);
  return { kit, fake };
}

const posted = (kit: Kit, name: string): Array<Record<string, unknown>> =>
  kit.posts.filter((p) => p.name === name).map((p) => p.body);

const levelSelect = (label: string): HTMLElement =>
  screen.getByRole('combobox', { name: new RegExp(`^${label} Level$`) });

describe('Autonomy tab, Owner', () => {
  it('shows the mode, a labelled table with one native select per action type', async () => {
    open();
    expect(await screen.findByRole('radio', { name: /^Autopilot/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /^Supervised/ })).not.toBeChecked();
    const table = screen.getByRole('table', { name: /Level for each kind of change/ });
    expect(within(table).getAllByRole('combobox')).toHaveLength(ACTION_ROWS.length);
    expect(levelSelect('Draft a story')).toHaveValue('ask');
    expect(levelSelect('Create a task')).toHaveValue('auto');
    expect(levelSelect('Start a sprint')).toHaveValue('ask');
    expect(screen.queryByText(/\(custom\)/)).not.toBeInTheDocument();
  });

  it('offers only Ask first and Never for remember, and all three elsewhere', async () => {
    open();
    const remember = await screen.findByRole('combobox', { name: /^Remember or forget a note/ });
    expect(
      within(remember)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Ask first (Anson proposes)', 'Never (Anson may not)']);
    expect(
      within(levelSelect('Comment'))
        .getAllByRole('option')
        .map((o) => (o as HTMLOptionElement).value),
    ).toEqual(['auto', 'ask', 'never']);
  });

  it('rewrites the whole table when a preset is chosen', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    await user.click(await screen.findByRole('radio', { name: /^Supervised/ }));
    await waitFor(() => expect(posted(kit, 'autonomy.setMode')).toEqual([{ mode: 'supervised' }]));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Supervised/ })).toBeChecked());
    for (const row of ACTION_ROWS) {
      const expected = SUPERVISED_PRESET[row.type];
      expect(
        screen.getByRole('combobox', { name: new RegExp(`^${row.label} Level$`) }),
      ).toHaveValue(expected);
    }
    await user.click(screen.getByRole('radio', { name: /^Autopilot/ }));
    await waitFor(() =>
      expect(levelSelect('Create a task')).toHaveValue(AUTOPILOT_PRESET.create_task),
    );
  });

  it('marks the mode custom after a single-cell edit, and Reset restores the preset', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    await user.selectOptions(
      await screen.findByRole('combobox', { name: /^Comment Level$/ }),
      'never',
    );
    await waitFor(() =>
      expect(posted(kit, 'autonomy.setLevel')).toEqual([{ actionType: 'comment', level: 'never' }]),
    );
    expect(await screen.findByRole('radio', { name: 'Autopilot (custom)' })).toBeChecked();
    expect(levelSelect('Comment')).toHaveValue('never');
    await user.click(screen.getByRole('button', { name: 'Reset to Autopilot' }));
    await waitFor(() => expect(posted(kit, 'autonomy.setMode')).toEqual([{ mode: 'autopilot' }]));
    expect(await screen.findByRole('radio', { name: 'Autopilot' })).toBeChecked();
    expect(levelSelect('Comment')).toHaveValue('auto');
    expect(screen.queryByRole('button', { name: /^Reset to/ })).not.toBeInTheDocument();
  });

  it('says in plain words when a level could not be changed, and keeps the old level', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    const original = kit.override;
    kit.override = (post) =>
      post.name === 'autonomy.setLevel' ? failure('forbidden', 403) : original?.(post);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: /^Comment Level$/ }),
      'never',
    );
    expect(await screen.findByText('Only an Owner can change this.')).toBeInTheDocument();
    expect(levelSelect('Comment')).toHaveValue('auto');
  });

  it('shows the pause state and pauses and resumes', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    expect(await screen.findByText('Anson is active.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pause Anson' }));
    expect(await screen.findByText(/Anson is paused/)).toBeInTheDocument();
    expect(posted(kit, 'anson.pause')).toHaveLength(1);
    await user.click(await screen.findByRole('button', { name: 'Resume Anson' }));
    expect(await screen.findByText('Anson is active.')).toBeInTheDocument();
    expect(posted(kit, 'anson.resume')).toHaveLength(1);
  });

  it('shows warm-up progress and the earned-autonomy explanation', async () => {
    open('owner');
    expect(await screen.findByText(/Accepted story drafts so far: 7/)).toBeInTheDocument();
    expect(screen.getByText(/not measured yet/)).toBeInTheDocument();
    expect(screen.getByText(/Warm-up over: no\./)).toBeInTheDocument();
    expect(
      screen.getByText(/Until it is, Anson asks before it creates a story/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /If you set that level back to Ask first and no suggestion is open, Anson may suggest it again at the next decision that qualifies\. If you set a level to Ask first or Never while a suggestion for it is open, or dismiss that suggestion, Anson waits 30 days before suggesting that action again\./,
      ),
    ).toBeInTheDocument();
  });

  function withWarmup(
    patch: Partial<AutonomyFake['view']['warmup']>,
    draft: 'auto' | 'ask' | 'never',
  ): void {
    const fake = makeFake();
    fake.view.matrix.draft_story = draft;
    fake.view.warmup = { ...fake.view.warmup, ...patch };
    const kit = makeKit();
    wireFake(kit, fake);
    renderSettings(kit, PATH);
  }

  it('shows a cleared warm-up with its median and the current Draft a story level', async () => {
    withWarmup(
      { done: true, applies: false, acceptedDrafts: 31, medianEditRatio: 0.083333 },
      'auto',
    );
    expect(
      await screen.findByText(
        'Warm-up is over. Draft a story is Auto, so Anson creates stories without asking.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/latest 20 accepted drafts: 8\.3%/)).toBeInTheDocument();
    expect(screen.getByText(/Warm-up over: yes\./)).toBeInTheDocument();
  });

  it('does not say Anson drafts freely when warm-up is over but Draft a story is Ask first', async () => {
    withWarmup({ done: true, applies: false, acceptedDrafts: 3 }, 'ask');
    expect(
      await screen.findByText(
        'Warm-up is over. Draft a story is set to Ask first, so Anson still proposes stories.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/so Anson creates stories without asking/)).not.toBeInTheDocument();
  });

  it('says warm-up changes nothing while Draft a story is Never', async () => {
    withWarmup({ applies: false }, 'never');
    expect(
      await screen.findByText(/it changes nothing now: Draft a story is set to Never/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Until it is, Anson asks/)).not.toBeInTheDocument();
  });

  it('says so when warm-up is over and Draft a story is Never', async () => {
    withWarmup({ done: true, applies: false }, 'never');
    expect(
      await screen.findByText(
        'Warm-up is over. Draft a story is set to Never, so Anson may not create stories.',
      ),
    ).toBeInTheDocument();
  });
});

describe('Autonomy tab, keyboard focus', () => {
  it('never disables the select that has focus: it stays focused while its write runs', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    const select = await screen.findByRole('combobox', { name: /^Comment Level$/ });
    await user.selectOptions(select, 'never');
    await waitFor(() => expect(posted(kit, 'autonomy.setLevel')).toHaveLength(1));
    expect(select).not.toBeDisabled();
    expect(select).toHaveFocus();
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Autopilot (custom)' })).toBeChecked(),
    );
    expect(select).not.toBeDisabled();
    expect(select).toHaveFocus();
  });

  it('keeps focus on the radio after choosing a mode with the keyboard', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    const radio = await screen.findByRole('radio', { name: /^Supervised/ });
    radio.focus();
    await user.keyboard(' ');
    await waitFor(() => expect(posted(kit, 'autonomy.setMode')).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Supervised/ })).toBeChecked());
    expect(screen.getByRole('radio', { name: /^Supervised/ })).toHaveFocus();
  });

  it('moves focus to the Suggestions heading when a decided suggestion disappears', async () => {
    const user = userEvent.setup();
    const { kit } = open('owner', {
      suggestions: [
        {
          id: SUGGESTION_ID,
          actionType: 'edit_text',
          stats: { window: 50, approved: 49, rate: 0.98 },
          status: 'open',
        },
      ],
    });
    const accept = await screen.findByRole('button', { name: 'Accept suggestion: edit text' });
    accept.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(posted(kit, 'suggestion.decide')).toHaveLength(1));
    await screen.findByText(/No suggestions right now/);
    expect(screen.getByRole('heading', { name: 'Suggestions' })).toHaveFocus();
  });

  it('keeps focus on Dismiss while it is busy and ignores a second click', async () => {
    const user = userEvent.setup();
    const { kit } = open('owner', {
      suggestions: [
        {
          id: SUGGESTION_ID,
          actionType: 'edit_text',
          stats: { window: 50, approved: 49, rate: 0.98 },
          status: 'open',
        },
      ],
    });
    const dismiss = await screen.findByRole('button', { name: 'Dismiss suggestion: edit text' });
    await user.click(dismiss);
    await user.click(dismiss);
    await screen.findByText(/No suggestions right now/);
    expect(posted(kit, 'suggestion.decide')).toHaveLength(1);
  });
});

describe('Autonomy tab, suggestions', () => {
  const suggestion = {
    id: SUGGESTION_ID,
    actionType: 'edit_text',
    stats: { window: 50, approved: 49, rate: 0.98 },
    status: 'open' as const,
  };

  it('accepts a suggestion, which sets the level to auto', async () => {
    const user = userEvent.setup();
    const { kit, fake } = open('owner', { suggestions: [{ ...suggestion }] });
    fake.view.matrix.edit_text = 'ask';
    expect(
      await screen.findByText(/You approved 49 of its last 50 proposals to edit text/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept suggestion: edit text' }));
    await waitFor(() =>
      expect(posted(kit, 'suggestion.decide')).toEqual([
        { suggestionId: SUGGESTION_ID, accept: true },
      ]),
    );
    expect(await screen.findByText(/No suggestions right now/)).toBeInTheDocument();
    expect(levelSelect('Edit text')).toHaveValue('auto');
  });

  it('dismisses a suggestion and leaves the level alone', async () => {
    const user = userEvent.setup();
    const { kit, fake } = open('owner', { suggestions: [{ ...suggestion }] });
    fake.view.matrix.edit_text = 'ask';
    await user.click(await screen.findByRole('button', { name: 'Dismiss suggestion: edit text' }));
    await waitFor(() =>
      expect(posted(kit, 'suggestion.decide')).toEqual([
        { suggestionId: SUGGESTION_ID, accept: false },
      ]),
    );
    expect(await screen.findByText(/No suggestions right now/)).toBeInTheDocument();
    expect(levelSelect('Edit text')).toHaveValue('ask');
  });
});

describe('Autonomy tab, budgets', () => {
  async function budgetFields(): Promise<{ run: HTMLElement; day: HTMLElement }> {
    return {
      run: await screen.findByRole('textbox', { name: 'Tokens per run' }),
      day: screen.getByRole('textbox', { name: 'Tokens per day' }),
    };
  }

  it('shows the budgets and saves new ones', async () => {
    const user = userEvent.setup();
    const { kit } = open();
    const { run, day } = await budgetFields();
    expect(run).toHaveValue('100000');
    expect(day).toHaveValue('2000000');
    await user.clear(run);
    await user.type(run, '50,000');
    await user.clear(day);
    await user.type(day, '1000000');
    await user.click(screen.getByRole('button', { name: 'Save budgets' }));
    await waitFor(() =>
      expect(posted(kit, 'budget.set')).toEqual([{ runTokens: 50000, dayTokens: 1000000 }]),
    );
    expect(await screen.findByText('Budgets saved.')).toBeInTheDocument();
  });

  it.each([
    ['run', '10', /budget for one run must be a whole number from 1,000 to 2,000,000/],
    ['run', 'lots', /budget for one run must be a whole number/],
    ['day', '5', /budget for one day must be a whole number from 10,000 to 200,000,000/],
  ] as const)('refuses a bad %s budget (%s) without sending it', async (which, value, message) => {
    const user = userEvent.setup();
    const { kit } = open();
    const fields = await budgetFields();
    const field = which === 'run' ? fields.run : fields.day;
    await user.clear(field);
    await user.type(field, value);
    await user.click(screen.getByRole('button', { name: 'Save budgets' }));
    expect(await screen.findAllByText(message)).not.toHaveLength(0);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(posted(kit, 'budget.set')).toHaveLength(0);
  });
});

describe('Autonomy tab, other roles', () => {
  it.each(['member', 'viewer'] as const)(
    'is read-only for a %s and never reads the Owner data',
    async (role) => {
      const { fake } = open(role);
      expect(await screen.findByText(/Only an Owner can change the mode/)).toBeInTheDocument();
      expect(await screen.findByText('Autopilot')).toBeInTheDocument();
      expect(screen.queryByText(/A Viewer cannot pause or resume Anson\./) !== null).toBe(
        role === 'viewer',
      );
      expect(screen.queryByText(/You can pause and resume Anson from the sidebar\./) !== null).toBe(
        role === 'member',
      );
      expect(screen.getByText('25%')).toBeInTheDocument();
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(fake.reads).toEqual([]);
    },
  );

  it('shows a plain message when the server refuses an Owner read', async () => {
    const kit = makeKit();
    const fake = makeFake();
    wireFake(kit, fake);
    const wired = kit.get;
    kit.get = (url) =>
      url === '/api/boards/ANS/autonomy' ? failure('forbidden', 403) : wired?.(url);
    renderSettings(kit, PATH);
    expect(
      await screen.findByText('Only an Owner can change the autonomy settings.'),
    ).toBeInTheDocument();
  });

  it('offers a Retry when the settings cannot be loaded', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    const fake = makeFake();
    wireFake(kit, fake);
    const wired = kit.get;
    let failing = true;
    kit.get = (url) =>
      url === '/api/boards/ANS/autonomy' && failing ? failure('internal', 500) : wired?.(url);
    renderSettings(kit, PATH);
    expect(await screen.findByText(/Could not load the autonomy settings/)).toBeInTheDocument();
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('radio', { name: /^Autopilot/ })).toBeChecked();
  });
});

describe('Settings navigation', () => {
  it('links Autonomy and Anson memory for a Member, and no memory link for a Viewer', async () => {
    open('member');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('link', { name: 'Autonomy' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Anson memory' })).toBeInTheDocument();
  });

  it('hides the memory link from a Viewer', async () => {
    open('viewer');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('link', { name: 'Autonomy' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Anson memory' })).not.toBeInTheDocument();
  });
});
