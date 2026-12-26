import { randomUUID } from 'node:crypto';
import { COMMAND_DEFINITIONS } from '../../src/server/commands/definitions';
import {
  acceptBatch,
  expireStaleProposals,
  listProposals,
  rejectBatch,
  withSnapshot,
} from '../../src/server/commands/proposal-service';
import { poolQueryable } from '../../src/server/commands/context';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry, createRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext, CommandResult } from '../../src/server/commands/types';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { DAY_MS, addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';
import { defineCommand } from '../../src/server/commands/define';
import { ansonOwnerOnly, proposable, rename } from '../support/pipeline-commands';
import { ensureRun, seedProposal } from '../support/proposals';

/**
 * Proposals end to end (P3-16, design 8.3): Anson's `ask` creates a real pending proposal, a person
 * accepts, edits, partly accepts or rejects it, and the stored command runs through the approved
 * path. Real PostgreSQL; the model is never involved.
 */

const U = userIds('19');
let db: TestDb;
let f: ProposalFixture;

beforeAll(async () => {
  db = await createTestDb({ max: 10 });
  await addUsers(db, U, 'p');
  f = createFixture(db, U, 'PR');
});

afterAll(async () => {
  await db.drop();
});

const member = () => f.user(U.member);
const applied = (res: CommandResult): { value: unknown; eventIds: number[] } => {
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`expected applied, got ${res.ok ? res.value.status : res.error.code}`);
  }
  return res.value;
};
/** The `[path, message]` pairs of a validation error. */
const fieldProblems = (res: CommandResult): [string, string][] =>
  res.ok ? [] : (res.error.fields ?? []).map((x): [string, string] => [x.path, x.message]);
const failed = (res: CommandResult): string => (res.ok ? 'applied' : res.error.code);
const lastEventId = (boardId: string): Promise<number> =>
  f.scalar<number>('select coalesce(max(id), 0)::int as v from events where board_id = $1', [
    boardId,
  ]);
const itemRow = (id: string) =>
  f
    .rows<{
      title: string;
      points: string | null;
      priority: string;
      version: number;
      description: string;
      created_by: string;
      last_anson_event_id: string | null;
      archived_at: Date | null;
      column_id: string;
    }>(
      `select title, points::text as points, priority, version, description, created_by::text as created_by,
            last_anson_event_id::text as last_anson_event_id, archived_at, column_id::text as column_id
       from items where id = $1`,
      [id],
    )
    .then((r) => r[0] as NonNullable<(typeof r)[number]>);

describe('creating a proposal (Anson asks)', () => {
  it('stores the command, its input, preview, base version and base event, and writes one event', async () => {
    const t = await f.teamBoard('supervised');
    const item = await f.newItem(t);
    const baseEvent = await lastEventId(t.id);
    const runId = randomUUID();
    const before = await f.rows('select * from audit_log where board_id = $1', [t.id]);
    const id = await f.propose(
      t,
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Better title', points: 5 } },
      { runId, reason: 'The title was vague' },
    );
    const row = await f.proposal(id);
    expect(row).toMatchObject({
      status: 'pending',
      command_name: 'item.update',
      proposed_by: 'anson',
      action_types: ['edit_text', 'edit_fields'],
      deciding_action_type: 'edit_text',
      item_id: item.itemId,
      base_version: 1,
      base_event_id: String(baseEvent),
      reason: 'The title was vague',
      trigger_type: 'request',
      trigger_ref: 'msg-1',
      run_id: runId,
      decided_by: null,
      decided_at: null,
      decision: null,
      final_input: null,
      result_event_ids: [],
    });
    expect(row.input).toEqual({
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Better title', points: 5 },
    });
    expect(row.preview).toEqual([
      { field: 'title', from: 'A story', to: 'Better title' },
      { field: 'points', from: null, to: 5 },
    ]);
    expect(row.summary).toBe(`Edit ${item.key}: title, points`);
    // Created at the command clock, which the expiry reads.
    expect(row.created_at.toISOString()).toBe(f.clock.now().toISOString());

    // Nothing on the item changed, and no audit row: one `proposal.created` event only.
    expect(await itemRow(item.itemId)).toMatchObject({
      title: 'A story',
      version: 1,
      last_anson_event_id: null,
    });
    const events = await f.events(t.id, baseEvent);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'proposal.created',
      entity_type: 'proposal',
      entity_id: id,
      item_id: null,
      actor_type: 'anson',
      actor_id: ANSON_USER_ID,
      approved_by: null,
      trigger_type: 'request',
      run_id: runId,
      reason: 'The title was vague',
      undoable: false,
    });
    expect(JSON.stringify(events[0]?.payload)).not.toContain('Better title');
    expect(await f.rows('select * from audit_log where board_id = $1', [t.id])).toEqual(before);
  });

  it('keeps a draft create with its fields and counts a warm-up ask to draft_story', async () => {
    const t = await f.teamBoard('autopilot');
    const id = await f.propose(t, 'item.create', {
      type: 'story',
      title: 'Export the report',
      description: 'As a lead I want a CSV.',
      criteria: [{ text: 'Has a header' }, { text: 'Opens in Excel' }],
      points: 3,
    });
    const row = await f.proposal(id);
    expect(row).toMatchObject({
      deciding_action_type: 'draft_story',
      action_types: ['draft_story'],
      item_id: null,
      base_version: null,
      base_event_id: null,
      summary: 'Create story: Export the report',
    });
    expect(row.preview.map((d) => d.field)).toEqual([
      'type',
      'title',
      'description',
      'points',
      'criteria',
    ]);
    expect(row.preview.every((d) => d.from === null)).toBe(true);
    expect(
      await f.scalar<number>('select count(*)::int as v from items where board_id = $1', [t.id]),
    ).toBe(0);
  });

  it('marks the older pending proposal superseded when a newer one overlaps its fields', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const other = await f.newItem(t);
    const at = (title: string, extra: Record<string, unknown> = {}) => ({
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title, ...extra },
    });
    const first = await f.propose(t, 'item.update', at('One'));
    const disjoint = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { priority: 'high' },
    });
    const elsewhere = await f.propose(t, 'item.update', {
      itemId: other.itemId,
      expectedVersion: 1,
      changes: { title: 'Elsewhere' },
    });
    const before = await lastEventId(t.id);
    const second = await f.propose(t, 'item.update', at('Two', { points: 2 }));
    expect((await f.proposal(first)).status).toBe('superseded');
    expect((await f.proposal(disjoint)).status).toBe('pending');
    expect((await f.proposal(elsewhere)).status).toBe('pending');
    expect((await f.proposal(second)).status).toBe('pending');
    const events = await f.events(t.id, before);
    expect(events.map((e) => [e.type, e.entity_id])).toEqual([
      ['proposal.created', second],
      ['proposal.superseded', first],
    ]);
    expect(events[1]).toMatchObject({
      actor_type: 'anson',
      payload: { extra: { byProposalId: second } },
    });
    // A superseded proposal is final.
    const again = await f.exec('proposal.accept', { proposalId: first }, member(), t.key);
    expect(failed(again)).toBe('invalid_state');
    expect(failed(await f.exec('proposal.reject', { proposalId: first }, member(), t.key))).toBe(
      'invalid_state',
    );
  });
});

