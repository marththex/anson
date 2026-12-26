import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { stubFetch } from '../wizard/wizardTestKit.js';
import type { Call, Handler } from '../wizard/wizardTestKit.js';
import { acceptedText, ProposalCard } from './ProposalCard.js';
import type { ProposalCardProps } from './ProposalCard.js';
import type { PanelProposal } from './panelApi.js';
import { applied, command, failure, proposal } from './panelTestKit.js';

function mount(
  p: PanelProposal,
  handlers: Record<string, Handler> = {},
  props: Partial<ProposalCardProps> = {},
): { calls: Call[]; decided: string[] } {
  const calls = stubFetch(handlers);
  const decided: string[] = [];
  render(
    <MemoryRouter>
      <ul>
        <ProposalCard
          boardKey="OPS"
          proposal={p}
          canAct
          onDecided={(m) => decided.push(m)}
          {...props}
        />
      </ul>
    </MemoryRouter>,
  );
  return { calls, decided };
}

const accept = command('proposal.accept');
const reject = command('proposal.reject');
const bodyOf = (calls: Call[], name: string): unknown =>
  (calls.find((c) => c.url.endsWith(`/commands/${name}`))?.body as { input: unknown }).input;

describe('ProposalCard: what it shows (REQ-AUTO-06, REQ-DRAFT-03)', () => {
  it('shows the summary, the reason and the field-by-field diff', () => {
    mount(proposal({ summary: 'Retitle the login story', reason: 'The old title was vague' }));
    expect(screen.getByRole('heading', { name: 'Retitle the login story' })).toBeInTheDocument();
    expect(screen.getByText('Why: The old title was vague')).toBeInTheDocument();
    const diff = screen.getByRole('list', { name: 'Changes: Retitle the login story' });
    const lines = within(diff).getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent('title: Old title to New title');
    expect(lines[1]).toHaveTextContent('story points: 5');
    expect(screen.getByRole('link', { name: 'OPS-1' })).toHaveAttribute(
      'href',
      '/b/OPS/items/OPS-1',
    );
  });

  it('shows the draft fields and the criteria of a create', () => {
    mount(
      proposal({
        commandName: 'item.create',
        itemId: null,
        itemKey: null,
        summary: 'Draft: Password reset',
        input: { type: 'story', title: 'Password reset' },
        preview: [
          { field: 'type', from: null, to: 'story' },
          { field: 'title', from: null, to: 'Password reset' },
          { field: 'description', from: null, to: 'As a user I can reset it' },
          {
            field: 'criteria',
            from: null,
            to: [{ text: 'Link expires' }, { text: 'Email is sent', done: false }],
          },
          { field: 'assigneeId', from: null, to: 'a0000000-0000-4000-8000-000000000001' },
        ],
        changeKeys: ['type', 'title', 'description', 'criteria', 'assigneeId'],
        keyGroups: [{ keys: ['type', 'title'], required: true }],
      }),
    );
    const diff = screen.getByRole('list', { name: /^Changes/ });
    expect(diff).toHaveTextContent('type: story');
    expect(diff).toHaveTextContent('title: Password reset');
    expect(diff).toHaveTextContent('description: As a user I can reset it');
    expect(diff).toHaveTextContent('acceptance criteria: [ ] Link expires; [ ] Email is sent');
    // An id is not shown as a raw uuid.
    expect(diff).toHaveTextContent('assignee: selected');
    expect(diff).not.toHaveTextContent('a0000000');
    expect(screen.queryByText(/Proposed by/)).toHaveTextContent('Proposed by Anson');
  });

  it('shows the current child count of an archive that takes its children along', () => {
    mount(
      proposal({
        commandName: 'item.archive',
        summary: 'Archive OPS-9',
        preview: [{ field: 'archived', from: false, to: true }],
        input: { itemId: 'i1', expectedVersion: 1, archiveChildren: true },
        childCount: 3,
        changeKeys: [],
      }),
    );
    expect(
      screen.getByText('It also archives its 3 child items (counted now).'),
    ).toBeInTheDocument();
  });

  it('says a single child in the singular', () => {
    mount(proposal({ childCount: 1, changeKeys: [] }));
    expect(
      screen.getByText('It also archives its 1 child item (counted now).'),
    ).toBeInTheDocument();
  });

  it('shows the empty child set in words', () => {
    mount(proposal({ childCount: 0, changeKeys: [] }));
    expect(
      screen.getByText('It also archives its child items; there are none right now.'),
    ).toBeInTheDocument();
  });
});

