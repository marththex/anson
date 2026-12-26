import { randomUUID } from 'node:crypto';
import { ANSON_USER_ID } from '../../src/shared/anson';
import type { Actor } from '../../src/server/commands/types';
import type { CommandError } from '../../src/shared/errors';
import { MAX_RUN_EVENTS } from '../../src/server/domain/activity';
import { undoneSql } from '../../src/server/domain/undone';
import { call, errorOf, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { ensureRun } from '../support/proposals';
import { addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';

/**
 * `undo.run` and "What Anson did" (P3-17; design 4.4 and 5.2; REQ-CMD-07, REQ-AUTO-05). Real
 * Postgres, boards made by `board.create`, Anson's own calls through the pipeline.
 */

const U = userIds('1c');
let db: TestDb;
let f: ProposalFixture;
let api: ApiHarness;
const sessions: Record<keyof typeof U, Session> = {} as never;

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  await addUsers(db, U, 'ur');
  f = createFixture(db, U, 'UR');
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) {
    sessions[name] = await signIn(db, U[name]);
  }
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

const member: Actor = { type: 'user', userId: U.member, instanceRole: 'user' };
const owner: Actor = { type: 'user', userId: U.owner, instanceRole: 'user' };
const viewer: Actor = { type: 'user', userId: U.viewer, instanceRole: 'user' };
const stranger: Actor = { type: 'user', userId: U.stranger, instanceRole: 'user' };
const admin: Actor = { type: 'user', userId: U.admin, instanceRole: 'admin' };

/** A board where Anson may apply everything (no proposals unless a test asks for one). */
async function board(): Promise<Board> {
  const t = await f.teamBoard('autopilot');
  await ansonMayDoAnything(db, t.id);
  return t;
}

async function must<T = Record<string, unknown>>(
  t: Board,
  name: string,
  input: unknown,
  actor: Actor,
): Promise<T> {
  const res = await f.exec(name, input, actor, t.key);
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`${name}: ${res.ok ? 'proposed' : `${res.error.code} ${res.error.message}`}`);
  }
  return res.value.value as T;
}

async function fails(t: Board, name: string, input: unknown, actor: Actor): Promise<CommandError> {
  const res = await f.exec(name, input, actor, t.key);
  if (res.ok) throw new Error(`${name} was expected to fail`);
  return res.error;
}

interface UndoRunValue {
  runId: string;
  undoneEventIds: number[];
  skipped: { eventId: number; fields: string[] }[];
  skippedEvents: { eventId: number; type: string; reason: string }[];
}
const undoRun = (t: Board, runId: string, actor: Actor = member) =>
  must<UndoRunValue>(t, 'undo.run', { runId }, actor);

interface ItemRow {
  title: string;
  points: string | null;
  archived_at: Date | null;
  column_id: string;
  version: number;
}
async function item(id: string): Promise<ItemRow> {
  const rows = await f.rows<ItemRow>(
    'select title, points, archived_at, column_id, version from items where id = $1',
    [id],
  );
  return rows[0] as ItemRow;
}

const columnId = async (t: Board, name: string): Promise<string> =>
  f.scalar<string>('select id as v from columns where board_id = $1 and name = $2', [t.id, name]);

/** Anson creates an item (v1), then sets its title and points (v2), then moves it (v3). Returns
 * the item id; the run's events are create, update, move. */
async function ansonRun(t: Board, runId: string, title = 'Draft'): Promise<string> {
  const anson = f.anson(runId, `Because of ${title}`);
  const made = await must<{ itemId: string }>(t, 'item.create', { type: 'story', title }, anson);
  await must(
    t,
    'item.update',
    { itemId: made.itemId, expectedVersion: 1, changes: { title: `${title} v2`, points: 3 } },
    anson,
  );
  await must(
    t,
    'item.move',
    { itemId: made.itemId, expectedVersion: 2, columnId: await columnId(t, 'In Progress') },
    anson,
  );
  return made.itemId;
}

const lastEventId = (t: Board): Promise<number> =>
  f.scalar<number>('select coalesce(max(id), 0)::int as v from events where board_id = $1', [t.id]);

interface Row {
  id: string;
  type: string;
  actor_type: string;
  actor_id: string | null;
  approved_by: string | null;
  trigger_type: string | null;
  trigger_ref: string | null;
  reason: string | null;
  run_id: string | null;
  undo_of: string | null;
  command_id: string;
  undoable: boolean;
}
const eventsAfter = (t: Board, after: number): Promise<Row[]> =>
  f.rows<Row>(
    `select id::text as id, type, actor_type, actor_id, approved_by, trigger_type, trigger_ref,
            reason, run_id, undo_of::text as undo_of, command_id, undoable
       from events e where e.board_id = $1 and e.id > $2 order by e.id`,
    [t.id, after],
  );

describe('undo.run: one change and a whole run', () => {
  it('undoes a one-change run, as the person who clicked, with undo_of set', async () => {
    const t = await board();
    const runId = randomUUID();
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'Lone' },
      f.anson(runId),
    );
    const created = (await eventsAfter(t, 0)).find((e) => e.type === 'item.created');
    const before = await lastEventId(t);

    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toEqual([Number(created?.id)]);
    expect(out.skipped).toEqual([]);
    expect(out.skippedEvents).toEqual([]);
    expect((await item(made.itemId)).archived_at).not.toBeNull();

    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.type)).toEqual(['item.archived']);
    expect(written[0]).toMatchObject({
      actor_type: 'user',
      actor_id: U.member,
      approved_by: null,
      trigger_type: 'manual',
      trigger_ref: null,
      reason: null,
      run_id: null,
      undo_of: created?.id,
      undoable: true,
    });
  });

  it('reverses every undoable event newest first in one command', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId);
    const runEvents = await f.rows<{ id: string; type: string }>(
      'select id::text as id, type from events e where e.board_id = $1 and e.run_id = $2 order by e.id desc',
      [t.id, runId],
    );
    expect(runEvents.map((e) => e.type)).toEqual(['item.moved', 'item.updated', 'item.created']);
    const before = await lastEventId(t);

    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toEqual(runEvents.map((e) => Number(e.id)));
    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.undo_of)).toEqual(runEvents.map((e) => e.id));
    expect(new Set(written.map((e) => e.command_id)).size).toBe(1);
    expect(written.every((e) => e.actor_type === 'user' && e.run_id === null)).toBe(true);
    expect(await item(id)).toMatchObject({ title: 'Draft' });
    expect((await item(id)).archived_at).not.toBeNull();
    // The run is spent: a second call has nothing left and says so without writing.
    const again = await fails(t, 'undo.run', { runId }, member);
    expect(again.code).toBe('undo_conflict');
    expect(again.message).toMatch(/undone already/);
    expect(await lastEventId(t)).toBe(Number(written.at(-1)?.id));
  });

  it('says plainly that a run it cannot find has nothing to undo', async () => {
    const t = await board();
    const e = await fails(t, 'undo.run', { runId: randomUUID() }, member);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/nothing to undo/);
  });
});

describe('undo.run: conflicts apply nothing', () => {
  it('lists every conflicting event and changes no row when a person archived the item', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId);
    const archivedAt = await item(id);
    await must(t, 'item.archive', { itemId: id, expectedVersion: archivedAt.version }, member);
    // A second item of the same run, untouched by the person, would be fine alone.
    const anson = f.anson(runId);
    const other = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'task', title: 'Other' },
      anson,
    );
    const snapshot = {
      item: await item(id),
      other: await item(other.itemId),
      events: await lastEventId(t),
    };

    const e = await fails(t, 'undo.run', { runId }, member);
    expect(e.code).toBe('undo_conflict');
    const runEvents = await f.rows<{ id: string; type: string }>(
      'select id::text as id, type from events where board_id = $1 and run_id = $2',
      [t.id, runId],
    );
    const idOf = (type: string, nth = 0): string =>
      `events.${runEvents.filter((r) => r.type === type)[nth]?.id}`;
    const paths = (e.fields ?? []).map((x) => x.path);
    // The move, the update and the first creation hit the archived item; the other creation is fine.
    expect(paths).toEqual(
      expect.arrayContaining([idOf('item.moved'), idOf('item.updated'), idOf('item.created', 0)]),
    );
    expect(paths).not.toContain(idOf('item.created', 1));
    expect((e.fields ?? []).every((x) => x.message.length > 0)).toBe(true);
    expect(e.message).toMatch(/so nothing was undone/);
    // All or nothing.
    expect(await item(id)).toEqual(snapshot.item);
    expect(await item(other.itemId)).toEqual(snapshot.other);
    expect(await lastEventId(t)).toBe(snapshot.events);
  });

  it('is a conflict, applying nothing, when a person changed the only field of an event', async () => {
    const t = await board();
    const runId = randomUUID();
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'Start' },
      f.anson(runId),
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { title: 'By Anson' } },
      f.anson(runId),
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 2, changes: { title: 'By a person' } },
      member,
    );
    const e = await fails(t, 'undo.run', { runId }, member);
    expect(e.code).toBe('undo_conflict');
    expect(e.fields).toHaveLength(1);
    expect(e.fields?.[0]?.message).toMatch(/changed again/);
    expect(await item(made.itemId)).toMatchObject({ title: 'By a person' });
    expect((await item(made.itemId)).archived_at).toBeNull();
  });
});