describe('accepting', () => {
  it('runs the stored command as Anson, approved by the person, with the proposal’s reason and run', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const runId = randomUUID();
    const id = await f.propose(
      t,
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Accepted title' } },
      { runId, reason: 'Clearer name' },
    );
    const before = await lastEventId(t.id);
    f.clock.advance(60_000);
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    const { eventIds, value } = applied(res);
    expect(value).toMatchObject({
      proposalId: id,
      status: 'accepted',
      applied: ['title'],
      dropped: [],
    });
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'Accepted title', version: 2 });

    const events = await f.events(t.id, before);
    expect(events.map((e) => e.type)).toEqual(['proposal.accepted', 'item.updated']);
    expect(events[0]).toMatchObject({
      actor_type: 'user',
      actor_id: U.member,
      approved_by: null,
      entity_id: id,
      undoable: false,
    });
    expect(events[1]).toMatchObject({
      actor_type: 'anson',
      actor_id: ANSON_USER_ID,
      approved_by: U.member,
      trigger_type: 'request',
      trigger_ref: 'msg-1',
      reason: 'Clearer name',
      run_id: runId,
      undoable: true,
    });
    expect(eventIds).toEqual(events.map((e) => Number(e.id)));
    // The change by Anson, approved by a person, is marked on the item.
    expect((await itemRow(item.itemId)).last_anson_event_id).toBe(events[1]?.id);
    // One command id for the lot.
    expect(new Set(events.map((e) => e.command_id)).size).toBe(1);

    const row = await f.proposal(id);
    expect(row).toMatchObject({
      status: 'accepted',
      decided_by: U.member,
      result_event_ids: [events[1]?.id],
      decision: { fields: null, edits: null, overwrite: false, dropped: [] },
    });
    expect(row.decided_at?.toISOString()).toBe(f.clock.now().toISOString());
    expect(row.final_input).toEqual({
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Accepted title' },
    });
    // The original input is untouched.
    expect(row.input).toMatchObject({ changes: { title: 'Accepted title' } });
  });

  it('creates the item of a draft as Anson, and keeps the original and the edited text', async () => {
    const t = await f.teamBoard();
    const id = await f.propose(t, 'item.create', {
      type: 'story',
      title: 'Original draft',
      description: 'Original text',
      criteria: [{ text: 'Original criterion' }],
    });
    const edits = { title: 'Edited title', description: 'Edited text' };
    const res = await f.exec('proposal.accept', { proposalId: id, edits }, member(), t.key);
    const { value } = applied(res);
    const created = (value as { result: { itemId: string; key: string } }).result;
    expect(await itemRow(created.itemId)).toMatchObject({
      title: 'Edited title',
      description: 'Edited text',
      created_by: ANSON_USER_ID,
    });
    const row = await f.proposal(id);
    expect(row.input).toMatchObject({ title: 'Original draft', description: 'Original text' });
    expect(row.final_input).toMatchObject({
      title: 'Edited title',
      description: 'Edited text',
      criteria: [{ text: 'Original criterion' }],
    });
    expect(row.decision).toMatchObject({ edits, fields: null });
    const ev = (await f.events(t.id)).filter((e) => e.type === 'item.created').at(-1);
    expect(ev).toMatchObject({ actor_type: 'anson', approved_by: U.member });
  });

  it('applies only the named fields, and records them', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'New', points: 8, priority: 'high' },
    });
    const res = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['points', 'priority'] },
      member(),
      t.key,
    );
    expect(applied(res).value).toMatchObject({ applied: ['points', 'priority'], dropped: [] });
    expect(await itemRow(item.itemId)).toMatchObject({
      title: 'A story',
      points: '8.0',
      priority: 'high',
    });
    const row = await f.proposal(id);
    expect(row.final_input).toEqual({
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { points: 8, priority: 'high' },
    });
    expect(row.decision).toMatchObject({ fields: ['points', 'priority'] });
  });

  it('re-validates the stored input plus the edits and changes nothing on a failure', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'New', points: 8 },
    });
    const before = await lastEventId(t.id);
    const tries: [string, Record<string, unknown>, string][] = [
      ['a key the proposal has not got', { priority: 'high' }, 'edits.priority'],
      ['an invalid value', { points: 4 }, 'changes.points'],
      ['a blank title', { title: '   ' }, 'changes.title'],
    ];
    for (const [, edits, path] of tries) {
      const res = await f.exec('proposal.accept', { proposalId: id, edits }, member(), t.key);
      const paths = !res.ok ? (res.error.fields ?? []).map((x) => x.path) : [];
      expect(failed(res)).toBe('validation_failed');
      expect(paths).toContain(path);
    }
    // Unknown fields, an unknown key of the input, wrong shapes.
    for (const input of [
      { proposalId: id, fields: ['nope'] },
      { proposalId: id, fields: [] },
      { proposalId: id, extra: 1 },
      { proposalId: 'x' },
    ]) {
      expect(failed(await f.exec('proposal.accept', input, member(), t.key))).toBe(
        'validation_failed',
      );
    }
    expect((await f.proposal(id)).status).toBe('pending');
    expect(await lastEventId(t.id)).toBe(before);
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'A story', version: 1 });
  });

  it('applies an atomic command whole, and refuses to accept part of it', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const columns = await f.rows<{ id: string; name: string }>(
      'select id, name from columns where board_id = $1 order by rank',
      [t.id],
    );
    const target = columns[1]?.id as string;
    const id = await f.propose(t, 'item.move', {
      itemId: item.itemId,
      expectedVersion: 1,
      columnId: target,
    });
    expect((await f.proposal(id)).preview).toEqual([
      { field: 'columnId', from: columns[0]?.id, to: target },
    ]);
    const part = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['position'] },
      member(),
      t.key,
    );
    expect(part).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await f.exec(
        'proposal.accept',
        { proposalId: id, edits: { columnId: target } },
        member(),
        t.key,
      ),
    ).toMatchObject({ ok: true });
    expect((await itemRow(item.itemId)).column_id).toBe(target);
  });
});

describe('rejecting', () => {
  it('stores the reason, never runs the command and cannot be undone by a later accept', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Rejected title' },
    });
    const before = await lastEventId(t.id);
    f.clock.advance(1000);
    const reason = 'Not what we call it'.padEnd(300, '.');
    const res = await f.exec('proposal.reject', { proposalId: id, reason }, member(), t.key);
    expect(applied(res).value).toMatchObject({ status: 'rejected' });
    const row = await f.proposal(id);
    expect(row).toMatchObject({
      status: 'rejected',
      decided_by: U.member,
      decision: { rejectReason: reason },
      final_input: null,
      result_event_ids: [],
    });
    expect(row.decided_at?.toISOString()).toBe(f.clock.now().toISOString());
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'A story', version: 1 });
    const events = await f.events(t.id, before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'proposal.rejected',
      actor_type: 'user',
      actor_id: U.member,
    });
    // No reason text in the event.
    expect(JSON.stringify(events[0]?.payload)).not.toContain('Not what we call it');

    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect(failed(await f.exec('proposal.reject', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect((await f.proposal(id)).status).toBe('rejected');
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'A story' });
  });

  it('takes a reason of at most 300 characters, and none', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const mk = () =>
      f.propose(t, 'item.update', {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: { title: randomUUID() },
      });
    const long = await mk();
    expect(
      await f.exec(
        'proposal.reject',
        { proposalId: long, reason: 'x'.repeat(301) },
        member(),
        t.key,
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'reason' }] },
    });
    expect(
      failed(await f.exec('proposal.reject', { proposalId: long, reason: '   ' }, member(), t.key)),
    ).toBe('validation_failed');
    expect((await f.proposal(long)).status).toBe('pending');
    const plain = await mk();
    expect(
      applied(await f.exec('proposal.reject', { proposalId: plain }, member(), t.key)).value,
    ).toMatchObject({
      status: 'rejected',
    });
    expect((await f.proposal(plain)).decision).toEqual({ rejectReason: null });
  });
});