describe('ProposalCard: accept, selected fields, edit, reject (REQ-AUTO-07)', () => {
  it('accepts the whole proposal and tells what was applied', async () => {
    const p = proposal({ summary: 'Retitle' });
    const { calls, decided } = mount(p, {
      [accept]: () => applied({ applied: ['title', 'points'], dropped: [] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Retitle' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({ proposalId: p.id });
    expect(decided).toEqual(['Accepted. Applied: title, story points.']);
  });

  it('accepts only the selected fields and reports what it left out', async () => {
    const p = proposal({ summary: 'Retitle' });
    const { calls, decided } = mount(p, {
      [accept]: () => applied({ applied: ['title'], dropped: ['points'] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Choose fields: Retitle' }));
    // Both start selected; the accept button waits for a choice and sends exactly that.
    await userEvent.click(screen.getByRole('checkbox', { name: /story points/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Accept selected fields' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({ proposalId: p.id, fields: ['title'] });
    expect(decided).toEqual([
      'Accepted. Applied: title. Left as they are now, because they changed since: story points.',
    ]);
  });

  it('cannot accept with no field selected', async () => {
    mount(proposal({ summary: 'Retitle' }));
    await userEvent.click(screen.getByRole('button', { name: 'Choose fields: Retitle' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /title/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /story points/ }));
    expect(screen.getByRole('button', { name: 'Accept selected fields' })).toBeDisabled();
  });

  it('keeps a required group (type and title of a create) selected and together', async () => {
    const p = proposal({
      commandName: 'item.create',
      itemId: null,
      itemKey: null,
      summary: 'Draft: Reset',
      input: { type: 'story', title: 'Reset', description: 'Long text' },
      preview: [
        { field: 'type', from: null, to: 'story' },
        { field: 'title', from: null, to: 'Reset' },
        { field: 'description', from: null, to: 'Long text' },
      ],
      changeKeys: ['type', 'title', 'description'],
      keyGroups: [{ keys: ['type', 'title'], required: true }],
    });
    const { calls } = mount(p, { [accept]: () => applied({ applied: ['type', 'title'] }) });
    await userEvent.click(screen.getByRole('button', { name: 'Choose fields: Draft: Reset' }));
    expect(screen.getByRole('checkbox', { name: /type/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /title/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /description/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Accept selected fields' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({
      proposalId: p.id,
      fields: ['type', 'title'],
    });
  });

  it('edits a field, then accepts: only the changed fields go as edits', async () => {
    const p = proposal({ summary: 'Retitle' });
    const { calls, decided } = mount(p, {
      [accept]: () => applied({ applied: ['title', 'points'] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Edit: Retitle' }));
    const title = screen.getByRole('textbox', { name: 'Edit title' });
    expect(title).toHaveValue('New title');
    await userEvent.clear(title);
    await userEvent.type(title, 'My own title');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Edit story points' }), '8');
    await userEvent.click(screen.getByRole('button', { name: 'Accept with edits' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({
      proposalId: p.id,
      edits: { title: 'My own title', points: 8 },
    });
    expect(decided).toHaveLength(1);
  });

  it('edits the criteria one per line and keeps the ones that did not change', async () => {
    const existing = { id: 'c0000000-0000-4000-8000-000000000001', text: 'Keep me', done: true };
    const p = proposal({
      summary: 'Criteria',
      input: {
        itemId: 'i1',
        expectedVersion: 1,
        changes: { criteria: [existing, { text: 'Two' }] },
      },
      preview: [{ field: 'criteria', from: [], to: [existing, { text: 'Two' }] }],
      changeKeys: ['criteria'],
    });
    const { calls } = mount(p, { [accept]: () => applied({ applied: ['criteria'] }) });
    await userEvent.click(screen.getByRole('button', { name: 'Edit: Criteria' }));
    const box = screen.getByRole('textbox', { name: 'Edit acceptance criteria (one per line)' });
    expect(box).toHaveValue('Keep me\nTwo');
    await userEvent.type(box, '{Enter}Three');
    await userEvent.click(screen.getByRole('button', { name: 'Accept with edits' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({
      proposalId: p.id,
      edits: { criteria: [existing, { text: 'Two' }, { text: 'Three' }] },
    });
  });

  it('does not send an edit that changed nothing', async () => {
    const { calls } = mount(proposal({ summary: 'Retitle' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit: Retitle' }));
    await userEvent.click(screen.getByRole('button', { name: 'Accept with edits' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Change a field first, or use Accept.');
    expect(calls).toHaveLength(0);
  });

  it('rejects with a reason, and without one when it is left empty', async () => {
    const p = proposal({ summary: 'Retitle' });
    const { calls, decided } = mount(p, { [reject]: () => applied() });
    await userEvent.click(screen.getByRole('button', { name: 'Reject: Retitle' }));
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Reason for rejecting (optional)' }),
      '  Not this sprint ',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
    expect(bodyOf(calls, 'proposal.reject')).toEqual({
      proposalId: p.id,
      reason: 'Not this sprint',
    });
    expect(decided).toEqual(['Rejected.']);
  });

  it('rejects with no reason field at all when none was typed', async () => {
    const p = proposal({ summary: 'Retitle' });
    const { calls } = mount(p, { [reject]: () => applied() });
    await userEvent.click(screen.getByRole('button', { name: 'Reject: Retitle' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
    expect(bodyOf(calls, 'proposal.reject')).toEqual({ proposalId: p.id });
  });

  it('shows why a decision failed and lets the person try again', async () => {
    let answer: Response = failure('rate_limited', 429);
    const { decided } = mount(proposal({ summary: 'Retitle' }), { [accept]: () => answer });
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Retitle' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests');
    answer = applied({ applied: ['title'] });
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Retitle' }));
    expect(decided).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ProposalCard: changed since, Overwrite (REQ-AUTO-09)', () => {
  const conflicted = () =>
    proposal({
      summary: 'Retitle',
      conflict: {
        baseVersion: 1,
        currentVersion: 2,
        fields: [
          {
            field: 'title',
            proposed: 'New title',
            current: 'Typed by Sam',
            changedBy: { type: 'user', id: 'u2', name: 'Sam', approvedBy: null },
            changedAt: '2027-01-02T10:30:00.000Z',
            eventId: 7,
          },
        ],
      },
    });

  it('shows the Changed since block with who changed what, and Overwrite applies everything', async () => {
    const p = conflicted();
    const { calls, decided } = mount(p, {
      [accept]: () => applied({ applied: ['title', 'points'] }),
    });
    const block = screen.getByRole('region', { name: 'Changed since' });
    expect(block).toHaveTextContent('title: now Typed by Sam, Anson would set New title');
    expect(block).toHaveTextContent('Changed by Sam');
    await userEvent.click(screen.getByRole('button', { name: 'Overwrite: Retitle' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({ proposalId: p.id, overwrite: true });
    expect(decided).toHaveLength(1);
  });

  it('a plain Accept sends no overwrite, so the changed field is kept', async () => {
    const p = conflicted();
    const { calls, decided } = mount(p, {
      [accept]: () => applied({ applied: ['points'], dropped: ['title'] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Retitle' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({ proposalId: p.id });
    expect(decided).toEqual([
      'Accepted. Applied: story points. Left as they are now, because they changed since: title.',
    ]);
  });

  it('names Anson and the system as the one who changed it', () => {
    const p = conflicted();
    const first = p.conflict?.fields[0];
    if (first === undefined || p.conflict === null) throw new Error('fixture');
    p.conflict.fields = [
      { ...first, changedBy: { type: 'anson', id: null, name: null, approvedBy: 'u1' } },
      {
        ...first,
        field: 'points',
        changedBy: { type: 'system', id: null, name: null, approvedBy: null },
      },
    ];
    mount(p);
    const block = screen.getByRole('region', { name: 'Changed since' });
    expect(block).toHaveTextContent('Changed by Anson');
    expect(block).toHaveTextContent('Changed by the system');
  });

  it('offers an explicit Overwrite for a sprint or comment proposal blocked by an unrelated edit', async () => {
    // These have no field-level conflict: the accept comes back as a version conflict.
    const p = proposal({
      commandName: 'sprint.update',
      summary: 'Change the sprint goal',
      itemId: null,
      itemKey: null,
      input: { sprintId: 's1', expectedVersion: 1, goal: 'Ship' },
      preview: [{ field: 'goal', from: 'Old', to: 'Ship' }],
      changeKeys: ['goal'],
    });
    let n = 0;
    const { calls, decided } = mount(p, {
      [accept]: () => {
        n += 1;
        return n === 1 ? failure('version_conflict', 409) : applied({ applied: ['goal'] });
      },
    });
    expect(screen.queryByRole('button', { name: /Overwrite/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Change the sprint goal' }));
    expect(await screen.findByRole('region', { name: 'Changed since' })).toHaveTextContent(
      'This changed after Anson drafted it.',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('version_conflict message');
    await userEvent.click(
      screen.getByRole('button', { name: 'Overwrite: Change the sprint goal' }),
    );
    expect(calls.map((c) => c.body)).toEqual([
      { input: { proposalId: p.id } },
      { input: { proposalId: p.id, overwrite: true } },
    ]);
    expect(decided).toHaveLength(1);
  });
});

describe('ProposalCard: a stale proposal', () => {
  it('shows the full actions for an unarchive proposal on an archived item (it is not stale)', async () => {
    const p = proposal({
      commandName: 'item.unarchive',
      summary: 'Restore OPS-1',
      preview: [{ field: 'archived', from: true, to: false }],
      changeKeys: [],
      stale: false,
    });
    const { calls } = mount(p, { [accept]: () => applied() });
    expect(screen.queryByText(/was archived after this was proposed/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Restore OPS-1' }));
    expect(bodyOf(calls, 'proposal.accept')).toEqual({ proposalId: p.id });
  });

  it('can only be rejected when its item was archived since', async () => {
    const p = proposal({ summary: 'Retitle', stale: true });
    const { calls } = mount(p, { [reject]: () => applied() });
    expect(screen.getByText(/OPS-1 was archived after this was proposed/)).toBeInTheDocument();
    for (const name of ['Accept', 'Edit', 'Choose fields', 'Overwrite']) {
      expect(
        screen.queryByRole('button', { name: new RegExp(`^${name}`) }),
      ).not.toBeInTheDocument();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Reject: Retitle' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(reject.replace('POST ', ''));
  });

  it('offers no Overwrite even when it also carries a conflict', () => {
    mount(
      proposal({
        stale: true,
        conflict: {
          baseVersion: 1,
          currentVersion: 3,
          fields: [
            {
              field: 'title',
              proposed: 'a',
              current: 'b',
              changedBy: { type: 'user', id: 'u', name: 'Sam', approvedBy: null },
              changedAt: '2027-01-02T10:30:00.000Z',
              eventId: 1,
            },
          ],
        },
      }),
    );
    expect(screen.queryByRole('button', { name: /Overwrite/ })).not.toBeInTheDocument();
  });
});

describe('ProposalCard: a Viewer reads only', () => {
  it('shows the content with no checkbox and no action', () => {
    mount(
      proposal({ summary: 'Retitle', reason: 'Because', stale: false }),
      {},
      { canAct: false, selected: false, onSelect: () => undefined },
    );
    expect(screen.getByRole('heading', { name: 'Retitle' })).toBeInTheDocument();
    expect(screen.getByText('Why: Because')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows no reason line when the server left the reason out', () => {
    mount(proposal({ reason: '' }), {}, { canAct: false });
    expect(screen.queryByText(/^Why:/)).not.toBeInTheDocument();
  });
});

describe('acceptedText', () => {
  it('says only "Accepted." with no detail', () => {
    expect(acceptedText(undefined)).toBe('Accepted.');
  });
});