describe('undo.run: an item a person edited after Anson', () => {
  it('skips the field the person changed, restores the rest and reports it', async () => {
    const t = await board();
    const runId = randomUUID();
    const { itemId: id } = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'Orig', points: 2 },
      member,
    );
    await must(
      t,
      'item.update',
      { itemId: id, expectedVersion: 1, changes: { title: 'By Anson', points: 5 } },
      f.anson(runId),
    );
    // A person then edits the title again.
    await must(
      t,
      'item.update',
      { itemId: id, expectedVersion: 2, changes: { title: 'By a person' } },
      member,
    );
    const before = await lastEventId(t);
    const out = await undoRun(t, runId);
    expect(out.skipped).toEqual([{ eventId: out.undoneEventIds[0], fields: ['title'] }]);
    expect(await item(id)).toMatchObject({ title: 'By a person', points: '2.0' });
    // One event was written: the points came back, the title was left alone.
    const written = await eventsAfter(t, before);
    expect(written.map((e) => e.type)).toEqual(['item.updated']);
  });
});

describe('undo.run: undo of an undo', () => {
  it('restores the first change when the undo events are undone newest first', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId, 'Redo');
    const afterAnson = await item(id);
    const before = await lastEventId(t);

    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toHaveLength(3);
    expect((await item(id)).archived_at).not.toBeNull();

    // The three undo events, undone newest first, bring the item back as Anson left it.
    const undoEvents = (await eventsAfter(t, before)).reverse();
    for (const e of undoEvents) await must(t, 'undo.event', { eventId: Number(e.id) }, member);
    const restored = await item(id);
    expect(restored.archived_at).toBeNull();
    expect(restored).toMatchObject({
      title: afterAnson.title,
      points: afterAnson.points,
      column_id: afterAnson.column_id,
    });
    // The originals are live again, so the run can be undone once more.
    const second = await undoRun(t, runId);
    expect(second.undoneEventIds).toHaveLength(3);
    expect((await item(id)).archived_at).not.toBeNull();
  });
});