describe('who may decide, and on which board', () => {
  it('needs a Member or better, hides other boards, and ignores the pause', async () => {
    const t = await f.teamBoard();
    const other = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'T' },
    });
    for (const name of ['proposal.accept', 'proposal.reject']) {
      expect(failed(await f.exec(name, { proposalId: id }, f.user(U.viewer), t.key))).toBe(
        'forbidden',
      );
      expect(failed(await f.exec(name, { proposalId: id }, f.user(U.stranger), t.key))).toBe(
        'not_found',
      );
      // The id of a proposal of another board is not found there.
      expect(failed(await f.exec(name, { proposalId: id }, f.user(U.owner), other.key))).toBe(
        'not_found',
      );
      expect(failed(await f.exec(name, { proposalId: randomUUID() }, member(), t.key))).toBe(
        'not_found',
      );
      expect(failed(await f.exec(name, { proposalId: id }, f.anson(), t.key))).toBe('forbidden');
      expect(
        failed(await f.exec(name, { proposalId: id }, { type: 'system', job: 'x' }, t.key)),
      ).toBe('forbidden');
    }
    expect((await f.proposal(id)).status).toBe('pending');
    // The pause does not stop a person.
    await f.exec('anson.pause', {}, member(), t.key);
    expect(
      applied(await f.exec('proposal.accept', { proposalId: id }, member(), t.key)).value,
    ).toMatchObject({
      status: 'accepted',
    });
    await f.exec('anson.resume', {}, member(), t.key);
    // An instance Admin who is not a member decides as an Owner.
    const second = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 2,
      changes: { title: 'U' },
    });
    const byAdmin = await f.exec(
      'proposal.reject',
      { proposalId: second },
      f.user(U.admin, 'admin'),
      t.key,
    );
    expect(byAdmin.ok).toBe(true);
    expect((await f.proposal(second)).decided_by).toBe(U.admin);
  });

  it('refuses everything on an archived board', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'T' },
    });
    await db.owner.query('update boards set archived_at = now() where id = $1', [t.id]);
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect(failed(await f.exec('proposal.reject', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect((await f.proposal(id)).status).toBe('pending');
  });
});

describe('the list', () => {
  it('lists proposals oldest first, with the item key and no conflict while the item is unchanged', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const a = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'A' },
    });
    f.clock.advance(1000);
    const b = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { priority: 'low' },
    });
    const db2 = poolQueryable(db.app);
    const list = await listProposals(db2, t.id, { limit: 50 });
    expect(list.map((p) => p.id)).toEqual([a, b]);
    expect(list[0]).toMatchObject({ itemKey: item.key, status: 'pending', conflict: null });
    expect(await listProposals(db2, t.id, { limit: 50, status: 'accepted' })).toEqual([]);
    expect(await listProposals(db2, t.id, { limit: 1 })).toHaveLength(1);
  });
});

describe('conflicts (REQ-AUTO-09)', () => {
  const proposeThree = async (t: Board, itemId: string) =>
    f.propose(t, 'item.update', {
      itemId,
      expectedVersion: 1,
      changes: { title: 'Anson title', points: 5, priority: 'high' },
    });
  const personEdits = (t: Board, itemId: string, changes: Record<string, unknown>, by = U.owner) =>
    f.exec('item.update', { itemId, expectedVersion: 1, changes }, f.user(by), t.key);

  it('lists the changed fields with the proposed value, the current value and who changed them', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeThree(t, item.itemId);
    applied(await personEdits(t, item.itemId, { title: 'Owner title' }));
    const [view] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(view?.id).toBe(id);
    expect(view?.conflict).toMatchObject({
      baseVersion: 1,
      currentVersion: 2,
      fields: [
        {
          field: 'title',
          proposed: 'Anson title',
          current: 'Owner title',
          changedBy: { type: 'user', id: U.owner, name: 'Owner p', approvedBy: null },
        },
      ],
    });
    const [field] = view?.conflict?.fields ?? [];
    expect(Number(field?.eventId)).toBeGreaterThan(0);
    expect(field?.changedAt).toBe(f.clock.now().toISOString());
  });

  it('applies only the fields that did not change, and drops the others', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeThree(t, item.itemId);
    applied(await personEdits(t, item.itemId, { title: 'Owner title' }));
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    expect(applied(res).value).toMatchObject({
      applied: ['points', 'priority'],
      dropped: ['title'],
    });
    expect(await itemRow(item.itemId)).toMatchObject({
      title: 'Owner title',
      points: '5.0',
      priority: 'high',
      version: 3,
    });
    const row = await f.proposal(id);
    expect(row.decision).toMatchObject({ dropped: ['title'], overwrite: false });
    expect(row.final_input).toEqual({
      itemId: item.itemId,
      expectedVersion: 2,
      changes: { points: 5, priority: 'high' },
    });
  });

  it('applies every field with overwrite', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeThree(t, item.itemId);
    applied(await personEdits(t, item.itemId, { title: 'Owner title' }));
    const res = await f.exec(
      'proposal.accept',
      { proposalId: id, overwrite: true },
      member(),
      t.key,
    );
    expect(applied(res).value).toMatchObject({
      applied: ['title', 'points', 'priority'],
      dropped: [],
    });
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'Anson title', points: '5.0' });
  });

  it('is a version_conflict, with the conflict, when every chosen field changed; nothing is written', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeThree(t, item.itemId);
    applied(await personEdits(t, item.itemId, { title: 'O', points: 1, priority: 'low' }));
    const before = await lastEventId(t.id);
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'version_conflict',
        current: {
          conflict: { fields: [{ field: 'title' }, { field: 'points' }, { field: 'priority' }] },
        },
      },
    });
    expect(await lastEventId(t.id)).toBe(before);
    expect((await f.proposal(id)).status).toBe('pending');
    // Naming only a field that changed is the same.
    const one = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['title'] },
      member(),
      t.key,
    );
    expect(failed(one)).toBe('version_conflict');
  });

  it('applies everything, at the current version, when the item changed in other fields only', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Anson title' },
    });
    applied(await personEdits(t, item.itemId, { priority: 'low' }));
    const [view] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(view?.conflict).toMatchObject({ baseVersion: 1, currentVersion: 2, fields: [] });
    applied(await f.exec('proposal.accept', { proposalId: id }, member(), t.key));
    expect(await itemRow(item.itemId)).toMatchObject({
      title: 'Anson title',
      priority: 'low',
      version: 3,
    });
  });

  it('names Anson, and the person who approved it, as the one who changed a field', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const baseEvent = await lastEventId(t.id);
    const first = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { description: 'From Anson' },
    });
    // An older proposal on the same field that a newer one did not supersede (written directly).
    const stale = await seedProposal(db, {
      boardId: t.id,
      command: 'item.update',
      input: { itemId: item.itemId, expectedVersion: 1, changes: { description: 'Stale' } },
      actionTypes: ['edit_text'],
      decidingActionType: 'edit_text',
      itemId: item.itemId,
      baseVersion: 1,
      baseEventId: baseEvent,
      preview: [{ field: 'description', from: '', to: 'Stale' }],
    });
    applied(await f.exec('proposal.accept', { proposalId: first }, f.user(U.owner), t.key));
    const view = (await listProposals(poolQueryable(db.app), t.id, { limit: 10 })).find(
      (p) => p.id === stale,
    );
    expect(view?.conflict?.fields).toMatchObject([
      {
        field: 'description',
        proposed: 'Stale',
        current: 'From Anson',
        changedBy: { type: 'anson', id: ANSON_USER_ID, approvedBy: U.owner },
      },
    ]);
  });

  it('treats an atomic command as one field: a move conflicts when the column changed', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const cols = await f.rows<{ id: string }>(
      'select id from columns where board_id = $1 order by rank',
      [t.id],
    );
    const [c1, c2] = [cols[1]?.id, cols[2]?.id];
    const id = await f.propose(t, 'item.move', {
      itemId: item.itemId,
      expectedVersion: 1,
      columnId: c1,
    });
    applied(
      await f.exec(
        'item.move',
        { itemId: item.itemId, expectedVersion: 1, columnId: c2 },
        f.user(U.owner),
        t.key,
      ),
    );
    const [view] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(view?.conflict?.fields).toMatchObject([
      { field: 'columnId', proposed: c1, current: c2, changedBy: { type: 'user', id: U.owner } },
    ]);
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'version_conflict',
    );
    expect((await itemRow(item.itemId)).column_id).toBe(c2);
    applied(await f.exec('proposal.accept', { proposalId: id, overwrite: true }, member(), t.key));
    expect((await itemRow(item.itemId)).column_id).toBe(c1);
  });

  it('reports a stored command that cannot run now as its own error, and stays pending', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'T' },
    });
    applied(
      await f.exec(
        'item.archive',
        { itemId: item.itemId, expectedVersion: 1 },
        f.user(U.owner),
        t.key,
      ),
    );
    const before = await lastEventId(t.id);
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect((await f.proposal(id)).status).toBe('pending');
    expect(await lastEventId(t.id)).toBe(before);
  });

  it('keeps the stored command’s own version check for a command that is not on an item', async () => {
    const t = await f.teamBoard();
    const created = applied(
      await f.exec('sprint.create', { startDate: '2026-09-07' }, f.user(U.owner), t.key),
    ).value as { sprintId: string };
    const id = await f.propose(t, 'sprint.update', {
      sprintId: created.sprintId,
      expectedVersion: 1,
      name: 'Proposed name',
    });
    applied(
      await f.exec(
        'sprint.update',
        { sprintId: created.sprintId, expectedVersion: 1, goal: 'A goal' },
        f.user(U.owner),
        t.key,
      ),
    );
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    expect(res).toMatchObject({ ok: false, error: { code: 'version_conflict' } });
    expect((await f.proposal(id)).status).toBe('pending');
  });
});

