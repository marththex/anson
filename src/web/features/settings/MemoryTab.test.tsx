import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeFake, memoryEntry, wireFake } from './autonomyTestKit.js';
import type { AutonomyFake } from './autonomyTestKit.js';
import { MEMORY_FULL_MESSAGE } from './MemoryTab.js';
import { failure, makeKit, renderSettings, restoreEventSource } from './settingsTestKit.js';
import type { Kit } from './settingsTestKit.js';

afterEach(() => restoreEventSource());

const PATH = '/b/ANS/settings/memory';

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

async function addNote(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  const box = await screen.findByRole('textbox', { name: 'Note' });
  await user.clear(box);
  await user.click(box);
  await user.paste(text);
  await user.click(screen.getByRole('button', { name: 'Add note' }));
}

describe('Anson memory tab', () => {
  it.each(['owner', 'member'] as const)(
    'lists the notes with source and approver for a %s',
    async (role) => {
      open(role, {
        memory: [
          memoryEntry(1, { text: 'Sprints end on Thursdays' }),
          memoryEntry(2, {
            text: 'Prefers short stories',
            kind: 'preference',
            source: 'anson',
            approvedBy: { id: 'u1', displayName: 'Alex' },
          }),
        ],
      });
      const table = await screen.findByRole('table', { name: /Anson's notes for this board/ });
      const first = within(table).getByRole('row', { name: /Sprints end on Thursdays/ });
      expect(within(first).getByText('Typed by a person')).toBeInTheDocument();
      const second = within(table).getByRole('row', { name: /Prefers short stories/ });
      expect(within(second).getByText('Proposed by Anson, approved by Alex')).toBeInTheDocument();
      expect(within(second).getByText('Preference')).toBeInTheDocument();
      expect(screen.getByText(/2 of 50 notes used\./)).toBeInTheDocument();
    },
  );

  it('tells a Viewer in plain words and makes no memory request', async () => {
    const { fake } = open('viewer');
    expect(
      await screen.findByText("Only a Member or an Owner can see Anson's memory."),
    ).toBeInTheDocument();
    expect(fake.reads).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Add note' })).not.toBeInTheDocument();
  });

  it('forgets a note', async () => {
    const user = userEvent.setup();
    const entry = memoryEntry(1, { text: 'Standup is at nine' });
    const { kit } = open('member', { memory: [entry] });
    await user.click(await screen.findByRole('button', { name: 'Forget: Standup is at nine' }));
    await waitFor(() => expect(posted(kit, 'memory.forget')).toEqual([{ memoryId: entry.id }]));
    expect(await screen.findByText('Anson has no notes yet.')).toBeInTheDocument();
  });

  it('adds a note of the chosen kind', async () => {
    const user = userEvent.setup();
    const { kit } = open('member');
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Kind' }),
      'working_agreement',
    );
    await addNote(user, '  We   review in pairs ');
    await waitFor(() =>
      expect(posted(kit, 'memory.remember')).toEqual([
        { kind: 'working_agreement', text: '  We   review in pairs ' },
      ]),
    );
    expect(await screen.findByRole('row', { name: /We review in pairs/ })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue('');
  });

  it('shows the 50-note limit and does not let a full memory take another note', async () => {
    const memory = Array.from({ length: 50 }, (_, i) => memoryEntry(i + 1));
    const { kit } = open('member', { memory });
    expect(
      await screen.findByText(new RegExp(MEMORY_FULL_MESSAGE.replace(/[().]/g, '\\$&'))),
    ).toBeInTheDocument();
    expect(screen.getByText(/50 of 50 notes used/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add note' })).toBeDisabled();
    expect(posted(kit, 'memory.remember')).toHaveLength(0);
  });

  it('shows the server refusal to forget one first (notes waiting for approval count)', async () => {
    const user = userEvent.setup();
    const { kit } = open('member', { memory: [memoryEntry(1)] });
    const original = kit.override;
    kit.override = (post) =>
      post.name === 'memory.remember'
        ? failure(
            'invalid_state',
            409,
            "Anson's memory is full (50 notes, counting the notes waiting for approval). Forget one first, or wait for a decision on a pending note.",
          )
        : original?.(post);
    await addNote(user, 'A perfectly fine note');
    expect(await screen.findByText(/Forget one first, or wait for a decision/)).toBeInTheDocument();
  });

  it.each([
    ['a zero-width space', 'Release\u200Bdate', /contains a hidden character/],
    ['a byte order mark', '\uFEFFRelease date', /contains a hidden character/],
    ['only a joiner and a blank cell', '\u2800\u2800', /needs at least one visible character/],
    [
      'too many invisible characters',
      'a' + '\u2800'.repeat(33) + 'b',
      /At most 32 are allowed in all/,
    ],
    ['a stray joiner', 'a\u200Dz\u200D', /invisible character in a place where it is not allowed/],
    ['501 characters', 'x'.repeat(501), /at most 500 characters/],
  ])('explains %s in plain words and does not send it', async (_name, text, message) => {
    const user = userEvent.setup();
    const { kit } = open('member');
    await addNote(user, text);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Note' })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('textbox', { name: 'Note' })).toHaveFocus();
    expect(posted(kit, 'memory.remember')).toHaveLength(0);
  });

  it('refuses an empty note', async () => {
    const user = userEvent.setup();
    open('member');
    await user.click(await screen.findByRole('button', { name: 'Add note' }));
    expect(await screen.findByText('Type the note.')).toBeInTheDocument();
  });

  it('shows the same plain words when the server rejects the text', async () => {
    const user = userEvent.setup();
    const { kit } = open('member');
    const original = kit.override;
    kit.override = (post) =>
      post.name === 'memory.remember'
        ? failure('validation_failed', 422, 'Invalid', {
            fields: [
              { path: 'text', message: 'must not contain invisible or formatting characters' },
            ],
          })
        : original?.(post);
    await addNote(user, 'Looks fine to the browser');
    expect(await screen.findByText(/contains a hidden character/)).toBeInTheDocument();
  });

  it('says so when a note could not be forgotten', async () => {
    const user = userEvent.setup();
    const { kit } = open('member', { memory: [memoryEntry(1, { text: 'Old note' })] });
    kit.override = () => failure('invalid_state', 409, 'This note was forgotten already.');
    await user.click(await screen.findByRole('button', { name: 'Forget: Old note' }));
    expect(await screen.findByText('This note was forgotten already.')).toBeInTheDocument();
  });
});