describe('undo.run: events that are not undone', () => {
  it('reports non-undoable events of the run and undoes what an approved proposal did', async () => {
    const t = await board();
    await f.rows(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'edit_text'`,
      [t.id],
    );
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const anson = f.anson(runId, 'Tidy the draft');
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'Plain' },
      anson,
    );
    // A title edit needs approval: it becomes a proposal, a non-undoable event of the run.
    const proposed = await f.exec(
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { title: 'Better' } },
      anson,
      t.key,
    );
    expect(proposed.ok && proposed.value.status).toBe('proposed');
    const proposalId =
      proposed.ok && proposed.value.status === 'proposed' && proposed.value.proposalId;
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { points: 8 } },
      anson,
    );
    // The person accepts the proposal: its events keep the run, and name who approved.
    await must(t, 'proposal.accept', { proposalId }, member);
    expect(await item(made.itemId)).toMatchObject({ title: 'Better', points: '8.0' });

    const runEvents = await f.rows<{
      id: string;
      type: string;
      undoable: boolean;
      approved_by: string | null;
    }>(
      'select id::text as id, type, undoable, approved_by from events e where e.board_id = $1 and e.run_id = $2 order by e.id desc',
      [t.id, runId],
    );
    expect(runEvents.map((e) => e.type)).toEqual([
      'item.updated', // the accepted title edit, approved by the member
      'item.updated', // the points
      'proposal.created',
      'item.created',
    ]);
    expect(runEvents[0]?.approved_by).toBe(U.member);
    const proposalEvent = runEvents.find((e) => e.type === 'proposal.created');
    expect(proposalEvent?.undoable).toBe(false);

    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toEqual(
      runEvents.filter((e) => e.undoable).map((e) => Number(e.id)),
    );
    expect(out.skippedEvents).toEqual([
      { eventId: Number(proposalEvent?.id), type: 'proposal.created', reason: 'not_undoable' },
    ]);
    expect((await item(made.itemId)).archived_at).not.toBeNull();
    expect(await item(made.itemId)).toMatchObject({ title: 'Plain', points: null });
  });

  it('leaves a pending proposal of the run pending: a proposal is not a change', async () => {
    const t = await board();
    await f.rows(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'edit_text'`,
      [t.id],
    );
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const anson = f.anson(runId, 'Tidy up');
    const mine = await newItem(t, 'Mine', { points: 2 });
    await must(
      t,
      'item.update',
      { itemId: mine.itemId, expectedVersion: 1, changes: { points: 5 } },
      anson,
    );
    const proposed = await f.exec(
      'item.update',
      { itemId: mine.itemId, expectedVersion: 2, changes: { title: 'Better' } },
      anson,
      t.key,
    );
    expect(proposed.ok && proposed.value.status).toBe('proposed');
    const proposalId =
      proposed.ok && proposed.value.status === 'proposed' && proposed.value.proposalId;

    const out = await undoRun(t, runId);
    expect(out.skippedEvents).toMatchObject([{ type: 'proposal.created', reason: 'not_undoable' }]);
    expect(await item(mine.itemId)).toMatchObject({ points: '2.0', title: 'Mine' });
    // The proposal is still there for the person to decide, listed under "Needs you".
    expect(
      await f.scalar<string>('select status as v from proposals where id = $1', [proposalId]),
    ).toBe('pending');
    const pending = await get(sessions.member, `/api/boards/${t.key}/proposals?status=pending`);
    expect(pending.json<{ items: { id: string }[] }>().items.map((p) => p.id)).toEqual([
      proposalId,
    ]);
  });

  it('is allowed while the run is still running, and the run is undoable again for what Anson adds', async () => {
    const t = await board();
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    await ansonRun(t, runId);
    expect(
      await f.scalar<string>('select status as v from anson_runs where id = $1', [runId]),
    ).toBe('running');
    await undoRun(t, runId);
    let run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ status: 'running', undoable: false, undone: true });

    // Anson is still working: a new change in the same run makes it undoable again, for that one.
    await must(t, 'item.create', { type: 'task', title: 'Later' }, f.anson(runId));
    run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ undoableCount: 4, undoneCount: 3, undoable: true, undone: false });
    const again = await undoRun(t, runId);
    expect(again.undoneEventIds).toHaveLength(1);
  });

  it('leaves events that were undone one by one out of the run undo and says so', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId);
    const moved = await f.scalar<string>(
      `select id::text as v from events where board_id = $1 and run_id = $2 and type = 'item.moved'`,
      [t.id, runId],
    );
    await must(t, 'undo.event', { eventId: Number(moved) }, member);
    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toHaveLength(2);
    expect(out.skippedEvents).toEqual([
      { eventId: Number(moved), type: 'item.moved', reason: 'already_undone' },
    ]);
    expect((await item(id)).archived_at).not.toBeNull();
  });

  it('answers nothing to undo for a run whose events cannot be undone', async () => {
    const t = await board();
    await f.rows(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'edit_text'`,
      [t.id],
    );
    const made = await f.newItem(t);
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const proposed = await f.exec(
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { title: 'Maybe' } },
      f.anson(runId),
      t.key,
    );
    expect(proposed.ok && proposed.value.status).toBe('proposed');
    const e = await fails(t, 'undo.run', { runId }, member);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/none of the changes of this run can be undone/);
  });
});

describe('undo.run: a person is acting', () => {
  it('needs no autonomy: a paused Anson with every action set to never is undone all the same', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId);
    await f.rows(
      `update autonomy_settings set level = 'never' where board_id = $1 and action_type <> 'remember'`,
      [t.id],
    );
    await must(t, 'anson.pause', {}, member);
    // Anson itself is now refused.
    const refused = await f.exec(
      'item.update',
      {
        itemId: id,
        expectedVersion: await item(id).then((r) => r.version),
        changes: { points: 1 },
      },
      f.anson(randomUUID()),
      t.key,
    );
    expect(refused.ok).toBe(false);
    const out = await undoRun(t, runId, owner);
    expect(out.undoneEventIds).toHaveLength(3);
    expect((await item(id)).archived_at).not.toBeNull();
  });

  it('is closed to Anson and to a Viewer, and open to a member, an owner and an admin', async () => {
    const t = await board();
    const runs = [randomUUID(), randomUUID(), randomUUID()];
    for (const runId of runs) await ansonRun(t, runId);
    const anson = await fails(t, 'undo.run', { runId: runs[0] }, f.anson(randomUUID()));
    expect(anson.code).toBe('forbidden');
    const asViewer = await fails(t, 'undo.run', { runId: runs[0] }, viewer);
    expect(asViewer.code).toBe('forbidden');
    const before = await lastEventId(t);
    expect((await undoRun(t, runs[0] ?? '', member)).undoneEventIds).toHaveLength(3);
    expect((await undoRun(t, runs[1] ?? '', owner)).undoneEventIds).toHaveLength(3);
    expect((await undoRun(t, runs[2] ?? '', admin)).undoneEventIds).toHaveLength(3);
    // The admin is no member, and acts as an owner.
    expect((await eventsAfter(t, before)).at(-1)?.actor_id).toBe(U.admin);
  });

  it('is refused to a stranger and on an archived board, writing nothing', async () => {
    const t = await board();
    const runId = randomUUID();
    await ansonRun(t, runId);
    const before = await lastEventId(t);
    expect((await fails(t, 'undo.run', { runId }, stranger)).code).toBe('not_found');
    expect(await lastEventId(t)).toBe(before);
    await must(
      t,
      'board.archive',
      {
        expectedVersion: await f.scalar<number>('select version as v from boards where id = $1', [
          t.id,
        ]),
      },
      owner,
    );
    const archivedAt = await lastEventId(t);
    expect((await fails(t, 'undo.run', { runId }, member)).code).toBe('invalid_state');
    expect(await lastEventId(t)).toBe(archivedAt);
    expect(
      await f.scalar<number>(
        'select count(*)::int as v from events where board_id = $1 and undo_of is not null',
        [t.id],
      ),
    ).toBe(0);
  });

  it('cannot reach another board: its run is not found, even from a member of that board', async () => {
    const a = await board();
    const b = await board();
    await f.rows(
      'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
      [b.id, U.stranger, 'member', U.owner],
    );
    // A run id belongs to one board (anson_runs owns it, P3-20), so B's run is a different id.
    const runOfA = randomUUID();
    const runOfB = randomUUID();
    const idA = await ansonRun(a, runOfA);
    const idB = await ansonRun(b, runOfB, 'On B');
    const beforeA = await lastEventId(a);
    // The stranger is a member of B only: A is a 404, and A's run is "nothing to undo" on B.
    expect((await fails(a, 'undo.run', { runId: runOfA }, stranger)).code).toBe('not_found');
    expect((await fails(b, 'undo.run', { runId: runOfA }, stranger)).code).toBe('undo_conflict');
    // Undoing the run on B touches B's events only; A's stay as they were.
    const out = await undoRun(b, runOfB, stranger);
    expect(out.undoneEventIds).toHaveLength(3);
    expect((await item(idB)).archived_at).not.toBeNull();
    expect((await item(idA)).archived_at).toBeNull();
    expect(await lastEventId(a)).toBe(beforeA);
    // And a run that exists only on A is "nothing to undo" on B, saying nothing about A.
    const onlyA = randomUUID();
    await ansonRun(a, onlyA, 'Only A');
    const e = await fails(b, 'undo.run', { runId: onlyA }, stranger);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/no changes by Anson were found/);
  });

  it('never reaches a change a person made: only events with a run id are undone', async () => {
    const t = await board();
    const runId = randomUUID();
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'task', title: 'Mine' },
      member,
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { points: 3 } },
      f.anson(runId),
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 2, changes: { priority: 'high' } },
      member,
    );
    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toHaveLength(1);
    // The person's priority edit and their item stay.
    const row = await f.rows<{ priority: string; points: string | null; archived_at: Date | null }>(
      'select priority, points, archived_at from items where id = $1',
      [made.itemId],
    );
    expect(row[0]).toMatchObject({ priority: 'high', points: null, archived_at: null });
  });
});

// ---------------------------------------------------------------------------------------------
// Runs whose later changes touch the guards of earlier ones: undo.run must end where undo.event
// does when called newest first, one change at a time.
// ---------------------------------------------------------------------------------------------

const S1 = { startDate: '2026-08-03', endDate: '2026-08-14' };

interface World {
  items: {
    title: string;
    points: string | null;
    archived: boolean;
    sprint: string | null;
    column: string;
  }[];
  sprints: {
    name: string;
    state: string;
    start_no: number;
    committed_points: string | null;
    committed_item_count: number | null;
    archived: boolean;
  }[];
  undoTypes: string[];
}

/** The state a person sees, without ids, so two boards can be compared. */
async function world(t: Board): Promise<World> {
  return {
    items: await f.rows(
      `select i.title, i.points, i.archived_at is not null as archived, s.name as sprint, c.name as column
         from items i join columns c on c.id = i.column_id and c.board_id = i.board_id
         left join sprints s on s.id = i.sprint_id and s.board_id = i.board_id
        where i.board_id = $1 order by i.title`,
      [t.id],
    ),
    sprints: await f.rows(
      `select name, state, start_no, committed_points, committed_item_count,
              archived_at is not null as archived
         from sprints where board_id = $1 order by name`,
      [t.id],
    ),
    undoTypes: (
      await f.rows<{ type: string }>(
        'select type from events where board_id = $1 and undo_of is not null order by type',
        [t.id],
      )
    ).map((r) => r.type),
  };
}

type Build = (t: Board, runId: string) => Promise<void>;

/** Builds a scenario on two boards; undoes the run on one and the same events one by one, newest
 * first, on the other. Both must end in the same world, and neither may be conflicted. */
async function sameEndState(build: Build): Promise<World> {
  const a = await board();
  const runA = randomUUID();
  await build(a, runA);
  const before = await world(a);
  const out = await undoRun(a, runA);
  const b = await board();
  const runB = randomUUID();
  await build(b, runB);
  const ids = await f.rows<{ id: string }>(
    `select id::text as id from events e where e.board_id = $1 and e.run_id = $2 and e.undoable
      order by e.id desc`,
    [b.id, runB],
  );
  expect(out.undoneEventIds).toHaveLength(ids.length);
  for (const { id } of ids) await must(b, 'undo.event', { eventId: Number(id) }, member);
  const viaRun = await world(a);
  expect(viaRun).toEqual(await world(b));
  expect(viaRun).not.toEqual(before);
  return viaRun;
}

const planned = (t: Board, name: string, extra: Record<string, unknown> = {}) =>
  must<{ sprintId: string; version: number }>(
    t,
    'sprint.create',
    { name, ...S1, ...extra },
    member,
  );
const newItem = (
  t: Board,
  title: string,
  extra: Record<string, unknown> = {},
  actor: Actor = member,
) => must<{ itemId: string }>(t, 'item.create', { type: 'story', title, ...extra }, actor);

describe('undo.run: later changes that touch the guards of earlier ones', () => {
  it('undoes a sprint start followed by a scope change in the same run', async () => {
    const end = await sameEndState(async (t, runId) => {
      const s = await planned(t, 'S');
      await newItem(t, 'I1', { points: 3, sprintId: s.sprintId });
      const i2 = await newItem(t, 'I2', { points: 2 });
      const anson = f.anson(runId);
      await must(t, 'sprint.start', { sprintId: s.sprintId, expectedVersion: s.version }, anson);
      await must(
        t,
        'item.setSprint',
        { itemId: i2.itemId, expectedVersion: 1, sprintId: s.sprintId },
        anson,
      );
    });
    expect(end.sprints).toMatchObject([{ name: 'S', state: 'planned', committed_points: null }]);
    expect(end.items.find((i) => i.title === 'I2')?.sprint).toBeNull();
  });

  it('undoes a sprint start followed by an item moving into Done in the same run', async () => {
    const end = await sameEndState(async (t, runId) => {
      const s = await planned(t, 'S');
      const i1 = await newItem(t, 'I1', { points: 3, sprintId: s.sprintId });
      const anson = f.anson(runId);
      await must(t, 'sprint.start', { sprintId: s.sprintId, expectedVersion: s.version }, anson);
      await must(
        t,
        'item.move',
        { itemId: i1.itemId, expectedVersion: 1, columnId: await columnId(t, 'Done') },
        anson,
      );
    });
    expect(end.sprints).toMatchObject([{ name: 'S', state: 'planned' }]);
    expect(end.items.find((i) => i.title === 'I1')?.column).not.toBe('Done');
  });

  it('undoes a sprint start followed by its completion in the same run', async () => {
    for (const carry of ['backlog', 'next_sprint'] as const) {
      const end = await sameEndState(async (t, runId) => {
        const s = await planned(t, 'S');
        await newItem(t, 'I1', { points: 3, sprintId: s.sprintId });
        await newItem(t, 'I2', { points: 2, sprintId: s.sprintId });
        const anson = f.anson(runId);
        const started = await must<{ version: number }>(
          t,
          'sprint.start',
          { sprintId: s.sprintId, expectedVersion: s.version },
          anson,
        );
        await must(
          t,
          'sprint.complete',
          { sprintId: s.sprintId, expectedVersion: started.version, defaultCarryOver: carry },
          anson,
        );
      });
      expect(end.sprints.find((x) => x.name === 'S')).toMatchObject({ state: 'planned' });
      expect(end.items.map((i) => i.sprint)).toEqual(['S', 'S']);
    }
  });

  it('undoes an item created, edited twice and moved in one run', async () => {
    const end = await sameEndState(async (t, runId) => {
      const anson = f.anson(runId);
      const made = await newItem(t, 'Alpha', { points: 1 }, anson);
      await must(
        t,
        'item.update',
        { itemId: made.itemId, expectedVersion: 1, changes: { title: 'Beta', points: 2 } },
        anson,
      );
      await must(
        t,
        'item.update',
        { itemId: made.itemId, expectedVersion: 2, changes: { title: 'Gamma' } },
        anson,
      );
      await must(
        t,
        'item.move',
        { itemId: made.itemId, expectedVersion: 3, columnId: await columnId(t, 'In Progress') },
        anson,
      );
    });
    expect(end.items).toMatchObject([{ title: 'Alpha', archived: true }]);
  });

  it('reverses by event number, not by the digits of it, when the numbers pass 9, 99, 999', async () => {
    const t = await board();
    // Put the next event numbers just under a power of ten: x98, x99, then x00, x01, ...
    const current = await f.scalar<number>('select coalesce(max(id), 0)::int as v from events');
    const next = 10 ** String(current + 3).length;
    await f.rows(`select setval(pg_get_serial_sequence('events', 'id'), $1::bigint)`, [next - 3]);
    const runId = randomUUID();
    const id = await ansonRun(t, runId);
    const ids = await f.rows<{ id: string }>(
      'select id::text as id from events where board_id = $1 and run_id = $2 order by events.id',
      [t.id, runId],
    );
    expect(ids.map((r) => r.id.length)).toContain(String(next).length - 1);
    expect(new Set(ids.map((r) => r.id.length)).size).toBe(2); // the run crosses a digit boundary
    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toEqual(ids.map((r) => Number(r.id)).reverse());
    expect(await item(id)).toMatchObject({ title: 'Draft' });
  });

  /** An epic with two children, archived with its children by Anson in one run. */
  async function cascade() {
    const t = await board();
    const runId = randomUUID();
    const epic = await newItem(t, 'Epic', { type: 'epic' });
    const kids = [
      await newItem(t, 'Kid 1', { parentId: epic.itemId }),
      await newItem(t, 'Kid 2', { parentId: epic.itemId }),
    ];
    await must(
      t,
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
      f.anson(runId),
    );
    const ids = [epic.itemId, ...kids.map((k) => k.itemId)];
    const archived = async (): Promise<boolean[]> =>
      Promise.all(ids.map(async (id) => (await item(id)).archived_at !== null));
    return { t, runId, ids, archived };
  }

  it('undoes the cascade archive of an epic and its children through the root', async () => {
    const { t, runId, archived } = await cascade();
    expect(await archived()).toEqual([true, true, true]);
    const events = await f.rows<{ id: string; via: string | null; count: number | null }>(
      `select e.id::text as id, e.payload #>> '{extra,viaParentId}' as via,
              (e.payload #>> '{extra,childCount}')::int as count
         from events e where e.board_id = $1 and e.run_id = $2 order by e.id`,
      [t.id, runId],
    );
    expect(events.map((e) => [e.via === null, e.count])).toEqual([
      [true, 2],
      [false, null],
      [false, null],
    ]);
    const before = await lastEventId(t);
    const out = await undoRun(t, runId);
    // The root's reversal brings the children back; their own events are covered by it.
    expect(out.undoneEventIds).toEqual([Number(events[0]?.id)]);
    expect(out.skippedEvents).toEqual([
      { eventId: Number(events[2]?.id), type: 'item.archived', reason: 'via_parent' },
      { eventId: Number(events[1]?.id), type: 'item.archived', reason: 'via_parent' },
    ]);
    expect(await archived()).toEqual([false, false, false]);
    // Three unarchive events; the root's carries the count, each child's names its own original.
    const written = await f.rows<{ undo_of: string; count: number | null }>(
      `select e.undo_of::text as undo_of, (e.payload #>> '{extra,childCount}')::int as count
         from events e where e.board_id = $1 and e.id > $2 order by e.id`,
      [t.id, before],
    );
    expect(written.map((w) => w.undo_of).sort()).toEqual(events.map((e) => e.id).sort());
    expect(written[0]?.count).toBe(2);
    // Every change of the run counts as undone, so the run is spent.
    const run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ undoableCount: 3, undoneCount: 3, undoable: false, undone: true });
    expect((await fails(t, 'undo.run', { runId }, member)).message).toMatch(/undone already/);
  });

  it('restores the first change when the undo of a cascade is undone, in either order', async () => {
    // Through the root's undo event alone: the children come back archived with it.
    const one = await cascade();
    const before = await lastEventId(one.t);
    await undoRun(one.t, one.runId);
    const undoEvents = await eventsAfter(one.t, before);
    expect(undoEvents.map((e) => e.type)).toEqual([
      'item.unarchived',
      'item.unarchived',
      'item.unarchived',
    ]);
    await must(one.t, 'undo.event', { eventId: Number(undoEvents[0]?.id) }, member);
    expect(await one.archived()).toEqual([true, true, true]);
    // And the run can be undone again: its events are live once more.
    expect((await undoRun(one.t, one.runId)).undoneEventIds).toHaveLength(1);
    expect(await one.archived()).toEqual([false, false, false]);

    // Through every undo event, newest first, as a user clicking down the list would.
    const all = await cascade();
    const mark = await lastEventId(all.t);
    await undoRun(all.t, all.runId);
    for (const e of (await eventsAfter(all.t, mark)).reverse()) {
      await must(all.t, 'undo.event', { eventId: Number(e.id) }, member);
    }
    expect(await all.archived()).toEqual([true, true, true]);
  });

  it('treats a child archived by another command as its own change, and a root with kids as one', async () => {
    const t = await board();
    const runId = randomUUID();
    const epic = await newItem(t, 'Epic', { type: 'epic' });
    const kid1 = await newItem(t, 'Kid 1', { parentId: epic.itemId });
    const kid2 = await newItem(t, 'Kid 2', { parentId: epic.itemId });
    const anson = f.anson(runId);
    // Kid 1 on its own, then the epic with what is still active under it (Kid 2).
    await must(t, 'item.archive', { itemId: kid1.itemId, expectedVersion: 1 }, anson);
    await must(
      t,
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
      anson,
    );
    const out = await undoRun(t, runId);
    expect(out.undoneEventIds).toHaveLength(2); // the epic's event (with Kid 2) and Kid 1's own
    expect(out.skippedEvents).toMatchObject([{ reason: 'via_parent' }]);
    for (const id of [epic.itemId, kid1.itemId, kid2.itemId]) {
      expect((await item(id)).archived_at).toBeNull();
    }
  });

  /** An epic P with a child K0 (a person made both), then one Anson run: archive P with its
   * children (K0 goes with it), unarchive P alone, create K1 under P. Returns the ids. */
  async function threeStepRun(t: Board, runId: string) {
    const p = await newItem(t, 'P', { type: 'epic' });
    const k0 = await newItem(t, 'K0', { parentId: p.itemId });
    const anson = f.anson(runId);
    await must(
      t,
      'item.archive',
      { itemId: p.itemId, expectedVersion: 1, archiveChildren: true },
      anson,
    );
    await must(t, 'item.unarchive', { itemId: p.itemId, expectedVersion: 2 }, anson);
    const k1 = await newItem(t, 'K1', { parentId: p.itemId }, anson);
    return { p: p.itemId, k0: k0.itemId, k1: k1.itemId };
  }

  /** The twin of `undo.run` for a run with a cascade: `undo.event` on each event newest first,
   * leaving out the events an earlier undo of the call already covered (a cascade child's own
   * event is undone with its root, so a person clicking down the list finds it spent). */
  async function undoOneByOne(t: Board, runId: string): Promise<void> {
    const ids = await f.rows<{ id: string; spent: boolean }>(
      `select e.id::text as id,
              exists (select 1 from events u where u.board_id = e.board_id and u.undo_of = e.id) as spent
         from events e where e.board_id = $1 and e.run_id = $2 and e.undoable order by e.id desc`,
      [t.id, runId],
    );
    for (const { id } of ids) {
      const covered = await f.scalar<boolean>(
        'select exists (select 1 from events where board_id = $1 and undo_of = $2) as v',
        [t.id, id],
      );
      if (!covered) await must(t, 'undo.event', { eventId: Number(id) }, member);
    }
  }

  it('brings back exactly the children of the cascade when an earlier reversal of the run archived the root again', async () => {
    // The reviewer's three-step run. Reversing the creation of K1 and the unarchive of P archives
    // K1 and P with this call's command id, so a rule that matches command ids would take K1 for
    // a child of P's cascade, restore it, and leave K0 (the real child) archived.
    const a = await board();
    const runA = randomUUID();
    const ia = await threeStepRun(a, runA);
    const out = await undoRun(a, runA);
    expect(out.undoneEventIds).toHaveLength(3);
    expect(out.skippedEvents).toMatchObject([{ type: 'item.archived', reason: 'via_parent' }]);
    const active = async (id: string) => (await item(id)).archived_at === null;
    expect([await active(ia.p), await active(ia.k0), await active(ia.k1)]).toEqual([
      true,
      true,
      false,
    ]);

    // Same end state as clicking undo on each event, newest first.
    const b = await board();
    const runB = randomUUID();
    await threeStepRun(b, runB);
    await undoOneByOne(b, runB);
    expect(await world(a)).toEqual(await world(b));
    expect((await world(a)).items.map((i) => [i.title, i.archived])).toEqual([
      ['K0', false],
      ['K1', true],
      ['P', false],
    ]);
  });

  it('does not bring back an item that a separate command of the run archived under the root', async () => {
    const build = async (t: Board, runId: string) => {
      const ids = await threeStepRun(t, runId);
      // K1 (made in the run) is then archived on its own: a different command from the cascade.
      await must(t, 'item.archive', { itemId: ids.k1, expectedVersion: 1 }, f.anson(runId));
      return ids;
    };
    const a = await board();
    const runA = randomUUID();
    const ia = await build(a, runA);
    const out = await undoRun(a, runA);
    expect(out.undoneEventIds).toHaveLength(4);
    const b = await board();
    const runB = randomUUID();
    await build(b, runB);
    await undoOneByOne(b, runB);
    expect(await world(a)).toEqual(await world(b));
    // K0 is back with P; K1, whose creation was undone, stays archived.
    expect((await item(ia.k0)).archived_at).toBeNull();
    expect((await item(ia.p)).archived_at).toBeNull();
    expect((await item(ia.k1)).archived_at).not.toBeNull();
  });

  it('undoes a cascade root with undo.event to the children it archived, even after the root was archived again', async () => {
    const t = await board();
    const runId = randomUUID();
    const epic = await newItem(t, 'Epic', { type: 'epic' });
    const kids = [
      await newItem(t, 'Kid 1', { parentId: epic.itemId }),
      await newItem(t, 'Kid 2', { parentId: epic.itemId }),
    ];
    await must(
      t,
      'item.archive',
      { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
      f.anson(runId),
    );
    const root = await f.scalar<string>(
      `select id::text as v from events where board_id = $1 and run_id = $2 and type = 'item.archived' order by id limit 1`,
      [t.id, runId],
    );
    // People bring the epic back and archive it again alone: its latest archive is another command.
    await must(t, 'item.unarchive', { itemId: epic.itemId, expectedVersion: 2 }, member);
    await must(t, 'item.archive', { itemId: epic.itemId, expectedVersion: 3 }, member);
    await must(t, 'undo.event', { eventId: Number(root) }, member);
    for (const id of [epic.itemId, ...kids.map((k) => k.itemId)]) {
      expect((await item(id)).archived_at).toBeNull();
    }
  });

  it('refuses, applying nothing, when a child of the cascade is not under the root any more', async () => {
    const { t, runId, ids, archived } = await cascade();
    // Cannot happen through a command (an archived item cannot be edited): a row edited by hand.
    await f.rows('update items set parent_id = null where id = $1', [ids[2]]);
    const before = await lastEventId(t);
    const e = await fails(t, 'undo.run', { runId }, member);
    expect(e.code).toBe('undo_conflict');
    expect(e.fields?.[0]?.message).toMatch(/not all under it any more/);
    expect(await archived()).toEqual([true, true, true]);
    expect(await lastEventId(t)).toBe(before);
  });
});

describe('undo.run: only the events Anson made', () => {
  it('ignores an event of a person even if it carries the run id', async () => {
    const t = await board();
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'task', title: 'Mine' },
      member,
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { points: 3 } },
      member,
    );
    const person = await f.scalar<string>(
      `select id::text as v from events where board_id = $1 and type = 'item.updated'`,
      [t.id],
    );
    // Events cannot be updated, but the owner can write one: a person's event stamped with the run.
    await f.rows(
      `insert into events (board_id, occurred_at, entity_type, entity_id, item_id, entity_version,
         type, actor_type, actor_id, trigger_type, run_id, command_id, undoable, payload)
       select board_id, occurred_at, entity_type, entity_id, item_id, entity_version, type,
              actor_type, actor_id, trigger_type, $2::uuid, command_id, undoable, payload
         from events where id = $1`,
      [person, runId],
    );
    const e = await fails(t, 'undo.run', { runId }, member);
    expect(e.code).toBe('undo_conflict');
    expect(e.message).toMatch(/no changes by Anson were found/);
    expect((await feed(sessions.member, t.key)).items).toEqual([]);
    expect(await item(made.itemId)).toMatchObject({ points: '3.0' });
  });
});

describe('undo.run: concurrency', () => {
  it('lets exactly one of two simultaneous undos win; the other has nothing left', async () => {
    for (let round = 0; round < 3; round += 1) {
      const t = await board();
      const runId = randomUUID();
      const id = await ansonRun(t, runId);
      const before = await lastEventId(t);
      const results = await Promise.all([
        f.exec('undo.run', { runId }, member, t.key),
        f.exec('undo.run', { runId }, owner, t.key),
        f.exec('undo.run', { runId }, member, t.key),
      ]);
      const won = results.filter((r) => r.ok);
      const lost = results.filter((r) => !r.ok);
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(2);
      for (const l of lost) {
        expect(l.ok ? '' : l.error.code).toBe('undo_conflict');
        expect(l.ok ? '' : l.error.message).toMatch(/nothing/);
      }
      const written = await eventsAfter(t, before);
      expect(written).toHaveLength(3);
      expect(new Set(written.map((e) => e.undo_of)).size).toBe(3);
      expect((await item(id)).archived_at).not.toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The activity feed
// ---------------------------------------------------------------------------------------------

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);

interface FeedEvent {
  id: number;
  type: string;
  reason: string | null;
  trigger: { type: string; ref: string | null } | null;
  undoable: boolean;
  undone: boolean;
  itemKey: string | null;
  approvedBy: string | null;
  changedFields: string[];
  runId: string | null;
  actor: { type: string };
  [key: string]: unknown;
}
interface FeedRun {
  runId: string;
  startedAt: string;
  lastEventAt: string;
  trigger: { type: string; ref: string | null } | null;
  task: string | null;
  status: string | null;
  finishedAt: string | null;
  eventCount: number;
  undoableCount: number;
  undoneCount: number;
  undoable: boolean;
  undone: boolean;
  eventsTruncated: boolean;
  events: FeedEvent[];
}
interface Feed {
  items: FeedRun[];
  nextCursor: string | null;
}
const feed = async (s: Session | undefined, key: string, query = ''): Promise<Feed> => {
  const res = await get(s, `/api/boards/${key}/activity${query}`);
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  return res.json<Feed>();
};

describe('GET /api/boards/:key/activity', () => {
  it('groups Anson’s events by run, newest run first and newest event first, with the flags', async () => {
    const t = await board();
    const [r1, r2, r3] = [randomUUID(), randomUUID(), randomUUID()];
    await ansonRun(t, r1, 'First');
    await ansonRun(t, r2, 'Second');
    // The run ends after its writes (a run that is no longer running cannot write).
    await f.rows(`update anson_runs set status = 'succeeded', finished_at = now() where id = $1`, [
      r2,
    ]);
    await must(t, 'item.create', { type: 'task', title: 'By a person' }, member);
    await ansonRun(t, r3, 'Third');

    const body = await feed(sessions.member, t.key);
    expect(body.nextCursor).toBeNull();
    expect(body.items.map((r) => r.runId)).toEqual([r3, r2, r1]);
    const run = body.items[1] as FeedRun;
    expect(run).toMatchObject({
      runId: r2,
      task: 'chat',
      status: 'succeeded',
      trigger: { type: 'request', ref: 'msg-1' },
      eventCount: 3,
      undoableCount: 3,
      undoneCount: 0,
      undoable: true,
      undone: false,
      eventsTruncated: false,
    });
    expect(run.finishedAt).not.toBeNull();
    // A run that is still running lists with its task and no finish time (the row exists since P3-20).
    expect(body.items[0]).toMatchObject({
      runId: r3,
      task: 'chat',
      status: 'running',
      finishedAt: null,
    });
    // Events: newest first, each with Anson's reason, the trigger, the item key and the flags.
    expect(run.events.map((e) => e.type)).toEqual(['item.moved', 'item.updated', 'item.created']);
    expect(run.events.map((e) => e.id)).toEqual(
      [...run.events.map((e) => e.id)].sort((a, b) => b - a),
    );
    expect(run.events[1]).toMatchObject({
      reason: 'Because of Second',
      trigger: { type: 'request', ref: 'msg-1' },
      undoable: true,
      undone: false,
      changedFields: ['points', 'title'],
      runId: r2,
      actor: { type: 'anson' },
    });
    expect(run.events[0]?.itemKey).toMatch(/^UR\d+-\d+$/);
    // Times are ISO strings and ordered.
    expect(new Date(run.startedAt).getTime()).toBeLessThanOrEqual(
      new Date(run.lastEventAt).getTime(),
    );
    // The person's own item is no part of any run.
    expect(body.items.flatMap((r) => r.events).every((e) => e.actor.type === 'anson')).toBe(true);
  });

  it('flags a run undone, and a run partly undone, and returns to live after an undo of the undo', async () => {
    const t = await board();
    const runId = randomUUID();
    await ansonRun(t, runId);

    const one = await f.scalar<string>(
      `select id::text as v from events where board_id = $1 and run_id = $2 and type = 'item.moved'`,
      [t.id, runId],
    );
    await must(t, 'undo.event', { eventId: Number(one) }, member);
    let run = (await feed(sessions.viewer, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ undoneCount: 1, undoableCount: 3, undoable: true, undone: false });
    expect(run.events.filter((e) => e.undone).map((e) => e.type)).toEqual(['item.moved']);

    await undoRun(t, runId);
    run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ undoneCount: 3, undoable: false, undone: true });
    expect(run.events.every((e) => e.undone)).toBe(true);
    // The undo events are a person's, so they are no part of the run.
    expect(run.eventCount).toBe(3);

    // Undo the undo of the creation: that change is live again, so the run is partly undone.
    const created = await f.scalar<string>(
      `select id::text as v from events where board_id = $1 and run_id = $2 and type = 'item.created'`,
      [t.id, runId],
    );
    const undoOfCreated = await f.scalar<string>(
      'select id::text as v from events where board_id = $1 and undo_of = $2',
      [t.id, created],
    );
    await must(t, 'undo.event', { eventId: Number(undoOfCreated) }, member);
    run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run).toMatchObject({ undoneCount: 2, undoable: true, undone: false });
    expect(run.events.find((e) => e.type === 'item.created')?.undone).toBe(false);
    // The board feed means the same by "undone".
    const events = await get(
      sessions.member,
      `/api/boards/${t.key}/events?type=item.created&limit=50`,
    );
    const listed = events
      .json<{ items: { id: number; undone: boolean }[] }>()
      .items.filter((e) => e.id === Number(created));
    expect(listed).toEqual([expect.objectContaining({ undone: false })]);
  });

  it('shows what an approved proposal did inside its run, and the proposal as a non-undoable event', async () => {
    const t = await board();
    await f.rows(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'edit_text'`,
      [t.id],
    );
    const made = await f.newItem(t);
    const runId = randomUUID();
    const proposalId = await f.propose(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { title: 'Secret new title' } },
      { runId, reason: 'The title is vague' },
    );
    let run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run.runId).toBe(runId);
    expect(run.events.map((e) => [e.type, e.undoable])).toEqual([['proposal.created', false]]);
    expect(run).toMatchObject({ undoableCount: 0, undoable: false, undone: false });
    await must(t, 'proposal.accept', { proposalId }, member);
    run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run.events.map((e) => e.type)).toEqual(['item.updated', 'proposal.created']);
    expect(run.events[0]).toMatchObject({
      approvedBy: U.member,
      reason: 'The title is vague',
      undoable: true,
    });
    expect(run).toMatchObject({ undoableCount: 1, undoable: true });
    // Undoing the run undoes the approved edit.
    expect((await undoRun(t, runId)).undoneEventIds).toHaveLength(1);
    expect((await item(made.itemId)).title).toBe('A story');
  });

  it('pages by keyset without gaps or repeats, even while a run is still adding events', async () => {
    const t = await board();
    const runs: string[] = [];
    for (let n = 0; n < 5; n += 1) {
      const runId = randomUUID();
      runs.push(runId);
      await must(t, 'item.create', { type: 'task', title: `Run ${n}` }, f.anson(runId));
    }
    const first = await feed(sessions.member, t.key, '?limit=2');
    expect(first.items.map((r) => r.runId)).toEqual([runs[4], runs[3]]);
    expect(first.nextCursor).not.toBeNull();
    // The oldest run is still working, and a brand new run appears, while the client pages.
    const oldest = runs[0] ?? '';
    const made = await f.scalar<string>(
      `select entity_id::text as v from events where board_id = $1 and run_id = $2`,
      [t.id, oldest],
    );
    await must(
      t,
      'item.update',
      { itemId: made, expectedVersion: 1, changes: { points: 2 } },
      f.anson(oldest),
    );
    const newest = randomUUID();
    await must(t, 'item.create', { type: 'task', title: 'Late' }, f.anson(newest));
    const second = await feed(sessions.member, t.key, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((r) => r.runId)).toEqual([runs[2], runs[1]]);
    const third = await feed(sessions.member, t.key, `?limit=2&cursor=${second.nextCursor}`);
    expect(third.items.map((r) => r.runId)).toEqual([oldest]);
    expect(third.items[0]?.eventCount).toBe(2);
    expect(third.nextCursor).toBeNull();
    // Page sizes: the default holds them all, the cap is 50.
    expect((await feed(sessions.member, t.key)).items).toHaveLength(6);
    expect((await get(sessions.member, `/api/boards/${t.key}/activity?limit=51`)).statusCode).toBe(
      422,
    );
    expect((await get(sessions.member, `/api/boards/${t.key}/activity?limit=0`)).statusCode).toBe(
      422,
    );
  });

  it('refuses a bad cursor, another board’s cursor, and unknown parameters', async () => {
    const a = await board();
    const b = await board();
    for (const t of [a, b]) {
      for (let n = 0; n < 2; n += 1) {
        await must(t, 'item.create', { type: 'task', title: 'x' }, f.anson(randomUUID()));
      }
    }
    const cursor = (await feed(sessions.member, a.key, '?limit=1')).nextCursor;
    expect(cursor).not.toBeNull();
    for (const bad of ['!!!', 'abc', `${cursor}!`]) {
      const res = await get(sessions.member, `/api/boards/${a.key}/activity?cursor=${bad}`);
      expect(res.statusCode).toBe(422);
    }
    const crossed = await get(sessions.member, `/api/boards/${b.key}/activity?cursor=${cursor}`);
    expect(crossed.statusCode).toBe(422);
    // A cursor of the board feed is not an activity cursor either.
    const eventsCursor = (await get(sessions.member, `/api/boards/${a.key}/events?limit=1`)).json<{
      nextCursor: string;
    }>().nextCursor;
    expect(
      (await get(sessions.member, `/api/boards/${a.key}/activity?cursor=${eventsCursor}`))
        .statusCode,
    ).toBe(422);
    expect((await get(sessions.member, `/api/boards/${a.key}/activity?bogus=1`)).statusCode).toBe(
      422,
    );
  });

  it('is open to every member and the admin, closed to strangers and to a signed-out caller', async () => {
    const t = await board();
    await ansonRun(t, randomUUID());
    for (const who of [sessions.owner, sessions.member, sessions.viewer, sessions.admin]) {
      expect((await feed(who, t.key)).items).toHaveLength(1);
    }
    const hidden = await get(sessions.stranger, `/api/boards/${t.key}/activity`);
    expect(hidden.statusCode).toBe(404);
    const missing = await get(sessions.stranger, '/api/boards/NOSUCH/activity');
    expect(errorOf(hidden).message).toBe(errorOf(missing).message);
    expect((await get(undefined, `/api/boards/${t.key}/activity`)).statusCode).toBe(401);
    // Boards do not mix: another board's runs never show.
    const other = await board();
    expect((await feed(sessions.member, other.key)).items).toEqual([]);
  });

  it('returns ids, enums and field names, never text a member should not get from a feed', async () => {
    const t = await board();
    const runId = randomUUID();
    const anson = f.anson(runId, 'Naming the story');
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'TOPSECRET-TITLE', description: 'TOPSECRET-BODY' },
      anson,
    );
    await must(t, 'comment.add', { itemId: made.itemId, body: 'TOPSECRET-COMMENT' }, anson);
    const res = await get(sessions.viewer, `/api/boards/${t.key}/activity`);
    expect(res.body).not.toContain('TOPSECRET');
    const body = res.json<Feed>();
    const keys = Object.keys(body.items[0]?.events[0] ?? {}).sort();
    expect(keys).toEqual(
      [
        'actor',
        'approvedBy',
        'changedFields',
        'commandId',
        'entityId',
        'entityType',
        'entityVersion',
        'id',
        'itemId',
        'itemKey',
        'occurredAt',
        'reason',
        'runId',
        'sprintId',
        'trigger',
        'type',
        'undoOf',
        'undoable',
        'undone',
      ].sort(),
    );
    expect(Object.keys(body.items[0] ?? {}).sort()).toEqual(
      [
        'eventCount',
        'events',
        'eventsTruncated',
        'finishedAt',
        'lastEventAt',
        'runId',
        'startedAt',
        'status',
        'task',
        'trigger',
        'undoable',
        'undone',
        'undoableCount',
        'undoneCount',
      ].sort(),
    );
  });

  it('caps the events of one run and says so', async () => {
    const t = await board();
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    await db.owner.query(
      `insert into events (board_id, entity_type, type, actor_type, actor_id, trigger_type,
         trigger_ref, reason, run_id, command_id, undoable, payload)
       select $1, 'item', 'item.updated', 'anson', $2, 'request', 'msg-1', 'bulk', $3,
              gen_random_uuid(), true, '{}'::jsonb
         from generate_series(1, $4::int)`,
      [t.id, ANSON_USER_ID, runId, MAX_RUN_EVENTS + 5],
    );
    const run = (await feed(sessions.member, t.key)).items[0] as FeedRun;
    expect(run.eventCount).toBe(MAX_RUN_EVENTS + 5);
    expect(run.undoableCount).toBe(MAX_RUN_EVENTS + 5);
    expect(run.events).toHaveLength(MAX_RUN_EVENTS);
    expect(run.eventsTruncated).toBe(true);
    const ids = run.events.map((e) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
  });
});