describe('batches (REQ-AUTO-08)', () => {
  const titleProposal = async (t: Board, itemId: string, title: string, version = 1) =>
    f.propose(t, 'item.update', { itemId, expectedVersion: version, changes: { title } });
  const call = (t: Board, userId = U.member) => ({
    pool: db.app,
    clock: f.clock,
    requestId: 'req-batch',
    boardKey: t.key,
    userId,
    instanceRole: 'user' as const,
  });

  it('accepts in creation order, whatever order the ids were given in', async () => {
    const t = await f.teamBoard();
    const a = await f.newItem(t);
    const b = await f.newItem(t);
    const c = await f.newItem(t);
    const pa = await titleProposal(t, a.itemId, 'A1');
    const pb = await titleProposal(t, b.itemId, 'B1');
    const pc = await titleProposal(t, c.itemId, 'C1');
    const res = await acceptBatch(call(t), [pc, pa, pb]);
    expect(res.ok).toBe(true);
    const results = res.ok ? res.value : [];
    expect(results.map((r) => [r.proposalId, r.status])).toEqual([
      [pa, 'accepted'],
      [pb, 'accepted'],
      [pc, 'accepted'],
    ]);
    for (const r of results) expect(r.eventIds?.length).toBeGreaterThan(0);
    // One transaction each: the accept events of the three come in the same order.
    const accepted = (await f.events(t.id)).filter((e) => e.type === 'proposal.accepted');
    expect(accepted.map((e) => e.entity_id)).toEqual([pa, pb, pc]);
    expect((await itemRow(c.itemId)).title).toBe('C1');
  });

  it('reports a conflict and a failure per proposal and carries on with the rest', async () => {
    const t = await f.teamBoard();
    const a = await f.newItem(t);
    const b = await f.newItem(t);
    const c = await f.newItem(t);
    const d = await f.newItem(t);
    const pa = await titleProposal(t, a.itemId, 'A1');
    const pb = await titleProposal(t, b.itemId, 'B1');
    const pc = await titleProposal(t, c.itemId, 'C1');
    const pd = await titleProposal(t, d.itemId, 'D1');
    // b: the title changed meanwhile (conflict). c: archived meanwhile (failure). d: decided.
    applied(
      await f.exec(
        'item.update',
        { itemId: b.itemId, expectedVersion: 1, changes: { title: 'B by hand' } },
        f.user(U.owner),
        t.key,
      ),
    );
    applied(
      await f.exec(
        'item.archive',
        { itemId: c.itemId, expectedVersion: 1 },
        f.user(U.owner),
        t.key,
      ),
    );
    applied(await f.exec('proposal.reject', { proposalId: pd }, member(), t.key));
    const unknown = randomUUID();
    const res = await acceptBatch(call(t), [pa, pb, pc, pd, unknown]);
    const results = res.ok ? res.value : [];
    expect(results.map((r) => [r.proposalId, r.status, r.error?.code])).toEqual([
      [pa, 'accepted', undefined],
      [pb, 'conflict', 'version_conflict'],
      [pc, 'failure', 'invalid_state'],
      [pd, 'failure', 'invalid_state'],
      [unknown, 'failure', 'not_found'],
    ]);
    expect(
      (await Promise.all([pa, pb, pc, pd].map((id) => f.proposal(id)))).map((p) => p.status),
    ).toEqual(['accepted', 'pending', 'pending', 'rejected']);
    expect((await itemRow(a.itemId)).title).toBe('A1');
    expect((await itemRow(b.itemId)).title).toBe('B by hand');
  });

  it('rejects the batch with one reason, and ignores ids of another board', async () => {
    const t = await f.teamBoard();
    const other = await f.teamBoard();
    const a = await f.newItem(t);
    const o = await f.newItem(other);
    const pa = await titleProposal(t, a.itemId, 'A1');
    const po = await titleProposal(other, o.itemId, 'O1');
    const res = await rejectBatch(call(t), [pa, po], 'Not now');
    const results = res.ok ? res.value : [];
    expect(results.map((r) => [r.proposalId, r.status, r.error?.code])).toEqual([
      [pa, 'rejected', undefined],
      [po, 'failure', 'not_found'],
    ]);
    expect(await f.proposal(pa)).toMatchObject({
      status: 'rejected',
      decision: { rejectReason: 'Not now' },
    });
    expect((await f.proposal(po)).status).toBe('pending');
    expect((await itemRow(a.itemId)).title).toBe('A story');
  });

  it('is refused for a viewer, a stranger and an unknown board; each proposal reports the error', async () => {
    const t = await f.teamBoard();
    const a = await f.newItem(t);
    const pa = await titleProposal(t, a.itemId, 'A1');
    const viewer = await acceptBatch(call(t, U.viewer), [pa]);
    expect(viewer.ok && viewer.value[0]).toMatchObject({
      status: 'failure',
      error: { code: 'forbidden' },
    });
    const stranger = await acceptBatch(call(t, U.stranger), [pa]);
    expect(stranger).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const missing = await rejectBatch({ ...call(t), boardKey: 'NOSUCH' }, [pa]);
    expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect((await f.proposal(pa)).status).toBe('pending');
  });
});

describe('expiry', () => {
  const proposeTitle = async (t: Board, itemId: string, title: string) =>
    f.propose(t, 'item.update', { itemId, expectedVersion: 1, changes: { title } });
  const system = { type: 'system', job: 'housekeeping' } as const;

  it('expires a pending proposal of 14 days or more, as the system, and not a younger one', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeTitle(t, item.itemId, 'Old');
    const young = await f.exec('proposal.expire', { proposalId: id }, system, t.key);
    expect(failed(young)).toBe('invalid_state');
    expect((await f.proposal(id)).status).toBe('pending');
    f.clock.advance(14 * DAY_MS - 1);
    expect(failed(await f.exec('proposal.expire', { proposalId: id }, system, t.key))).toBe(
      'invalid_state',
    );
    f.clock.advance(1);
    const before = await lastEventId(t.id);
    applied(await f.exec('proposal.expire', { proposalId: id }, system, t.key));
    expect(await f.proposal(id)).toMatchObject({ status: 'expired', decided_by: null });
    const events = await f.events(t.id, before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'proposal.expired',
      entity_id: id,
      actor_type: 'system',
      item_id: null,
    });
    // Final: neither a person nor a second run changes it.
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect(failed(await f.exec('proposal.reject', { proposalId: id }, member(), t.key))).toBe(
      'invalid_state',
    );
    expect(failed(await f.exec('proposal.expire', { proposalId: id }, system, t.key))).toBe(
      'invalid_state',
    );
  });

  it('is for the system only', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await proposeTitle(t, item.itemId, 'Old');
    f.clock.advance(15 * DAY_MS);
    for (const actor of [f.user(U.owner), f.user(U.admin, 'admin'), f.anson()]) {
      expect(failed(await f.exec('proposal.expire', { proposalId: id }, actor, t.key))).toBe(
        'forbidden',
      );
    }
    expect((await f.proposal(id)).status).toBe('pending');
  });

  it('sweeps the stale pending proposals of every active board and leaves the rest', async () => {
    const t = await f.teamBoard();
    const archived = await f.teamBoard();
    const [i1, i2, i3] = [await f.newItem(t), await f.newItem(t), await f.newItem(t)];
    const ai = await f.newItem(archived);
    const oldOne = await proposeTitle(t, i1.itemId, 'Old one');
    const decided = await proposeTitle(t, i2.itemId, 'Decided');
    applied(await f.exec('proposal.reject', { proposalId: decided }, member(), t.key));
    const onArchived = await proposeTitle(archived, ai.itemId, 'Archived board');
    f.clock.advance(10 * DAY_MS);
    const newer = await proposeTitle(t, i3.itemId, 'Newer');
    f.clock.advance(4 * DAY_MS);
    await db.owner.query('update boards set archived_at = now() where id = $1', [archived.id]);
    // Only boards that are not archived are swept; the fresh one is 4 days old.
    const first = await expireStaleProposals({ pool: db.app, clock: f.clock, requestId: 'sweep' });
    expect(first.failed).toBe(0);
    expect(first.expired).toBeGreaterThanOrEqual(1);
    expect((await f.proposal(oldOne)).status).toBe('expired');
    expect((await f.proposal(decided)).status).toBe('rejected');
    expect((await f.proposal(newer)).status).toBe('pending');
    expect((await f.proposal(onArchived)).status).toBe('pending');
    f.clock.advance(10 * DAY_MS);
    const second = await expireStaleProposals({
      pool: db.app,
      clock: f.clock,
      requestId: 'sweep',
      job: 'nightly',
      limit: 1000,
    });
    expect(second.failed).toBe(0);
    expect((await f.proposal(newer)).status).toBe('expired');
    const evt = (await f.events(t.id)).filter(
      (e) => e.entity_id === newer && e.type === 'proposal.expired',
    );
    expect(evt[0]).toMatchObject({ actor_type: 'system', trigger_ref: 'nightly' });
    await db.owner.query('update boards set archived_at = null where id = $1', [archived.id]);
  });
});

describe('proposals by the system', () => {
  const registry = createRegistry([...COMMAND_DEFINITIONS, proposable, ansonOwnerOnly]);
  const system = { type: 'system', job: 'weekly-style' } as const;
  const create = (t: Board, extra: Record<string, unknown>, actor: Actor = system) =>
    f.exec(
      'proposal.create',
      {
        commandName: 'test.proposable',
        input: {},
        summary: 'Update the style guide',
        reason: 'The weekly review found drift',
        ...extra,
      },
      actor,
      t.key,
      registry,
    );

  it('stores a proposal of the system, and an Owner accepting it runs the command as the system', async () => {
    const t = await f.teamBoard();
    const before = await lastEventId(t.id);
    const made = await create(t, {});
    const id = (applied(made).value as { proposalId: string }).proposalId;
    expect(await f.proposal(id)).toMatchObject({
      status: 'pending',
      proposed_by: 'system',
      command_name: 'test.proposable',
      action_types: ['update_style_guide'],
      deciding_action_type: 'update_style_guide',
      trigger_type: 'schedule',
      trigger_ref: 'weekly-style',
      run_id: null,
      item_id: null,
      base_version: null,
      summary: 'Update the style guide',
      reason: 'The weekly review found drift',
    });
    expect((await f.events(t.id, before)).map((e) => [e.type, e.actor_type, e.item_id])).toEqual([
      ['proposal.created', 'system', null],
    ]);
    // The command's own minRole is owner: a member cannot approve it.
    expect(
      failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key, registry)),
    ).toBe('forbidden');
    expect((await f.proposal(id)).status).toBe('pending');
    const accepted = applied(
      await f.exec('proposal.accept', { proposalId: id }, f.user(U.owner), t.key, registry),
    );
    expect(accepted.eventIds.length).toBe(2);
    const events = await f.events(t.id, before);
    const run = events.find((e) => e.type === 'test.proposed');
    expect(run).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      approved_by: U.owner,
      trigger_type: null,
      trigger_ref: 'weekly-style',
    });
    expect(events.find((e) => e.type === 'proposal.accepted')).toMatchObject({
      actor_type: 'user',
      actor_id: U.owner,
      approved_by: null,
    });
  });

  it('refuses a command that cannot be proposed, an unknown one, bad input and every other actor', async () => {
    const t = await f.teamBoard();
    const before = await lastEventId(t.id);
    for (const extra of [
      { commandName: 'item.create', input: { type: 'task', title: 'x' } },
      { commandName: 'test.ansonOwnerOnly' },
      { commandName: 'no.such.command' },
      { commandName: 'board.create' },
    ]) {
      expect(await create(t, extra)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
    expect(await create(t, { input: { stray: 1 } })).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'input.stray' }] },
    });
    for (const actor of [f.user(U.owner), f.user(U.admin, 'admin'), f.anson()]) {
      expect(failed(await create(t, {}, actor))).toBe('forbidden');
    }
    expect(await lastEventId(t.id)).toBe(before);
    expect(
      await f.scalar<number>('select count(*)::int as v from proposals where board_id = $1', [
        t.id,
      ]),
    ).toBe(0);
  });
});

describe('the state machine and its failure modes', () => {
  it('never leaves a final status once it holds one', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const mk = async (title: string) =>
      f.propose(t, 'item.update', { itemId: item.itemId, expectedVersion: 1, changes: { title } });
    // accepted
    const accepted = await mk('Accepted');
    applied(await f.exec('proposal.accept', { proposalId: accepted }, member(), t.key));
    // rejected
    const item2 = await f.newItem(t);
    const rejected = await f.propose(t, 'item.update', {
      itemId: item2.itemId,
      expectedVersion: 1,
      changes: { title: 'R' },
    });
    applied(await f.exec('proposal.reject', { proposalId: rejected }, member(), t.key));
    // superseded
    const item3 = await f.newItem(t);
    const sup = await f.propose(t, 'item.update', {
      itemId: item3.itemId,
      expectedVersion: 1,
      changes: { title: 'S1' },
    });
    await f.propose(t, 'item.update', {
      itemId: item3.itemId,
      expectedVersion: 1,
      changes: { title: 'S2' },
    });
    for (const [id, status] of [
      [accepted, 'accepted'],
      [rejected, 'rejected'],
      [sup, 'superseded'],
    ] as const) {
      const before = await lastEventId(t.id);
      for (const name of ['proposal.accept', 'proposal.reject']) {
        expect(failed(await f.exec(name, { proposalId: id }, member(), t.key))).toBe(
          'invalid_state',
        );
      }
      expect((await f.proposal(id)).status).toBe(status);
      expect(await lastEventId(t.id)).toBe(before);
    }
    expect((await itemRow(item.itemId)).title).toBe('Accepted');
    expect((await itemRow(item2.itemId)).title).toBe('A story');
  });

  it('rolls everything back when the stored command fails inside the accept', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Fine' },
    });
    // The stored text no longer passes the command's schema: the accept is a validation error.
    const res = await f.exec(
      'proposal.accept',
      { proposalId: id, edits: { title: '' } },
      member(),
      t.key,
    );
    expect(failed(res)).toBe('validation_failed');
    const row = await f.proposal(id);
    expect(row).toMatchObject({ status: 'pending', final_input: null, decision: null });
    expect((await itemRow(item.itemId)).version).toBe(1);
  });

  it('lets the runtime role update the decision columns only: never delete, never change the input', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Kept' },
    });
    await expect(db.app.query('delete from proposals where id = $1', [id])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      db.app.query(`update proposals set input = '{}'::jsonb where id = $1`, [id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.app.query(`update proposals set command_name = 'item.create' where id = $1`, [id]),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await f.proposal(id)).command_name).toBe('item.update');
  });
});