describe('GET /api/boards/:key/notices (placeholder)', () => {
  it('answers an empty page for members and 404 for strangers', async () => {
    const t = await board();
    for (const who of [sessions.viewer, sessions.member, sessions.owner]) {
      const res = await get(who, `/api/boards/${t.key}/notices`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [], nextCursor: null });
    }
    expect((await get(sessions.stranger, `/api/boards/${t.key}/notices`)).statusCode).toBe(404);
    expect((await get(undefined, `/api/boards/${t.key}/notices`)).statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
// "Undone" at any depth: an event is undone when it has an undo that is not itself undone
// (src/server/domain/undone.ts), however long the chain of undos of undos.
// ---------------------------------------------------------------------------------------------

describe('undone at any depth', () => {
  interface Chain {
    t: Board;
    runId: string;
    itemId: string;
    /** The run's title edit (A to B), and its created event. */
    edit: number;
    created: number;
    /** The undo events, oldest first: `undos[0]` undoes the edit, `undos[1]` undoes that, ... */
    undos: number[];
  }

  const newestUndoOf = async (t: Board, target: number): Promise<number> =>
    Number(
      await f.scalar<string>(
        'select id::text as v from events where board_id = $1 and undo_of = $2 order by id desc limit 1',
        [t.id, target],
      ),
    );

  /** Anson creates an item "A" and edits it to "B" in one run; then the edit is undone, that undo
   * undone, and so on, `depth` times (each step undoes the newest undo). */
  async function chain(depth: number): Promise<Chain> {
    const t = await board();
    const runId = randomUUID();
    const anson = f.anson(runId);
    const made = await must<{ itemId: string }>(
      t,
      'item.create',
      { type: 'story', title: 'A' },
      anson,
    );
    await must(
      t,
      'item.update',
      { itemId: made.itemId, expectedVersion: 1, changes: { title: 'B' } },
      anson,
    );
    const at = (type: string) =>
      f
        .scalar<string>(
          'select id::text as v from events where board_id = $1 and type = $2 and run_id = $3',
          [t.id, type, runId],
        )
        .then(Number);
    const edit = await at('item.updated');
    const created = await at('item.created');
    const undos: number[] = [];
    let target = edit;
    for (let i = 0; i < depth; i += 1) {
      await must(t, 'undo.event', { eventId: target }, member);
      target = await newestUndoOf(t, target);
      undos.push(target);
    }
    return { t, runId, itemId: made.itemId, edit, created, undos };
  }

  // After an odd number of undos the edit is undone (title A); after an even number it is live.
  const depths = [1, 2, 3, 4, 5];
  const undoneAt = (depth: number) => depth % 2 === 1;

  it.each(depths)('shows the edit as %i undo(s) deep in the feeds, as the item says', async (d) => {
    const c = await chain(d);
    expect((await item(c.itemId)).title).toBe(undoneAt(d) ? 'A' : 'B');
    const run = (await feed(sessions.member, c.t.key)).items[0] as FeedRun;
    expect(run.events.find((e) => e.id === c.edit)?.undone).toBe(undoneAt(d));
    expect(run.events.find((e) => e.id === c.created)?.undone).toBe(false);
    expect(run).toMatchObject({
      undoableCount: 2,
      undoneCount: undoneAt(d) ? 1 : 0,
      undoable: true,
      undone: false,
    });
    const events = await get(
      sessions.member,
      `/api/boards/${c.t.key}/events?type=item.updated&limit=50`,
    );
    const listed = events.json<{ items: { id: number; undone: boolean }[] }>().items;
    // The undo events are item.updated too: the newest has no undo and is live, the one before it
    // is undone, and so on back to the edit.
    const flags = new Map(listed.map((e) => [e.id, e.undone]));
    expect(flags.get(c.edit)).toBe(undoneAt(d));
    c.undos.forEach((id, i) => expect([id, flags.get(id)]).toEqual([id, (d - 1 - i) % 2 === 1]));
  });

  it.each(depths)(
    'lets undo.event act on the edit only when it is live, %i undo(s) deep',
    async (d) => {
      const c = await chain(d);
      if (undoneAt(d)) {
        const e = await fails(c.t, 'undo.event', { eventId: c.edit }, member);
        expect(e).toMatchObject({ code: 'undo_conflict' });
        expect(e.message).toMatch(/undone already/);
        expect((await item(c.itemId)).title).toBe('A');
      } else {
        await must(c.t, 'undo.event', { eventId: c.edit }, member);
        expect((await item(c.itemId)).title).toBe('A');
      }
    },
  );

  it.each(depths)(
    'lets undo.run skip the edit only when it is undone, %i undo(s) deep',
    async (d) => {
      const c = await chain(d);
      const out = await undoRun(c.t, c.runId);
      if (undoneAt(d)) {
        expect(out.undoneEventIds).toEqual([c.created]);
        expect(out.skippedEvents).toEqual([
          { eventId: c.edit, type: 'item.updated', reason: 'already_undone' },
        ]);
      } else {
        expect(out.undoneEventIds).toEqual([c.edit, c.created]);
        expect(out.skippedEvents).toEqual([]);
      }
      expect((await item(c.itemId)).title).toBe('A');
      expect((await item(c.itemId)).archived_at).not.toBeNull();
      const run = (await feed(sessions.member, c.t.key)).items[0] as FeedRun;
      expect(run).toMatchObject({ undoneCount: 2, undoable: false, undone: true });
      // And it is spent: both changes count as undone now.
      expect((await fails(c.t, 'undo.run', { runId: c.runId }, member)).message).toMatch(
        /undone already/,
      );
    },
  );

  it('follows the undo that is live, not the newest one: an older undo revived by undoing its undo', async () => {
    // E; u1 undoes E; u2 undoes u1 (E live again); u3 undoes E again; u4 undoes u3 (E live);
    // u5 undoes u2. u2 is undone, so u1 is live again, and E is undone through u1 although
    // its newest undo (u3) is itself undone.
    const c = await chain(3);
    const [u1, u2, u3] = c.undos as [number, number, number];
    expect((await item(c.itemId)).title).toBe('A');
    await must(c.t, 'undo.event', { eventId: u3 }, member); // u4: E live, title B
    expect((await item(c.itemId)).title).toBe('B');
    await must(c.t, 'undo.event', { eventId: u2 }, member); // u5: u1 live again, title A
    expect((await item(c.itemId)).title).toBe('A');
    expect(u1).toBeLessThan(u2);
    const run = (await feed(sessions.member, c.t.key)).items[0] as FeedRun;
    expect(run.events.find((e) => e.id === c.edit)?.undone).toBe(true);
    expect(run).toMatchObject({ undoneCount: 1, undoable: true });
    const e = await fails(c.t, 'undo.event', { eventId: c.edit }, member);
    expect(e.message).toMatch(/undone already/);
    const out = await undoRun(c.t, c.runId);
    expect(out.skippedEvents).toMatchObject([{ eventId: c.edit, reason: 'already_undone' }]);
  });

  it('agrees with the recursive definition on random trees of undos, whatever alias it is given', async () => {
    const t = await board();
    await must(t, 'item.create', { type: 'task', title: 'Seed' }, member);
    const seed = await f.scalar<string>(
      'select id::text as v from events where board_id = $1 order by id limit 1',
      [t.id],
    );
    // A small deterministic generator, so a failure repeats.
    let state = 12345;
    const next = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % n;
    };
    const ids: number[] = [];
    const parentOf = new Map<number, number | null>();
    for (let i = 0; i < 80; i += 1) {
      // A third of the events are changes; the others undo an earlier event, so trees get deep
      // (an undo of the newest one extends a chain) and wide (an event is undone more than once).
      const target =
        ids.length === 0 || next(3) === 0
          ? null
          : next(2) === 0
            ? (ids.at(-1) as number)
            : (ids[next(ids.length)] as number);
      const id = Number(
        await f.scalar<string>(
          `insert into events (board_id, occurred_at, entity_type, entity_id, item_id, entity_version,
             type, actor_type, actor_id, trigger_type, command_id, undoable, undo_of, payload)
           select board_id, occurred_at, entity_type, entity_id, item_id, entity_version, type,
                  actor_type, actor_id, trigger_type, gen_random_uuid(), undoable, $2::bigint, payload
             from events where id = $1 returning id::text as v`,
          [seed, target],
        ),
      );
      ids.push(id);
      parentOf.set(id, target);
    }
    const children = new Map<number, number[]>();
    for (const [id, parent] of parentOf) {
      if (parent !== null) children.set(parent, [...(children.get(parent) ?? []), id]);
    }
    // The definition, spelled out: undone when some undo of it is not undone.
    const memo = new Map<number, boolean>();
    const undone = (id: number): boolean => {
      const known = memo.get(id);
      if (known !== undefined) return known;
      const answer = (children.get(id) ?? []).some((c) => !undone(c));
      memo.set(id, answer);
      return answer;
    };
    expect(ids.some((id) => undone(id))).toBe(true);
    expect(ids.some((id) => (children.get(id) ?? []).length > 0 && !undone(id))).toBe(true);
    const depth = (id: number): number =>
      1 + Math.max(0, ...(children.get(id) ?? []).map((c) => depth(c)));
    expect(Math.max(...ids.map(depth))).toBeGreaterThanOrEqual(4);

    for (const alias of ['e', 'c', 'u', 'ev']) {
      const rows = await f.rows<{ id: string; undone: boolean }>(
        `select ${alias}.id::text as id, ${undoneSql(alias)} as undone
           from events ${alias} where ${alias}.board_id = $1`,
        [t.id],
      );
      for (const row of rows) {
        expect([alias, row.id, row.undone]).toEqual([alias, row.id, undone(Number(row.id))]);
      }
      expect(rows.length).toBeGreaterThan(ids.length);
    }
  });
});

describe('undo.run: the item history offers every live undo event (P3-34)', () => {
  it('lists each undo event of a run as undoable and not undone, and undoes one that is not the lowest of its command', async () => {
    const t = await board();
    const runId = randomUUID();
    const id = await ansonRun(t, runId, 'History');
    const before = await lastEventId(t);
    await undoRun(t, runId);
    const written = await eventsAfter(t, before);
    expect(written).toHaveLength(3);
    // One command wrote all three, so the web's "first event of its command" rule used to hide two.
    expect(new Set(written.map((e) => e.command_id)).size).toBe(1);

    const key = await f.scalar<string>('select key as v from items where id = $1', [id]);
    const history = await call(
      api.app,
      sessions.member,
      'GET',
      `/api/boards/${t.key}/items/${key}/history?limit=50`,
    );
    expect(history.statusCode).toBe(200);
    const events = history.json<{
      items: { id: number; undoOf: number | null; undoable: boolean; undone: boolean }[];
    }>().items;
    const undoEvents = events.filter((e) => e.undoOf !== null);
    expect(undoEvents.map((e) => e.id).sort()).toEqual(written.map((e) => Number(e.id)).sort());
    for (const e of undoEvents) expect([e.id, e.undoable, e.undone]).toEqual([e.id, true, false]);

    // The last one written (the item archive, not the lowest id of its command) is undone on its own, as the History button does.
    const newest = Number((written[2] as Row).id);
    await must(t, 'undo.event', { eventId: newest }, member);
    const after = await call(
      api.app,
      sessions.member,
      'GET',
      `/api/boards/${t.key}/items/${key}/history?limit=50`,
    );
    const flags = after
      .json<{ items: { id: number; undone: boolean; undoOf: number | null }[] }>()
      .items.filter((e) => e.undoOf !== null && written.some((w) => Number(w.id) === e.id));
    expect(flags.map((e) => [e.id === newest, e.undone])).toEqual(
      flags.map((e) => [e.id === newest, e.id === newest]),
    );
  });
});