describe('concurrent decisions', () => {
  const race = async <T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> =>
    Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

  it('lets exactly one of an accept and a reject win, and writes the change at most once', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await f.teamBoard();
      const item = await f.newItem(t);
      const id = await f.propose(t, 'item.update', {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: { title: `Round ${round}` },
      });
      const [a, r] = await Promise.all([
        f.exec('proposal.accept', { proposalId: id }, member(), t.key),
        f.exec('proposal.reject', { proposalId: id }, f.user(U.owner), t.key),
      ]);
      const wins = [a, r].filter((x) => x.ok);
      expect(wins).toHaveLength(1);
      const lost = [a, r].find((x) => !x.ok);
      expect(failed(lost as CommandResult)).toBe('invalid_state');
      const row = await f.proposal(id);
      const item_ = await itemRow(item.itemId);
      if (a.ok) {
        expect(row.status).toBe('accepted');
        expect(item_).toMatchObject({ title: `Round ${round}`, version: 2 });
      } else {
        expect(row.status).toBe('rejected');
        expect(item_).toMatchObject({ title: 'A story', version: 1 });
      }
      const decided = (await f.events(t.id)).filter((e) =>
        ['proposal.accepted', 'proposal.rejected'].includes(e.type),
      );
      expect(decided).toHaveLength(1);
    }
  });

  it('runs a command once when the same proposal is accepted many times at once', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Once' },
    });
    const results = await race(6, (i) =>
      f.exec(
        'proposal.accept',
        { proposalId: id },
        f.user(i % 2 === 0 ? U.member : U.owner),
        t.key,
      ),
    );
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => !x.ok).every((x) => failed(x) === 'invalid_state')).toBe(true);
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'Once', version: 2 });
    expect(
      (await f.events(t.id)).filter((e) => e.type === 'item.updated' && e.item_id === item.itemId),
    ).toHaveLength(1);
  });

  it('lets exactly one of an accept and an expiry win', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Late' },
    });
    f.clock.advance(15 * DAY_MS);
    const [a, e] = await Promise.all([
      f.exec('proposal.accept', { proposalId: id }, member(), t.key),
      f.exec('proposal.expire', { proposalId: id }, { type: 'system', job: 'housekeeping' }, t.key),
    ]);
    expect([a, e].filter((x) => x.ok)).toHaveLength(1);
    const row = await f.proposal(id);
    expect(row.status).toBe(a.ok ? 'accepted' : 'expired');
    expect((await itemRow(item.itemId)).title).toBe(a.ok ? 'Late' : 'A story');
  });

  it('keeps two batches that name the same proposals from running anything twice', async () => {
    const t = await f.teamBoard();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const item = await f.newItem(t);
      ids.push(
        await f.propose(t, 'item.update', {
          itemId: item.itemId,
          expectedVersion: 1,
          changes: { title: `B${i}` },
        }),
      );
    }
    const call = (userId: string) => ({
      pool: db.app,
      clock: f.clock,
      requestId: 'req-race',
      boardKey: t.key,
      userId,
      instanceRole: 'user' as const,
    });
    const [x, y] = await Promise.all([
      acceptBatch(call(U.member), ids),
      rejectBatch(call(U.owner), ids),
    ]);
    const all = [...(x.ok ? x.value : []), ...(y.ok ? y.value : [])];
    for (const id of ids) {
      const mine = all.filter((r) => r.proposalId === id);
      expect(mine.filter((r) => r.status === 'accepted' || r.status === 'rejected')).toHaveLength(
        1,
      );
      expect(['accepted', 'rejected']).toContain((await f.proposal(id)).status);
    }
    const updated = (await f.events(t.id)).filter((e) => e.type === 'item.updated');
    const accepted = (await Promise.all(ids.map((id) => f.proposal(id)))).filter(
      (p) => p.status === 'accepted',
    );
    expect(updated).toHaveLength(accepted.length);
  });
});

describe('keys that were a no-op when the proposal was made', () => {
  const setup = async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t, 'story', { points: 5 });
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'New title', points: 5 },
    });
    // The preview shows only what changes: points stay out of it.
    expect((await f.proposal(id)).preview.map((d) => d.field)).toEqual(['title']);
    const edit = (changes: Record<string, unknown>, version: number) =>
      f.exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: version, changes },
        f.user(U.owner),
        t.key,
      );
    return { t, item, id, edit };
  };

  it('is a conflict when someone changed that key meanwhile, and is dropped', async () => {
    const { t, item, id, edit } = await setup();
    applied(await edit({ points: 8 }, 1));
    const [view] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(view?.conflict).toMatchObject({
      baseVersion: 1,
      currentVersion: 2,
      fields: [
        {
          field: 'points',
          proposed: 5,
          current: 8,
          changedBy: { type: 'user', id: U.owner },
        },
      ],
    });
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    expect(applied(res).value).toMatchObject({ applied: ['title'], dropped: ['points'] });
    // The person's 8 is kept.
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'New title', points: '8.0' });
  });

  it('applies that key over the change with overwrite', async () => {
    const { t, item, id, edit } = await setup();
    applied(await edit({ points: 8 }, 1));
    applied(await f.exec('proposal.accept', { proposalId: id, overwrite: true }, member(), t.key));
    expect(await itemRow(item.itemId)).toMatchObject({ title: 'New title', points: '5.0' });
  });

  it('is no conflict while that key is unchanged, or was changed back to the proposed value', async () => {
    const { t, item, id, edit } = await setup();
    applied(await edit({ priority: 'low' }, 1));
    applied(await edit({ points: 8 }, 2));
    applied(await edit({ points: 5 }, 3));
    const [view] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(view?.conflict).toMatchObject({ baseVersion: 1, currentVersion: 4, fields: [] });
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    expect(applied(res).value).toMatchObject({ applied: ['title', 'points'], dropped: [] });
    expect(await itemRow(item.itemId)).toMatchObject({
      title: 'New title',
      points: '5.0',
      priority: 'low',
    });
  });

  it('is a version_conflict when the only keys left are ones that changed', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t, 'story', { points: 5 });
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { points: 5, title: 'A story' },
    });
    // Everything was a no-op: the preview is empty, and a later change still conflicts.
    expect((await f.proposal(id)).preview).toEqual([]);
    applied(
      await f.exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: 1, changes: { points: 8, title: 'Mine' } },
        f.user(U.owner),
        t.key,
      ),
    );
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'version_conflict',
    );
    expect((await f.proposal(id)).status).toBe('pending');
  });
});

describe('keys that belong together', () => {
  const columnsOf = (t: Board) =>
    f.rows<{ id: string }>('select id from columns where board_id = $1 order by rank', [t.id]);

  it('drops the whole move, as a conflict, when the item was moved elsewhere meanwhile', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const anchor = await f.newItem(t);
    const [, c1, c2] = (await columnsOf(t)).map((c) => c.id);
    const id = await f.propose(t, 'item.move', {
      itemId: item.itemId,
      expectedVersion: 1,
      columnId: c1,
      position: { afterItemId: anchor.itemId },
    });
    // Another person moves the item to c2, with no position.
    applied(
      await f.exec(
        'item.move',
        { itemId: item.itemId, expectedVersion: 1, columnId: c2 },
        f.user(U.owner),
        t.key,
      ),
    );
    const before = await lastEventId(t.id);
    const res = await f.exec('proposal.accept', { proposalId: id }, member(), t.key);
    // Not a validation error for the missing column: a conflict, and nothing happened.
    expect(res).toMatchObject({ ok: false, error: { code: 'version_conflict' } });
    expect(await lastEventId(t.id)).toBe(before);
    expect((await f.proposal(id)).status).toBe('pending');
    expect((await itemRow(item.itemId)).column_id).toBe(c2);
    // In a batch it is a conflict, too.
    const batch = await acceptBatch(
      {
        pool: db.app,
        clock: f.clock,
        requestId: 'req-group',
        boardKey: t.key,
        userId: U.member,
        instanceRole: 'user',
      },
      [id],
    );
    expect(batch.ok && batch.value[0]).toMatchObject({ status: 'conflict' });
    // With overwrite the move happens, column and position together.
    applied(await f.exec('proposal.accept', { proposalId: id, overwrite: true }, member(), t.key));
    expect((await itemRow(item.itemId)).column_id).toBe(c1);
  });

  it('refuses fields that name part of a move, or leave out its column', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const anchor = await f.newItem(t);
    const [, c1] = (await columnsOf(t)).map((c) => c.id);
    const id = await f.propose(t, 'item.move', {
      itemId: item.itemId,
      expectedVersion: 1,
      columnId: c1,
      position: { afterItemId: anchor.itemId },
    });
    for (const fields of [['columnId'], ['position']]) {
      const res = await f.exec('proposal.accept', { proposalId: id, fields }, member(), t.key);
      expect(failed(res)).toBe('validation_failed');
      expect(fieldProblems(res).map(([path]) => path)).toEqual(['fields']);
      expect(fieldProblems(res)[0]?.[1]).toContain('column and position');
    }
    applied(
      await f.exec(
        'proposal.accept',
        { proposalId: id, fields: ['position', 'columnId'] },
        member(),
        t.key,
      ),
    );
    expect((await itemRow(item.itemId)).column_id).toBe(c1);
  });

  it('accepts a draft create only with its type and title', async () => {
    const t = await f.teamBoard();
    const id = await f.propose(t, 'item.create', {
      type: 'story',
      title: 'Draft',
      description: 'Text',
      points: 3,
    });
    const bad = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['description'] },
      member(),
      t.key,
    );
    expect(bad).toMatchObject({
      ok: false,
      error: {
        code: 'validation_failed',
        fields: [{ path: 'fields', message: 'must include type and title (type, title)' }],
      },
    });
    const split = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['type', 'description'] },
      member(),
      t.key,
    );
    expect(failed(split)).toBe('validation_failed');
    expect(fieldProblems(split)[0]?.[1]).toContain('together');
    const res = await f.exec(
      'proposal.accept',
      { proposalId: id, fields: ['type', 'title', 'description'] },
      member(),
      t.key,
    );
    const created = (applied(res).value as { result: { itemId: string } }).result;
    // Points were left out.
    expect(await itemRow(created.itemId)).toMatchObject({
      title: 'Draft',
      description: 'Text',
      points: null,
    });
    expect((await f.proposal(id)).decision).toMatchObject({
      fields: ['type', 'title', 'description'],
    });
  });

  it('accepts a new sprint only with its start date, and a capacity only with both numbers', async () => {
    const t = await f.teamBoard();
    const create = await f.propose(t, 'sprint.create', {
      name: 'Sprint X',
      goal: 'A goal',
      startDate: '2027-01-04',
      endDate: '2027-01-15',
    });
    const noDate = await f.exec(
      'proposal.accept',
      { proposalId: create, fields: ['name', 'goal'] },
      member(),
      t.key,
    );
    expect(noDate).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'fields' }] },
    });
    applied(
      await f.exec(
        'proposal.accept',
        { proposalId: create, fields: ['startDate', 'name'] },
        member(),
        t.key,
      ),
    );
    const [sprint] = await f.rows<{ id: string; name: string; goal: string | null }>(
      'select id, name, goal from sprints where board_id = $1',
      [t.id],
    );
    expect(sprint).toMatchObject({ name: 'Sprint X' });

    const capacity = await f.propose(t, 'sprint.setCapacity', {
      sprintId: sprint?.id,
      userId: U.member,
      daysOff: 2,
      focusFactor: 0.8,
    });
    for (const fields of [['daysOff'], ['focusFactor']]) {
      const res = await f.exec(
        'proposal.accept',
        { proposalId: capacity, fields },
        member(),
        t.key,
      );
      expect(failed(res)).toBe('validation_failed');
      expect(fieldProblems(res)[0]?.[1]).toContain('days off and focus factor');
    }
    applied(
      await f.exec(
        'proposal.accept',
        { proposalId: capacity, fields: ['focusFactor', 'daysOff'] },
        member(),
        t.key,
      ),
    );
    expect((await f.proposal(capacity)).status).toBe('accepted');
  });
});

describe('overwrite on sprints and comments', () => {
  it('applies a stale sprint proposal only with overwrite', async () => {
    const t = await f.teamBoard();
    const created = applied(
      await f.exec('sprint.create', { startDate: '2027-02-01' }, f.user(U.owner), t.key),
    ).value as { sprintId: string };
    const id = await f.propose(t, 'sprint.update', {
      sprintId: created.sprintId,
      expectedVersion: 1,
      name: 'Proposed name',
    });
    applied(
      await f.exec(
        'sprint.update',
        { sprintId: created.sprintId, expectedVersion: 1, goal: 'A goal' },
        f.user(U.owner),
        t.key,
      ),
    );
    expect(failed(await f.exec('proposal.accept', { proposalId: id }, member(), t.key))).toBe(
      'version_conflict',
    );
    applied(await f.exec('proposal.accept', { proposalId: id, overwrite: true }, member(), t.key));
    expect(
      await f.rows('select name, goal, version from sprints where id = $1', [created.sprintId]),
    ).toEqual([{ name: 'Proposed name', goal: 'A goal', version: 3 }]);
  });
});

describe('overwrite skips the version check only on commands that declare overwriteSkipsVersion', () => {
  // Two commands on the board's own version (not an item, so nothing re-reads the version for the
  // person): one of the production kind, which keeps its check, and one that opts in.
  const renameSkips = defineCommand({
    name: 'test.renameSkips',
    input: rename.input,
    minRole: 'member',
    ansonAllowed: true,
    overwriteSkipsVersion: true,
    actionTypes: () => ['pin_chart'],
    load: (tx, ctx, input) => rename.load(tx, ctx, input),
    versionOf: (input, state) => rename.versionOf(input, state),
    run: (tx, ctx, input, state) => rename.run(tx, ctx, input, state),
  });
  const registry = createRegistry([...COMMAND_DEFINITIONS, rename, renameSkips]);
  const boardRow = async (t: Board) =>
    (
      await f.rows<{ name: string; version: number }>(
        'select name, version from boards where id = $1',
        [t.id],
      )
    )[0] as { name: string; version: number };

  async function staleProposal(t: Board, command: string): Promise<string> {
    const before = await boardRow(t);
    const id = await seedProposal(db, {
      boardId: t.id,
      command,
      input: { name: 'Proposed name', expectedVersion: before.version },
    });
    // Someone renames the board after Anson looked: the stored expectedVersion is stale.
    applied(
      await f.exec(
        'test.rename',
        { name: 'Renamed by a person', expectedVersion: before.version },
        f.user(U.owner),
        t.key,
        registry,
      ),
    );
    return id;
  }
  const accept = (t: Board, id: string, overwrite?: boolean) =>
    f.exec(
      'proposal.accept',
      { proposalId: id, ...(overwrite === undefined ? {} : { overwrite }) },
      member(),
      t.key,
      registry,
    );

  it('keeps the check of a command that does not declare it, overwrite or not', async () => {
    const t = await f.teamBoard();
    const id = await staleProposal(t, 'test.rename');
    expect(failed(await accept(t, id))).toBe('version_conflict');
    expect(failed(await accept(t, id, true))).toBe('version_conflict');
    expect(await boardRow(t)).toMatchObject({ name: 'Renamed by a person' });
    expect((await f.proposal(id)).status).toBe('pending');
  });

  it('skips the check of a command that declares it, and only when the person overwrites', async () => {
    const t = await f.teamBoard();
    const id = await staleProposal(t, 'test.renameSkips');
    expect(failed(await accept(t, id))).toBe('version_conflict');
    expect(failed(await accept(t, id, false))).toBe('version_conflict');
    expect(await boardRow(t)).toMatchObject({ name: 'Renamed by a person' });
    applied(await accept(t, id, true));
    expect(await boardRow(t)).toMatchObject({ name: 'Proposed name' });
    expect((await f.proposal(id)).status).toBe('accepted');
  });

  it('still refuses an approver below the stored command minRole (Anson proposal, Owner-only command)', async () => {
    const t = await f.teamBoard();
    const registry2 = createRegistry([...COMMAND_DEFINITIONS, ansonOwnerOnly]);
    const id = await seedProposal(db, { boardId: t.id, command: 'test.ansonOwnerOnly', input: {} });
    const asMember = await f.exec(
      'proposal.accept',
      { proposalId: id },
      member(),
      t.key,
      registry2,
    );
    expect(failed(asMember)).toBe('forbidden');
    expect((await f.proposal(id)).status).toBe('pending');
    applied(await f.exec('proposal.accept', { proposalId: id }, f.user(U.owner), t.key, registry2));
    expect((await f.proposal(id)).status).toBe('accepted');
  });
});

describe('supersede and criteria', () => {
  it('lets two toggles of different criteria stand, and supersedes a toggle of the same one', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t, 'story', { criteria: [{ text: 'One' }, { text: 'Two' }] });
    const [{ criteria }] = (await f.rows<{ criteria: { id: string }[] }>(
      'select criteria from items where id = $1',
      [item.itemId],
    )) as [{ criteria: { id: string }[] }];
    const [a, b] = criteria.map((c) => c.id);
    const toggle = (criterionId: string | undefined, done = true) =>
      f.propose(t, 'item.toggleCriterion', {
        itemId: item.itemId,
        expectedVersion: 1,
        criterionId,
        done,
      });
    const first = await toggle(a);
    const second = await toggle(b);
    expect([(await f.proposal(first)).status, (await f.proposal(second)).status]).toEqual([
      'pending',
      'pending',
    ]);
    expect((await f.proposal(first)).preview[0]).toMatchObject({ field: 'criteria', target: a });
    // The same criterion again replaces the first toggle of it.
    const third = await toggle(a);
    expect((await f.proposal(first)).status).toBe('superseded');
    expect((await f.proposal(second)).status).toBe('pending');
    // Accepting the toggle of criterion a does not conflict with the pending toggle of b.
    applied(await f.exec('proposal.accept', { proposalId: third }, member(), t.key));
    const [view] = (await listProposals(poolQueryable(db.app), t.id, { limit: 10 })).filter(
      (p) => p.id === second,
    );
    expect(view?.conflict).toMatchObject({ fields: [] });
    applied(await f.exec('proposal.accept', { proposalId: second }, member(), t.key));
    const [row] = await f.rows<{ criteria: { id: string; done: boolean }[] }>(
      'select criteria from items where id = $1',
      [item.itemId],
    );
    expect(row?.criteria.map((c) => [c.id, c.done])).toEqual([
      [a, true],
      [b, true],
    ]);
  });

  it('keeps accept and a superseding create from running into each other', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await f.teamBoard();
      const item = await f.newItem(t);
      const first = await f.propose(t, 'item.update', {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: { title: `First ${round}` },
      });
      const secondRun = randomUUID();
      await ensureRun(db, t.id, secondRun);
      const [accepted, second] = await Promise.all([
        f.exec('proposal.accept', { proposalId: first }, member(), t.key),
        f.exec(
          'item.update',
          { itemId: item.itemId, expectedVersion: 1, changes: { title: `Second ${round}` } },
          f.anson(secondRun),
          t.key,
        ),
      ]);
      // Whichever came first under the board lock decided; no error, no deadlock, one outcome each.
      const firstRow = await f.proposal(first);
      if (accepted.ok) {
        // The accept came first: the item is at version 2, so the second call is stale.
        expect(failed(second)).toBe('version_conflict');
        expect(firstRow.status).toBe('accepted');
        expect((await itemRow(item.itemId)).title).toBe(`First ${round}`);
      } else {
        // The second proposal superseded the first before it was accepted.
        expect(second.ok && second.value.status).toBe('proposed');
        expect(failed(accepted)).toBe('invalid_state');
        expect(firstRow.status).toBe('superseded');
        expect((await itemRow(item.itemId)).title).toBe('A story');
      }
      const pendingCount = await f.scalar<number>(
        `select count(*)::int as v from proposals where board_id = $1 and status = 'pending'`,
        [t.id],
      );
      expect(pendingCount).toBe(accepted.ok ? 0 : 1);
    }
  });
});

describe('the list reads one snapshot', () => {
  it('sees one committed state from the first statement to the last', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const seen = await withSnapshot(db.app, async (snap) => {
      const first = await snap.query<{ version: number }>(
        'select version from items where id = $1',
        [item.itemId],
      );
      // Committed by another connection while the snapshot is open.
      applied(
        await f.exec(
          'item.update',
          { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Meanwhile' } },
          f.user(U.owner),
          t.key,
        ),
      );
      const second = await snap.query<{ version: number; title: string }>(
        'select version, title from items where id = $1',
        [item.itemId],
      );
      return [first[0]?.version, second[0]?.version, second[0]?.title];
    });
    expect(seen).toEqual([1, 1, 'A story']);
    expect((await itemRow(item.itemId)).version).toBe(2);
    await expect(
      withSnapshot(db.app, (snap) => snap.query(`update items set title = 'x'`)),
    ).rejects.toMatchObject({ code: '25006' });
    // The connection went back to the pool in a usable state.
    expect(await f.scalar<number>('select 1 as v')).toBe(1);
  });
});

describe('what the approver edited is what is compared', () => {
  it('is a conflict when the person set the stored value but the approver edits to another', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'X' },
    });
    applied(
      await f.exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: 1, changes: { title: 'X' } },
        f.user(U.owner),
        t.key,
      ),
    );
    // As stored, the proposal wants what the title already is: no conflict to show.
    const [stored] = await listProposals(poolQueryable(db.app), t.id, { limit: 10 });
    expect(stored?.conflict).toMatchObject({ fields: [] });
    // Edited to Z it would replace the person's X: that is a conflict, and overwrite is needed.
    const edited = await f.exec(
      'proposal.accept',
      { proposalId: id, edits: { title: 'Z' } },
      member(),
      t.key,
    );
    expect(failed(edited)).toBe('version_conflict');
    expect((await itemRow(item.itemId)).title).toBe('X');
    expect((await f.proposal(id)).status).toBe('pending');
    applied(
      await f.exec(
        'proposal.accept',
        { proposalId: id, edits: { title: 'Z' }, overwrite: true },
        member(),
        t.key,
      ),
    );
    expect((await itemRow(item.itemId)).title).toBe('Z');
  });
});

describe('the version check cannot be skipped from outside', () => {
  it('still returns version_conflict for a stale sprint when the context carries skipVersionCheck', async () => {
    const t = await f.teamBoard();
    const created = applied(
      await f.exec('sprint.create', { startDate: '2027-03-01' }, f.user(U.owner), t.key),
    ).value as { sprintId: string };
    applied(
      await f.exec(
        'sprint.update',
        { sprintId: created.sprintId, expectedVersion: 1, goal: 'First' },
        f.user(U.owner),
        t.key,
      ),
    );
    const ctx = {
      actor: f.user(U.owner),
      boardKey: t.key,
      clock: f.clock,
      requestId: 'req-skip',
      pool: db.app,
      // Not a field of a command context: a cast hands it in anyway.
      skipVersionCheck: true,
    } as unknown as CommandContext;
    const res = await executeCommand(
      'sprint.update',
      { sprintId: created.sprintId, expectedVersion: 1, goal: 'Stale' },
      ctx,
      commandRegistry,
    );
    expect(failed(res)).toBe('version_conflict');
    const rows = await f.rows<{ goal: string }>('select goal from sprints where id = $1', [
      created.sprintId,
    ]);
    expect(rows[0]?.goal).toBe('First');
  });
});
