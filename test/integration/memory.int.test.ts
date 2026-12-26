import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineCommand } from '../../src/server/commands/define';
import { memoryRemember } from '../../src/server/commands/memory';
import { acceptBatch } from '../../src/server/commands/proposal-service';
import { createRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandResult } from '../../src/server/commands/types';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import { executeCommand } from '../../src/server/commands/pipeline';
import { AUTONOMY_ACTION_TYPES } from '../../src/shared/autonomy';
import type { AutonomyActionType } from '../../src/shared/autonomy';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { ok } from '../../src/shared/result';
import { call, errorOf, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { listen } from '../support/listen';
import { addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';
import { ensureRun, seedProposal } from '../support/proposals';

/**
 * Anson memory (P3-18; design 4.3, 7.5, 8.1; REQ-TOOL-09, REQ-BRD-07): a person's `remember` and
 * `forget` apply, Anson's are always proposals, the board holds at most 50 active entries, and the
 * list route is for Members and Owners. Real PostgreSQL; no model is involved.
 */

const U = userIds('1b');
let db: TestDb;
let f: ProposalFixture;
let api: ApiHarness;
const sessions: Record<keyof typeof U, Session> = {} as never;

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  await addUsers(db, U, 'mem');
  f = createFixture(db, U, 'ME');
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

const applied = (res: CommandResult): { value: Record<string, unknown>; eventIds: number[] } => {
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(
      `expected applied, got ${res.ok ? res.value.status : `${res.error.code}: ${res.error.message}`}`,
    );
  }
  return res.value as { value: Record<string, unknown>; eventIds: number[] };
};
const failed = (res: CommandResult): string => (res.ok ? res.value.status : res.error.code);
const message = (res: CommandResult): string => (res.ok ? '' : res.error.message);

const remember = (t: Board, text: string, actor: Actor = member, kind = 'fact') =>
  f.exec('memory.remember', { kind, text }, actor, t.key);
const forget = (t: Board, memoryId: string, actor: Actor = member) =>
  f.exec('memory.forget', { memoryId }, actor, t.key);
const memoryId = (res: CommandResult): string => applied(res).value.memoryId as string;

interface MemoryRow {
  id: string;
  board_id: string;
  kind: string;
  text: string;
  source: string;
  approved_by: string | null;
  source_run_id: string | null;
  created_at: Date;
  archived_at: Date | null;
  version: number;
}
const entries = (t: Board, active = false): Promise<MemoryRow[]> =>
  f.rows<MemoryRow>(
    `select id, board_id, kind, text, source, approved_by, source_run_id, created_at, archived_at,
            version
       from anson_memory where board_id = $1 ${active ? 'and archived_at is null' : ''}
      order by created_at, id`,
    [t.id],
  );
const activeCount = async (t: Board): Promise<number> => (await entries(t, true)).length;
const entry = async (id: string): Promise<MemoryRow> => {
  const rows = await f.rows<MemoryRow>('select * from anson_memory where id = $1', [id]);
  return rows[0] as MemoryRow;
};
const proposalCount = (t: Board): Promise<number> =>
  f.scalar<number>('select count(*)::int as v from proposals where board_id = $1', [t.id]);
const lastEventId = (t: Board): Promise<number> =>
  f.scalar<number>('select coalesce(max(id), 0)::int as v from events where board_id = $1', [t.id]);

/** `n` entries made by the member, "Note 0" and so on, a minute apart. */
async function fill(t: Board, n: number, prefix = 'Note'): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    f.clock.advance(60_000);
    ids.push(memoryId(await remember(t, `${prefix} ${i}`)));
  }
  return ids;
}

/** Anson's `remember`, which must come back as a proposal. */
const proposeRemember = (t: Board, text: string, kind = 'fact', runId?: string) =>
  f.propose(t, 'memory.remember', { kind, text }, runId === undefined ? {} : { runId });

describe('a person remembers and forgets (REQ-TOOL-09#2)', () => {
  it('applies a member remember at once, as source human with no approver', async () => {
    const t = await f.teamBoard();
    const before = await lastEventId(t);
    f.clock.advance(1000);
    const res = applied(await remember(t, '  Alex prefers\nmornings  ', member, 'preference'));
    expect(res.value).toMatchObject({ version: 1 });
    const row = await entry(res.value.memoryId as string);
    expect(row).toMatchObject({
      board_id: t.id,
      kind: 'preference',
      text: 'Alex prefers mornings',
      source: 'human',
      approved_by: null,
      source_run_id: null,
      archived_at: null,
      version: 1,
    });
    expect(row.created_at.toISOString()).toBe(f.clock.now().toISOString());
    expect(await proposalCount(t)).toBe(0);

    // One event, in the command's transaction: ids, enums and a count, never the text.
    const events = await f.events(t.id, before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'memory.added',
      entity_type: 'memory',
      entity_id: row.id,
      item_id: null,
      actor_type: 'user',
      actor_id: U.member,
      approved_by: null,
      run_id: null,
      undoable: true,
      payload: { after: { kind: 'preference', source: 'human' }, extra: { textLength: 21 } },
    });
    expect(JSON.stringify(events[0]?.payload)).not.toContain('mornings');
    expect(applied(await remember(t, 'We ship on Thursdays', owner)).eventIds).toHaveLength(1);
    expect(await activeCount(t)).toBe(2);
  });

  it('lets an Owner and an instance Admin who is not a member remember', async () => {
    const t = await f.teamBoard();
    expect(failed(await remember(t, 'Owner note', owner))).toBe('applied');
    expect(failed(await remember(t, 'Admin note', admin))).toBe('applied');
    expect(await activeCount(t)).toBe(2);
  });

  it('forgets by archiving: the row stays, the entry leaves the list, and the event holds no text', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Secret-ish fact about the sprint'));
    const before = await lastEventId(t);
    f.clock.advance(5000);
    const res = applied(await forget(t, id));
    expect(res.value).toEqual({ memoryId: id, version: 2 });
    expect(await entry(id)).toMatchObject({ version: 2, text: 'Secret-ish fact about the sprint' });
    expect((await entry(id)).archived_at?.toISOString()).toBe(f.clock.now().toISOString());
    expect(await activeCount(t)).toBe(0);
    const events = await f.events(t.id, before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'memory.archived',
      entity_type: 'memory',
      entity_id: id,
      actor_type: 'user',
      actor_id: U.member,
      undoable: true,
      payload: { before: { archived: false }, after: { archived: true } },
    });
    expect(JSON.stringify(events[0]?.payload)).not.toContain('Secret');
    // Nothing is deleted: the runtime role cannot, and the command never tries.
    expect((await entries(t)).length).toBe(1);
    await expect(db.app.query('delete from anson_memory where id = $1', [id])).rejects.toThrow();
  });

  it('refuses a Viewer, hides the board from a stranger, and writes nothing', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'A fact'));
    const before = await lastEventId(t);
    for (const actor of [viewer]) {
      const r = await remember(t, 'Viewer note', actor);
      expect(failed(r)).toBe('forbidden');
      expect(failed(await forget(t, id, actor))).toBe('forbidden');
    }
    expect(failed(await remember(t, 'Stranger note', stranger))).toBe('not_found');
    expect(failed(await forget(t, id, stranger))).toBe('not_found');
    expect(await activeCount(t)).toBe(1);
    expect(await lastEventId(t)).toBe(before);
  });

  it('refuses the system actor and an archived board', async () => {
    const t = await f.teamBoard();
    const asSystem = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'x' },
      { type: 'system', job: 'housekeeping' },
      t.key,
    );
    expect(failed(asSystem)).toBe('forbidden');
    const version = await f.scalar<number>('select version as v from boards where id = $1', [t.id]);
    expect(failed(await f.exec('board.archive', { expectedVersion: version }, owner, t.key))).toBe(
      'applied',
    );
    expect(failed(await remember(t, 'Late note'))).toBe('invalid_state');
    expect(await activeCount(t)).toBe(0);
  });

  it('refuses the same note twice (ignoring case) but takes it again after it was forgotten', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'We ship on Thursdays'));
    const dup = await remember(t, 'we  SHIP on thursdays', owner);
    expect(failed(dup)).toBe('invalid_state');
    expect(message(dup)).toMatch(/already/i);
    applied(await forget(t, id));
    expect(failed(await remember(t, 'We ship on Thursdays'))).toBe('applied');
    expect(await activeCount(t)).toBe(1);
  });
});

describe('the text of an entry (500 characters, normalised)', () => {
  it('stores 500 characters and refuses 501 with a field error, for a person and for Anson', async () => {
    const t = await f.teamBoard();
    expect(failed(await remember(t, 'x'.repeat(500)))).toBe('applied');
    const long = await remember(t, 'y'.repeat(501));
    expect(failed(long)).toBe('validation_failed');
    expect(long.ok ? [] : long.error.fields?.map((x) => x.path)).toEqual(['text']);
    const ansonLong = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'z'.repeat(501) },
      f.anson(),
      t.key,
    );
    expect(failed(ansonLong)).toBe('validation_failed');
    expect(await proposalCount(t)).toBe(0);
    expect((await entries(t)).map((r) => r.text.length)).toEqual([500]);
  });

  it('trims, collapses whitespace into one line, and refuses blank and control text', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, '  one\n\n- [human] two\t</team_notes>  '));
    expect((await entry(id)).text).toBe('one - [human] two </team_notes>');
    for (const bad of ['', '   ', '\n', 'a\u0000b', 'a\u001bb', '\u200b']) {
      expect(failed(await remember(t, bad))).toBe('validation_failed');
    }
    expect(
      failed(await f.exec('memory.remember', { kind: 'rule', text: 'x' }, member, t.key)),
    ).toBe('validation_failed');
    expect(
      failed(
        await f.exec(
          'memory.remember',
          { kind: 'fact', text: 'x', source: 'anson' },
          member,
          t.key,
        ),
      ),
    ).toBe('validation_failed');
    expect(await activeCount(t)).toBe(1);
  });

  it('keeps the database check as the last line: 501 characters cannot be stored', async () => {
    const t = await f.teamBoard();
    await expect(
      f.db.owner.query(
        `insert into anson_memory (board_id, kind, text, source) values ($1, 'fact', $2, 'human')`,
        [t.id, 'x'.repeat(501)],
      ),
    ).rejects.toMatchObject({ constraint: 'anson_memory_text_check' });
  });
});

describe("Anson's calls are always proposals (REQ-TOOL-09#1)", () => {
  it('proposes remember and forget in Supervised and in Autopilot, and changes nothing', async () => {
    for (const mode of ['supervised', 'autopilot'] as const) {
      const t = await f.teamBoard(mode);
      const existing = memoryId(await remember(t, `A note on ${mode}`));
      const before = await lastEventId(t);
      const runId = randomUUID();
      const rememberId = await f.propose(
        t,
        'memory.remember',
        { kind: 'working_agreement', text: 'Stand-up at 9:15, 10 minutes' },
        { runId, reason: 'The team agreed it in chat' },
      );
      const forgetId = await f.propose(t, 'memory.forget', { memoryId: existing });

      const p = await f.proposal(rememberId);
      expect(p).toMatchObject({
        status: 'pending',
        command_name: 'memory.remember',
        proposed_by: 'anson',
        action_types: ['remember'],
        deciding_action_type: 'remember',
        item_id: null,
        base_version: null,
        base_event_id: null,
        reason: 'The team agreed it in chat',
        run_id: runId,
        summary: 'Remember a working agreement',
      });
      expect(p.input).toEqual({ kind: 'working_agreement', text: 'Stand-up at 9:15, 10 minutes' });
      expect(p.preview).toEqual([
        { field: 'kind', from: null, to: 'working_agreement' },
        { field: 'text', from: null, to: 'Stand-up at 9:15, 10 minutes' },
      ]);
      const q = await f.proposal(forgetId);
      expect(q).toMatchObject({
        command_name: 'memory.forget',
        action_types: ['remember'],
        summary: 'Forget a note from Anson memory',
      });
      expect(q.preview).toEqual([
        { field: 'kind', from: 'fact', to: null },
        { field: 'text', from: `A note on ${mode}`, to: null },
      ]);

      // Nothing was written: the entry is still there, no new one exists, two proposal events only.
      expect(await activeCount(t)).toBe(1);
      expect((await entry(existing)).archived_at).toBeNull();
      const events = await f.events(t.id, before);
      expect(events.map((e) => e.type)).toEqual(['proposal.created', 'proposal.created']);
      expect(JSON.stringify(events)).not.toContain('Stand-up');
    }
  });

  it('proposes whatever the stored level says short of never, and `never` blocks without a proposal', async () => {
    const t = await f.teamBoard('autopilot');
    const level = (v: string) =>
      f.db.owner.query(
        `update autonomy_settings set level = $2 where board_id = $1 and action_type = 'remember'`,
        [t.id, v],
      );
    // The preset row is `ask`; a missing row reads as `ask` too.
    await f.db.owner.query(
      `delete from autonomy_settings where board_id = $1 and action_type = 'remember'`,
      [t.id],
    );
    await f.propose(t, 'memory.remember', { kind: 'fact', text: 'No row' });
    await f.db.owner.query(
      `insert into autonomy_settings (board_id, action_type, level) values ($1, 'remember', 'ask')`,
      [t.id],
    );
    await f.propose(t, 'memory.remember', { kind: 'fact', text: 'Ask row' });
    await level('never');
    const blocked = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'Blocked' },
      f.anson(),
      t.key,
    );
    expect(failed(blocked)).toBe('autonomy_blocked');
    expect(await proposalCount(t)).toBe(2);
    // A person is not an Anson call: `never` does not stop a person.
    expect(failed(await remember(t, 'By hand'))).toBe('applied');
  });

  it('cannot set remember to auto: the command and the database both refuse', async () => {
    const t = await f.teamBoard('autopilot');
    const res = await f.exec(
      'autonomy.setLevel',
      { actionType: 'remember', level: 'auto' },
      owner,
      t.key,
    );
    expect(failed(res)).toBe('validation_failed');
    expect(res.ok ? [] : res.error.fields?.map((x) => x.path)).toEqual(['level']);
    await expect(
      f.db.owner.query(
        `update autonomy_settings set level = 'auto' where board_id = $1 and action_type = 'remember'`,
        [t.id],
      ),
    ).rejects.toMatchObject({ constraint: 'autonomy_settings_remember_check' });
    expect(
      await f.scalar<string>(
        `select level as v from autonomy_settings where board_id = $1 and action_type = 'remember'`,
        [t.id],
      ),
    ).toBe('ask');
    expect(failed(await f.exec('autonomy.setMode', { mode: 'autopilot' }, owner, t.key))).not.toBe(
      'internal',
    );
    expect(
      await f.scalar<string>(
        `select level as v from autonomy_settings where board_id = $1 and action_type = 'remember'`,
        [t.id],
      ),
    ).toBe('ask');
  });

  it('still proposes when the approval check of P3-15 says yes to everything (bypassed on purpose)', async () => {
    const t = await f.teamBoard('autopilot');
    const existing = memoryId(await remember(t, 'Already known'));
    const asked: AutonomyActionType[][] = [];
    const yesToAll = (callInfo: { actionTypes: readonly AutonomyActionType[] }) => {
      asked.push([...callInfo.actionTypes]);
      return Promise.resolve(new Set<AutonomyActionType>(AUTONOMY_ACTION_TYPES));
    };
    const runExec = async (name: string, input: unknown) => {
      const runId = randomUUID();
      await ensureRun(db, t.id, runId);
      return executeCommand(name, input, {
        actor: {
          type: 'anson',
          runId,
          // A user's own request, the one case where an approved `ask` may apply.
          trigger: { type: 'request', ref: 'msg-1' },
          reason: 'The user said "remember that we ship on Thursdays"',
          confirmsUserRequest: 'remember that we ship on Thursdays',
        },
        boardKey: t.key,
        clock: f.clock,
        requestId: 'req-bypass',
        pool: db.app,
        anson: { writeLimiter: new WriteLimiter(), approvedTypes: yesToAll },
      });
    };
    const remembered = await runExec('memory.remember', {
      kind: 'fact',
      text: 'We ship on Thursdays',
    });
    expect(remembered.ok && remembered.value.status).toBe('proposed');
    const forgotten = await runExec('memory.forget', { memoryId: existing });
    expect(forgotten.ok && forgotten.value.status).toBe('proposed');

    // The bypassed check really was consulted, and still nothing was written.
    expect(asked).toEqual([['remember'], ['remember']]);
    expect(await activeCount(t)).toBe(1);
    expect((await entry(existing)).archived_at).toBeNull();
    expect(await proposalCount(t)).toBe(2);
  });

  it('refuses in the command itself when a mistake upstream would let it apply', async () => {
    const t = await f.teamBoard('autopilot');
    // A copy of the real definition that wrongly names an action type that is `auto`: the resolver
    // applies it, and `run` must still refuse an Anson call that no person approved.
    const mislabelled = {
      ...memoryRemember,
      actionTypes: (): AutonomyActionType[] => ['pin_chart'],
    };
    const registry = createRegistry([mislabelled]);
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const res = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'Slipped through' },
      f.anson(runId),
      t.key,
      registry,
    );
    expect(failed(res)).toBe('forbidden');
    expect(message(res)).toMatch(/person's approval/);
    expect(await activeCount(t)).toBe(0);
    expect(await proposalCount(t)).toBe(0);
  });

  it('still proposes when the stored row was tampered to auto (the constraint dropped on purpose)', async () => {
    const t = await f.teamBoard('autopilot');
    await f.db.owner.query(
      'alter table autonomy_settings drop constraint autonomy_settings_remember_check',
    );
    try {
      await f.db.owner.query(
        `update autonomy_settings set level = 'auto' where board_id = $1 and action_type = 'remember'`,
        [t.id],
      );
      await f.propose(t, 'memory.remember', { kind: 'fact', text: 'Tampered' });
      expect(await activeCount(t)).toBe(0);
    } finally {
      await f.db.owner.query(
        `update autonomy_settings set level = 'ask' where action_type = 'remember'`,
      );
      await f.db.owner.query(
        `alter table autonomy_settings add constraint autonomy_settings_remember_check
           check (action_type <> 'remember' or level <> 'auto')`,
      );
    }
  });

  it('refuses a paused Anson before anything is stored', async () => {
    const t = await f.teamBoard('supervised');
    expect(failed(await f.exec('anson.pause', {}, member, t.key))).toBe('applied');
    const paused = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'While paused' },
      f.anson(),
      t.key,
    );
    expect(failed(paused)).toBe('paused');
    expect(await proposalCount(t)).toBe(0);
  });

  it('does not let Anson propose into a full memory, or a duplicate, or an unknown entry', async () => {
    const t = await f.teamBoard('supervised');
    await fill(t, 50);
    const full = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'One too many' },
      f.anson(),
      t.key,
    );
    expect(failed(full)).toBe('invalid_state');
    expect(message(full)).toMatch(/forget one first/i);
    const dup = await f.exec('memory.remember', { kind: 'fact', text: 'note 3' }, f.anson(), t.key);
    expect(failed(dup)).toBe('invalid_state');
    const unknown = await f.exec('memory.forget', { memoryId: randomUUID() }, f.anson(), t.key);
    expect(failed(unknown)).toBe('not_found');
    expect(await proposalCount(t)).toBe(0);
  });
});

describe('accepting an Anson proposal (approved_by)', () => {
  it('writes the entry as source anson, approved by the person, from the proposing run', async () => {
    const t = await f.teamBoard();
    const runId = randomUUID();
    const proposalId = await proposeRemember(t, 'Alex is out on Fridays', 'fact', runId);
    const before = await lastEventId(t);
    f.clock.advance(1000);
    const res = applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    const id = (res.value.result as { memoryId: string }).memoryId;
    expect(await entry(id)).toMatchObject({
      board_id: t.id,
      kind: 'fact',
      text: 'Alex is out on Fridays',
      source: 'anson',
      approved_by: U.member,
      source_run_id: runId,
      archived_at: null,
      version: 1,
    });
    const p = await f.proposal(proposalId);
    expect(p).toMatchObject({ status: 'accepted', decided_by: U.member });
    expect(p.final_input).toEqual({ kind: 'fact', text: 'Alex is out on Fridays' });

    const events = await f.events(t.id, before);
    expect(events.map((e) => e.type).sort()).toEqual(['memory.added', 'proposal.accepted']);
    const added = events.find((e) => e.type === 'memory.added');
    expect(added).toMatchObject({
      entity_id: id,
      actor_type: 'anson',
      actor_id: ANSON_USER_ID,
      approved_by: U.member,
      run_id: runId,
      undoable: true,
      payload: { after: { kind: 'fact', source: 'anson' } },
    });
    expect(p.result_event_ids).toEqual([added?.id]);
    expect(JSON.stringify(events)).not.toContain('Fridays');
  });

  it('lets the approver edit kind and text before accepting, validated like a new call', async () => {
    const t = await f.teamBoard();
    const proposalId = await proposeRemember(t, 'Ship on Thursday', 'fact');
    const bad = await f.exec(
      'proposal.accept',
      { proposalId, edits: { text: 'z'.repeat(501) } },
      owner,
      t.key,
    );
    expect(failed(bad)).toBe('validation_failed');
    expect((await f.proposal(proposalId)).status).toBe('pending');
    const partial = await f.exec('proposal.accept', { proposalId, fields: ['text'] }, owner, t.key);
    expect(failed(partial)).toBe('validation_failed');
    const res = applied(
      await f.exec(
        'proposal.accept',
        { proposalId, edits: { kind: 'working_agreement', text: ' We ship\non   Thursdays ' } },
        owner,
        t.key,
      ),
    );
    const row = await entry((res.value.result as { memoryId: string }).memoryId);
    expect(row).toMatchObject({
      kind: 'working_agreement',
      text: 'We ship on Thursdays',
      source: 'anson',
      approved_by: U.owner,
    });
  });

  it('forgets on accept, and a Viewer cannot accept either', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Old fact'));
    const proposalId = await f.propose(t, 'memory.forget', { memoryId: id });
    expect(failed(await f.exec('proposal.accept', { proposalId }, viewer, t.key))).toBe(
      'forbidden',
    );
    expect((await entry(id)).archived_at).toBeNull();
    const before = await lastEventId(t);
    applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    expect((await entry(id)).archived_at).not.toBeNull();
    const events = await f.events(t.id, before);
    expect(events.map((e) => e.type).sort()).toEqual(['memory.archived', 'proposal.accepted']);
    expect(events.find((e) => e.type === 'memory.archived')).toMatchObject({
      actor_type: 'anson',
      approved_by: U.member,
    });
    expect((await f.proposal(proposalId)).status).toBe('accepted');
  });

  it('cannot be accepted twice, and a rejected proposal writes nothing', async () => {
    const t = await f.teamBoard();
    const a = await proposeRemember(t, 'Accept once');
    applied(await f.exec('proposal.accept', { proposalId: a }, member, t.key));
    expect(failed(await f.exec('proposal.accept', { proposalId: a }, member, t.key))).toBe(
      'invalid_state',
    );
    const r = await proposeRemember(t, 'Reject me');
    applied(await f.exec('proposal.reject', { proposalId: r, reason: 'No' }, member, t.key));
    expect(failed(await f.exec('proposal.accept', { proposalId: r }, member, t.key))).toBe(
      'invalid_state',
    );
    expect((await entries(t)).map((x) => x.text)).toEqual(['Accept once']);
  });

  it('fails an accept of a forget when the entry was forgotten meanwhile, and keeps the proposal pending', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Gone soon'));
    const proposalId = await f.propose(t, 'memory.forget', { memoryId: id });
    applied(await forget(t, id));
    expect(failed(await f.exec('proposal.accept', { proposalId }, member, t.key))).toBe(
      'invalid_state',
    );
    expect((await f.proposal(proposalId)).status).toBe('pending');
  });
});

describe('the cap of 50 active entries (REQ-TOOL-09#2)', () => {
  it('refuses the 51st with a message to forget one, and takes it after a forget', async () => {
    const t = await f.teamBoard();
    const ids = await fill(t, 50);
    expect(await activeCount(t)).toBe(50);
    const before = await lastEventId(t);
    const res = await remember(t, 'The 51st');
    expect(failed(res)).toBe('invalid_state');
    expect(message(res)).toMatch(/forget one first/i);
    expect(await activeCount(t)).toBe(50);
    expect(await lastEventId(t)).toBe(before);
    expect(failed(await remember(t, 'The 51st by an Owner', owner))).toBe('invalid_state');

    applied(await forget(t, ids[0] as string));
    expect(await activeCount(t)).toBe(49);
    expect(failed(await remember(t, 'The 51st, now 50th'))).toBe('applied');
    expect(await activeCount(t)).toBe(50);
    // Forgotten entries do not count and stay in the table.
    expect((await entries(t)).length).toBe(51);
  });

  it('holds under the board lock: concurrent remembers at 49 let exactly one through', async () => {
    const t = await f.teamBoard();
    await fill(t, 49);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => remember(t, `Racer ${i}`, i % 2 === 0 ? member : owner)),
    );
    expect(results.filter((r) => failed(r) === 'applied')).toHaveLength(1);
    expect(results.filter((r) => failed(r) === 'invalid_state')).toHaveLength(5);
    expect(await activeCount(t)).toBe(50);
  });

  it('holds when a remember and an accept race for the last place', async () => {
    const t = await f.teamBoard();
    await fill(t, 49);
    const proposalId = await proposeRemember(t, 'The proposed one');
    const [a, b] = await Promise.all([
      remember(t, 'The typed one'),
      f.exec('proposal.accept', { proposalId }, owner, t.key),
    ]);
    expect([failed(a), failed(b)].sort()).toEqual(['applied', 'invalid_state']);
    expect(await activeCount(t)).toBe(50);
    const status = (await f.proposal(proposalId)).status;
    expect(status).toBe(failed(b) === 'applied' ? 'accepted' : 'pending');
  });

  it('fails an accept at the cap cleanly and keeps the proposal pending', async () => {
    const t = await f.teamBoard();
    await fill(t, 48);
    const proposalId = await proposeRemember(t, 'Proposed at 48');
    const other = await proposeRemember(t, 'Proposed second at 48');
    expect(await proposalCount(t)).toBe(2);
    await fill(t, 2, 'Filler');
    expect(await activeCount(t)).toBe(50);

    const before = await lastEventId(t);
    const res = await f.exec('proposal.accept', { proposalId }, member, t.key);
    expect(failed(res)).toBe('invalid_state');
    expect(message(res)).toMatch(/forget one first/i);
    expect(await activeCount(t)).toBe(50);
    expect(await lastEventId(t)).toBe(before);
    expect(await f.proposal(proposalId)).toMatchObject({
      status: 'pending',
      decided_by: null,
      decided_at: null,
      final_input: null,
      result_event_ids: [],
    });

    // A batch reports it as a failure with the code and goes on, like any other failing proposal.
    const batch = await acceptBatch(
      {
        pool: db.app,
        clock: f.clock,
        requestId: 'req-batch',
        boardKey: t.key,
        userId: U.member,
        instanceRole: 'user',
      },
      [proposalId, other],
    );
    expect(batch.ok && batch.value.map((r) => [r.proposalId, r.status, r.error?.code])).toEqual([
      [proposalId, 'failure', 'invalid_state'],
      [other, 'failure', 'invalid_state'],
    ]);
    expect(await activeCount(t)).toBe(50);

    // After a forget the same accept goes through: the proposal was never lost.
    const [first] = await entries(t, true);
    applied(await forget(t, (first as MemoryRow).id));
    applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    expect(await activeCount(t)).toBe(50);
    expect((await f.proposal(proposalId)).status).toBe('accepted');
    expect((await f.proposal(other)).status).toBe('pending');
  });
});

describe('forgetting an entry that is not there', () => {
  it('answers not_found for an unknown id and for an entry of another board', async () => {
    const a = await f.teamBoard();
    const b = await f.teamBoard();
    const onA = memoryId(await remember(a, 'Only on A'));
    expect(failed(await forget(a, randomUUID()))).toBe('not_found');
    expect(failed(await forget(b, onA))).toBe('not_found');
    expect(failed(await forget(b, onA, owner))).toBe('not_found');
    expect((await entry(onA)).archived_at).toBeNull();
    // Anson cannot reach it either: no proposal for another board's entry.
    const viaAnson = await f.exec('memory.forget', { memoryId: onA }, f.anson(), b.key);
    expect(failed(viaAnson)).toBe('not_found');
    expect(await proposalCount(b)).toBe(0);
  });

  it('answers invalid_state for an entry that was forgotten already', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Forget me twice'));
    applied(await forget(t, id));
    expect(failed(await forget(t, id))).toBe('invalid_state');
    expect((await entry(id)).version).toBe(2);
  });
});

describe('two boards (REQ-BRD-07#2)', () => {
  it('keeps entries, the cap, proposals and the list of one board out of the other', async () => {
    const a = await f.teamBoard();
    const b = await f.teamBoard();
    await fill(a, 50, 'On A');
    const onB = memoryId(await remember(b, 'On B'));
    // The cap is per board: A is full, B is not.
    expect(failed(await remember(a, 'One more on A'))).toBe('invalid_state');
    expect(failed(await remember(b, 'On A 0'))).toBe('applied');

    const listA = (
      await call(api.app, sessions.member, 'GET', `/api/boards/${a.key}/memory`)
    ).json<{ items: { id: string; text: string }[] }>().items;
    const listB = (
      await call(api.app, sessions.member, 'GET', `/api/boards/${b.key}/memory`)
    ).json<{ items: { id: string; text: string }[] }>().items;
    expect(listA).toHaveLength(50);
    expect(listA.every((x) => x.text.startsWith('On A'))).toBe(true);
    expect(listB.map((x) => x.text).sort()).toEqual(['On A 0', 'On B']);
    expect(listA.map((x) => x.id)).not.toContain(onB);

    // A proposal of B cannot be accepted, or even seen, through A.
    const proposalB = await proposeRemember(b, 'Proposed on B');
    expect(failed(await f.exec('proposal.accept', { proposalId: proposalB }, member, a.key))).toBe(
      'not_found',
    );
    expect(failed(await f.exec('proposal.reject', { proposalId: proposalB }, member, a.key))).toBe(
      'not_found',
    );
    expect((await f.proposal(proposalB)).status).toBe('pending');

    // Forgetting on B leaves A alone, and the other way round.
    applied(await forget(b, onB));
    expect(await activeCount(a)).toBe(50);
    const a0 = (await entries(a, true))[0] as MemoryRow;
    expect(failed(await forget(b, a0.id))).toBe('not_found');
    expect(await activeCount(a)).toBe(50);

    // An accepted proposal of B lands on B only.
    applied(await f.exec('proposal.accept', { proposalId: proposalB }, member, b.key));
    expect((await entries(b, true)).map((x) => x.text).sort()).toEqual(['On A 0', 'Proposed on B']);
    expect(await activeCount(a)).toBe(50);
  });

  it('keeps the memory of a board out of the board a user is not a member of', async () => {
    const a = await f.teamBoard();
    await remember(a, 'Visible to A members');
    const other = await f.teamBoard();
    await f.db.owner.query('delete from board_members where board_id = $1 and user_id = $2', [
      other.id,
      U.member,
    ]);
    const res = await call(api.app, sessions.member, 'GET', `/api/boards/${other.key}/memory`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Visible');
  });
});

describe('GET /api/boards/:key/memory', () => {
  const get = (s: Session | undefined, key: string, qs = ''): Promise<Res> =>
    call(api.app, s, 'GET', `/api/boards/${key}/memory${qs}`);

  it('lists the active entries oldest first, for a Member, an Owner and an Admin', async () => {
    const t = await f.teamBoard();
    const first = memoryId(await remember(t, 'First note', member, 'preference'));
    f.clock.advance(60_000);
    const second = memoryId(await remember(t, 'Second note', owner, 'working_agreement'));
    f.clock.advance(60_000);
    const proposalId = await proposeRemember(t, 'Third, from Anson', 'fact');
    f.clock.advance(60_000);
    applied(await f.exec('proposal.accept', { proposalId }, owner, t.key));
    const gone = memoryId(await remember(t, 'Forgotten note'));
    applied(await forget(t, gone));

    for (const who of [sessions.member, sessions.owner, sessions.admin]) {
      const res = await get(who, t.key);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toMatch(/no-store/);
      const body = res.json<{
        items: {
          id: string;
          kind: string;
          text: string;
          source: string;
          approvedBy: { id: string; displayName: string } | null;
          sourceRunId: string | null;
          createdAt: string;
          version: number;
        }[];
        limit: number;
      }>();
      expect(body.limit).toBe(50);
      expect(body.items.map((x) => [x.text, x.kind, x.source])).toEqual([
        ['First note', 'preference', 'human'],
        ['Second note', 'working_agreement', 'human'],
        ['Third, from Anson', 'fact', 'anson'],
      ]);
      expect(body.items[0]).toMatchObject({ id: first, approvedBy: null, sourceRunId: null });
      expect(body.items[1]?.id).toBe(second);
      expect(body.items[2]?.approvedBy).toEqual({ id: U.owner, displayName: 'Owner mem' });
      expect(body.items[2]?.sourceRunId).toEqual(expect.any(String));
      expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
        'approvedBy',
        'createdAt',
        'id',
        'kind',
        'source',
        'sourceRunId',
        'text',
        'version',
      ]);
    }
  });

  it('answers an empty list for a board with no memory', async () => {
    const t = await f.teamBoard();
    const res = await get(sessions.member, t.key);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], limit: 50 });
  });

  it('refuses a Viewer (403), hides the board from a stranger (404) and needs a session (401)', async () => {
    const t = await f.teamBoard();
    await remember(t, 'Team only');
    const viewerRes = await get(sessions.viewer, t.key);
    expect(viewerRes.statusCode).toBe(403);
    expect(errorOf(viewerRes).code).toBe('forbidden');
    expect(viewerRes.body).not.toContain('Team only');

    const stranger404 = await get(sessions.stranger, t.key);
    expect(stranger404.statusCode).toBe(404);
    expect(stranger404.body).not.toContain('Team only');
    // The same answer as for a board that does not exist.
    const missing = await get(sessions.stranger, 'NOPE9');
    expect(missing.statusCode).toBe(404);
    expect(errorOf(stranger404).code).toBe(errorOf(missing).code);
    expect(errorOf(stranger404).message).toBe(errorOf(missing).message);

    expect((await get(undefined, t.key)).statusCode).toBe(401);
  });

  it('refuses an unknown query parameter and takes no body', async () => {
    const t = await f.teamBoard();
    expect((await get(sessions.member, t.key, '?limit=5')).statusCode).toBe(422);
    const post = await call(api.app, sessions.member, 'POST', `/api/boards/${t.key}/memory`, {});
    expect(post.statusCode).toBe(404);
  });

  it('writes through the command route: a member remembers and forgets, a viewer cannot, Anson cannot call it', async () => {
    const t = await f.teamBoard();
    const url = (name: string) => `/api/boards/${t.key}/commands/${name}`;
    const made = await call(api.app, sessions.member, 'POST', url('memory.remember'), {
      input: { kind: 'fact', text: 'Through HTTP' },
    });
    expect(made.statusCode).toBe(200);
    const id = made.json<{ value: { memoryId: string } }>().value.memoryId;
    const denied = await call(api.app, sessions.viewer, 'POST', url('memory.remember'), {
      input: { kind: 'fact', text: 'Viewer HTTP' },
    });
    expect(denied.statusCode).toBe(403);
    const forgot = await call(api.app, sessions.member, 'POST', url('memory.forget'), {
      input: { memoryId: id },
    });
    expect(forgot.statusCode).toBe(200);
    expect((await get(sessions.member, t.key)).json<{ items: unknown[] }>().items).toEqual([]);
    // The inverses used by undo are not commands at all.
    const internal = await call(api.app, sessions.member, 'POST', url('undo.memoryArchive'), {
      input: { memoryId: id },
    });
    expect(internal.statusCode).toBe(404);
  });

  it('leaves the text of a memory proposal out of the proposal list for a Viewer only', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Existing note to forget'));
    await proposeRemember(t, 'Proposed secret note');
    await f.propose(
      t,
      'memory.forget',
      { memoryId: id },
      { reason: 'Quoting Proposed secret note' },
    );
    const list = (s: Session) =>
      call(api.app, s, 'GET', `/api/boards/${t.key}/proposals?status=pending`);
    const asMember = await list(sessions.member);
    expect(asMember.statusCode).toBe(200);
    expect(asMember.body).toContain('Proposed secret note');
    expect(asMember.body).toContain('Existing note to forget');
    const asViewer = await list(sessions.viewer);
    expect(asViewer.statusCode).toBe(200);
    expect(asViewer.body).not.toContain('Proposed secret note');
    expect(asViewer.body).not.toContain('Existing note to forget');
    const items = asViewer.json<{ items: { commandName: string; summary: string }[] }>().items;
    expect(items.map((x) => x.commandName).sort()).toEqual(['memory.forget', 'memory.remember']);
    expect(items.map((x) => x.summary).sort()).toEqual([
      'Forget a note from Anson memory',
      'Remember a fact',
    ]);
  });
});

describe('undo (design 4.3: memory events are undoable)', () => {
  it('undoes a remember by forgetting it, and undoes a forget by bringing it back', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Undo me'));
    const added = (await f.events(t.id)).filter((e) => e.type === 'memory.added').pop();
    const undone = applied(
      await f.exec('undo.event', { eventId: Number(added?.id) }, member, t.key),
    );
    expect(undone.eventIds).toHaveLength(1);
    expect((await entry(id)).archived_at).not.toBeNull();
    const archivedEvent = (await f.events(t.id)).filter((e) => e.type === 'memory.archived').pop();
    expect(archivedEvent).toMatchObject({ actor_type: 'user', actor_id: U.member, undoable: true });
    expect(JSON.stringify(archivedEvent?.payload)).not.toContain('Undo me');

    // Undo the undo: the entry is back.
    applied(await f.exec('undo.event', { eventId: Number(archivedEvent?.id) }, member, t.key));
    expect((await entry(id)).archived_at).toBeNull();
    expect((await entry(id)).version).toBe(3);
    // And a person's forget is undone the same way.
    applied(await forget(t, id));
    const forgetEvent = (await f.events(t.id)).filter((e) => e.type === 'memory.archived').pop();
    applied(await f.exec('undo.event', { eventId: Number(forgetEvent?.id) }, owner, t.key));
    expect(await activeCount(t)).toBe(1);
  });

  it('does not bring an entry back into a full memory or next to the same note', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Comes back'));
    applied(await forget(t, id));
    const forgetEvent = Number(
      (await f.events(t.id)).filter((e) => e.type === 'memory.archived').pop()?.id,
    );
    await fill(t, 50);
    const full = await f.exec('undo.event', { eventId: forgetEvent }, member, t.key);
    expect(failed(full)).toBe('undo_conflict');
    expect(message(full)).toMatch(/forget one first/i);
    expect((await entry(id)).archived_at).not.toBeNull();

    const t2 = await f.teamBoard();
    const id2 = memoryId(await remember(t2, 'Same words'));
    applied(await forget(t2, id2));
    const ev2 = Number(
      (await f.events(t2.id)).filter((e) => e.type === 'memory.archived').pop()?.id,
    );
    applied(await remember(t2, 'same words'));
    expect(failed(await f.exec('undo.event', { eventId: ev2 }, member, t2.key))).toBe(
      'undo_conflict',
    );
  });

  it('undoes an accepted Anson proposal together with the rest of its run', async () => {
    const t = await f.teamBoard();
    const runId = randomUUID();
    const proposalId = await proposeRemember(t, 'Run note', 'fact', runId);
    const res = applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    const id = (res.value.result as { memoryId: string }).memoryId;
    expect((await entry(id)).archived_at).toBeNull();
    const undone = applied(await f.exec('undo.run', { runId }, member, t.key));
    expect(undone.value).toMatchObject({ runId });
    expect((await entry(id)).archived_at).not.toBeNull();
    expect(await activeCount(t)).toBe(0);
  });
});

describe('where the text of a note may and may not appear', () => {
  it('is in the entry row and the proposal only: not in events, audit, notifications or autonomy rows', async () => {
    const t = await f.teamBoard('supervised');
    const marker = 'zebra-marker-7731';
    const listener = await listen(db, 'anson_board');
    try {
      const direct = memoryId(await remember(t, `Direct ${marker}`));
      const proposalId = await proposeRemember(t, `Proposed ${marker}`);
      applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
      applied(await forget(t, direct));
      const messages = await listener.settle();
      expect(messages.length).toBeGreaterThanOrEqual(4);
      expect(JSON.stringify(messages)).not.toContain(marker);
    } finally {
      await listener.stop();
    }
    const events = await f.rows<{ payload: unknown; reason: string | null }>(
      'select payload, reason from events where board_id = $1',
      [t.id],
    );
    expect(JSON.stringify(events)).not.toContain(marker);
    const audit = await f.rows('select details from audit_log where board_id = $1', [t.id]);
    expect(JSON.stringify(audit)).not.toContain(marker);
    const summaries = await f.rows<{ summary: string }>(
      'select summary from proposals where board_id = $1',
      [t.id],
    );
    expect(JSON.stringify(summaries)).not.toContain(marker);
    // The only places that hold it: the entry rows, and the proposal's own input and preview.
    expect((await entries(t)).filter((r) => r.text.includes(marker))).toHaveLength(2);
    const holders = await f.rows<{ n: number }>(
      `select count(*)::int as n from proposals where board_id = $1 and input::text like $2`,
      [t.id, `%${marker}%`],
    );
    expect(holders[0]?.n).toBe(1);
  });

  it('does not appear in the activity feed or the event feed of the board', async () => {
    const t = await f.teamBoard();
    const marker = 'giraffe-marker-5520';
    const runId = randomUUID();
    const proposalId = await proposeRemember(t, `Feed ${marker}`, 'fact', runId);
    applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    for (const path of ['activity', 'events']) {
      const res = await call(api.app, sessions.viewer, 'GET', `/api/boards/${t.key}/${path}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(marker);
    }
    const activity = await call(api.app, sessions.viewer, 'GET', `/api/boards/${t.key}/activity`);
    expect(activity.body).toContain('memory.added');
  });
});

describe('text a person cannot see, and canonically equal text', () => {
  it('refuses hidden characters from a person and from Anson, and stores nothing', async () => {
    const t = await f.teamBoard();
    const hidden = `Alex prefers mornings${String.fromCodePoint(0xe0049, 0xe0067, 0xe006e)}`;
    for (const bad of [hidden, 'a\u202Eb', 'a\u200Bb', '\uFEFFa', 'a\u2066b', 'a\uE000b']) {
      expect(failed(await remember(t, bad))).toBe('validation_failed');
      const viaAnson = await f.exec(
        'memory.remember',
        { kind: 'fact', text: bad },
        f.anson(),
        t.key,
      );
      expect(failed(viaAnson)).toBe('validation_failed');
    }
    expect(await proposalCount(t)).toBe(0);
    expect(await entries(t)).toHaveLength(0);
    // An approver cannot edit hidden text in either.
    const proposalId = await proposeRemember(t, 'Looks fine');
    const edited = await f.exec(
      'proposal.accept',
      { proposalId, edits: { text: hidden } },
      member,
      t.key,
    );
    expect(failed(edited)).toBe('validation_failed');
    expect((await f.proposal(proposalId)).status).toBe('pending');
    // Emoji that need the zero-width joiner and the emoji selector are fine.
    expect(failed(await remember(t, 'Team 👨‍👩‍👧 likes ❤️'))).toBe('applied');
  });

  it('stores NFC text and treats canonically equal spellings as one note', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Cafe\u0301 on Fridays'));
    expect((await entry(id)).text).toBe('Caf\u00e9 on Fridays');
    const dup = await remember(t, 'CAF\u00c9 on fridays', owner);
    expect(failed(dup)).toBe('invalid_state');
    expect(await activeCount(t)).toBe(1);
  });

  it('records the length of the text in characters, not UTF-16 units', async () => {
    const t = await f.teamBoard();
    const before = await lastEventId(t);
    applied(await remember(t, '😀'.repeat(300)));
    const [event] = await f.events(t.id, before);
    expect(event?.payload).toMatchObject({ extra: { textLength: 300 } });
  });
});

describe('pending proposals count against the cap', () => {
  it('refuses an Anson remember when notes plus waiting proposals would pass 50', async () => {
    const t = await f.teamBoard();
    await fill(t, 48);
    const first = await proposeRemember(t, 'Waiting one');
    const second = await proposeRemember(t, 'Waiting two');
    const third = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'Waiting three' },
      f.anson(),
      t.key,
    );
    expect(failed(third)).toBe('invalid_state');
    expect(message(third)).toMatch(/forget one first/i);
    expect(await proposalCount(t)).toBe(2);
    // A person is not held to it, and a decided proposal makes room for another.
    expect(failed(await remember(t, 'By hand'))).toBe('applied');
    applied(await f.exec('proposal.reject', { proposalId: first }, member, t.key));
    expect(
      failed(
        await f.exec('memory.remember', { kind: 'fact', text: 'Waiting three' }, f.anson(), t.key),
      ),
    ).toBe('invalid_state');
    applied(await f.exec('proposal.reject', { proposalId: second }, member, t.key));
    const ok = await f.propose(t, 'memory.remember', { kind: 'fact', text: 'Waiting four' });
    expect((await f.proposal(ok)).status).toBe('pending');
    // Forgetting is not bounded by it.
    await f.propose(t, 'memory.forget', { memoryId: (await entries(t, true))[0]?.id });
  });
});

describe("Anson's reason may quote a note: a Viewer does not read it", () => {
  const note = 'We never deploy on Fridays after 3pm';
  const quoting = `Remembering: ${note}`;

  it('hides it on /events, /activity and /proposals for a Viewer and shows it to a Member', async () => {
    const t = await f.teamBoard();
    const runId = randomUUID();
    const proposalId = await f.propose(
      t,
      'memory.remember',
      { kind: 'working_agreement', text: note },
      { runId, reason: quoting },
    );
    applied(await f.exec('proposal.accept', { proposalId }, member, t.key));
    const id = (await entries(t, true))[0]?.id as string;
    const forgetId = await f.propose(
      t,
      'memory.forget',
      { memoryId: id },
      { runId, reason: `Forgetting: ${note}` },
    );
    applied(await f.exec('proposal.accept', { proposalId: forgetId }, member, t.key));
    // A plain, non-memory proposal of the same run keeps its reason for everyone.
    const item = await f.newItem(t);
    await f.propose(
      t,
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Plain title' } },
      { runId, reason: 'Because the title was vague' },
    );

    const urls = [
      `/api/boards/${t.key}/events?limit=200`,
      `/api/boards/${t.key}/activity?limit=50`,
      `/api/boards/${t.key}/proposals?limit=200`,
    ];
    for (const url of urls) {
      const asViewer = await call(api.app, sessions.viewer, 'GET', url);
      expect([url, asViewer.statusCode]).toEqual([url, 200]);
      expect([url, asViewer.body.includes('never deploy')]).toEqual([url, false]);
      expect(asViewer.body).toContain('Because the title was vague');
      const asMember = await call(api.app, sessions.member, 'GET', url);
      expect([url, asMember.body.includes(note)]).toEqual([url, true]);
      expect(asMember.body).toContain('Because the title was vague');
    }

    // The Viewer's events about memory are there, with no reason.
    const feed = (
      await call(api.app, sessions.viewer, 'GET', `/api/boards/${t.key}/events?limit=200`)
    ).json<{ items: { type: string; entityType: string; reason: string | null }[] }>().items;
    const memoryEvents = feed.filter(
      (e) => e.entityType === 'memory' || e.type.startsWith('proposal.'),
    );
    expect(memoryEvents.map((e) => e.type)).toEqual(
      expect.arrayContaining(['memory.added', 'memory.archived', 'proposal.created']),
    );
    const plain = memoryEvents.filter((e) => e.reason === 'Because the title was vague');
    expect(plain).toHaveLength(1); // the plain item proposal's `proposal.created`
    expect(
      memoryEvents.filter((e) => e.reason !== null && e.reason !== 'Because the title was vague'),
    ).toEqual([]);
    const activity = (
      await call(api.app, sessions.viewer, 'GET', `/api/boards/${t.key}/activity?limit=50`)
    ).json<{ items: { events: { type: string; reason: string | null }[] }[] }>().items;
    const types = activity.flatMap((r) => r.events.map((e) => e.type));
    expect(types).toEqual(expect.arrayContaining(['memory.added', 'memory.archived']));
    // An Owner reads the reason like a Member.
    const asOwner = await call(
      api.app,
      sessions.owner,
      'GET',
      `/api/boards/${t.key}/events?limit=200`,
    );
    expect(asOwner.body).toContain(quoting);
  });
});

describe("Anson's reason on a non-memory change may quote a note (P3-30)", () => {
  // Decision: redact (not accept). A Viewer may not read memory; a reason that quotes a note would
  // be a way round that, so `mapEvent` and `listProposals` leave out a reason that holds a whole
  // note or five words in a row of one (forgotten notes included). A paraphrase is not found.
  const note = 'Stories above eight points always need a split before the sprint starts';

  async function setup(
    mode: 'autopilot' | 'supervised',
  ): Promise<{ t: Board; itemKey: string; itemId: string }> {
    const t = await f.teamBoard(mode);
    expect(failed(await remember(t, note))).toBe('applied');
    const item = await f.newItem(t);
    return { t, itemKey: item.key, itemId: item.itemId };
  }

  it('hides a quoting reason on events, history, activity and proposals from a Viewer, not from a Member', async () => {
    const { t, itemKey, itemId } = await setup('supervised');
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    // A proposal that is accepted (its item.updated event carries the reason) and one that waits.
    const applyingReason = `Splitting because "${note}"`;
    const proposedReason =
      'As agreed: stories above EIGHT points   always need a split, so renaming';
    const plainReason = 'The title was vague';
    const accepted = await f.propose(
      t,
      'item.update',
      { itemId, expectedVersion: 1, changes: { title: 'Split story' } },
      { runId, reason: applyingReason },
    );
    applied(await f.exec('proposal.accept', { proposalId: accepted }, member, t.key));
    const proposalId = await f.propose(
      t,
      'item.update',
      { itemId, expectedVersion: 2, changes: { title: 'Renamed' } },
      { runId, reason: proposedReason },
    );
    expect(proposalId).toBeDefined();
    await f.propose(
      t,
      'item.update',
      { itemId: (await f.newItem(t)).itemId, expectedVersion: 1, changes: { title: 'Plain' } },
      { runId, reason: plainReason },
    );

    const urls = [
      `/api/boards/${t.key}/events?limit=200`,
      `/api/boards/${t.key}/items/${itemKey}/history?limit=50`,
      `/api/boards/${t.key}/activity?limit=50`,
      `/api/boards/${t.key}/proposals?limit=200`,
    ];
    for (const url of urls) {
      const asViewer = await call(api.app, sessions.viewer, 'GET', url);
      expect([url, asViewer.statusCode]).toEqual([url, 200]);
      for (const fragment of ['above eight points', 'ABOVE EIGHT', 'need a split']) {
        expect([
          url,
          fragment,
          asViewer.body.toLowerCase().includes(fragment.toLowerCase()),
        ]).toEqual([url, fragment, false]);
      }
      const asMember = await call(api.app, sessions.member, 'GET', url);
      expect([url, asMember.statusCode]).toEqual([url, 200]);
    }
    // The Member still reads both reasons, and the Viewer a reason that quotes nothing.
    const memberFeed = (
      await call(api.app, sessions.member, 'GET', `/api/boards/${t.key}/events?limit=200`)
    )
      .json<{ items: { reason: string | null }[] }>()
      .items.map((e) => e.reason);
    expect(memberFeed).toEqual(
      expect.arrayContaining([applyingReason, proposedReason, plainReason]),
    );
    const viewerFeed = (
      await call(api.app, sessions.viewer, 'GET', `/api/boards/${t.key}/events?limit=200`)
    )
      .json<{ items: { reason: string | null }[] }>()
      .items.map((e) => e.reason);
    expect(viewerFeed).toContain(plainReason);
    expect(viewerFeed).not.toContain(applyingReason);
    expect(viewerFeed).not.toContain(proposedReason);
  });

  it('keeps hiding it after the note is forgotten, and leaves a different reason alone', async () => {
    const { t, itemId } = await setup('autopilot');
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const reason = `Per our note: ${note}`;
    expect(
      failed(
        await f.exec(
          'item.update',
          { itemId, expectedVersion: 1, changes: { title: 'Quoted' } },
          f.anson(runId, reason),
          t.key,
        ),
      ),
    ).toBe('applied');
    const id = (await entries(t, true))[0]?.id as string;
    applied(await f.exec('memory.forget', { memoryId: id }, member, t.key));
    const asViewer = await call(
      api.app,
      sessions.viewer,
      'GET',
      `/api/boards/${t.key}/events?limit=200`,
    );
    expect(asViewer.body).not.toContain('Per our note');
    expect(asViewer.body).not.toContain('eight points');
  });
});

describe('real text with joiners and direction marks (round 2)', () => {
  const ZWNJ = '\u200C';
  const ZWJ = '\u200D';
  const RLM = '\u200F';

  it('stores Persian, Hebrew, Hindi, a flag and family emoji, and refuses what hides data', async () => {
    const t = await f.teamBoard();
    const good = [
      `من می${ZWNJ}خواهم به خانه بروم`,
      `\u06A9\u06CC\u0627${ZWNJ} \u0622\u067E`, // Urdu, a word-final non-joiner
      `שלום${RLM} hello world`,
      `abc ${RLM} def`,
      `क्${ZWJ}ष टीम`,
      `Final in \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} on 👨‍👩‍👧‍👦 with ❤️`,
    ];
    for (const text of good) {
      const id = memoryId(await remember(t, text, member, 'preference'));
      expect((await entry(id)).text).toBe(text);
    }
    const bad = [
      `Alex ${ZWJ}\uFE0F${ZWJ}${ZWJ}\uFE0F\uFE0F${ZWJ}`,
      '\uFE0F',
      '\u2800',
      '\u3164',
      `hello${ZWJ}`,
      `hello \u{1F3F4}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}`,
      `${'a' + ZWNJ + 'b '}`.repeat(33),
      // Hidden code points that are unassigned, so they carry no name but still render as nothing.
      `Alex prefers mornings${'\u{E0080}'.repeat(400)}`,
      'a\u{E01F0}b',
      'a\u{FFF0}b',
      'a\u2065b',
    ];
    for (const text of bad) {
      expect([text, failed(await remember(t, text))]).toEqual([text, 'validation_failed']);
      const viaAnson = await f.exec('memory.remember', { kind: 'fact', text }, f.anson(), t.key);
      expect([text, failed(viaAnson)]).toEqual([text, 'validation_failed']);
    }
    expect(await activeCount(t)).toBe(good.length);
    expect(await proposalCount(t)).toBe(0);
  });

  it('takes a note of six family emoji, 32 joiners in all, and refuses a 33rd', async () => {
    const t = await f.teamBoard();
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const six = `${family} ${family} ${family} ${family} ${family} ${family} all together`;
    const id = memoryId(await remember(t, six));
    expect((await entry(id)).text).toBe(six);
    const hearts = (n: number): string => `hi ${'\u2764\uFE0F'.repeat(n)}`;
    applied(await remember(t, hearts(32)));
    expect(failed(await remember(t, hearts(33)))).toBe('validation_failed');
    const viaAnson = await f.exec(
      'memory.remember',
      { kind: 'fact', text: hearts(33) },
      f.anson(),
      t.key,
    );
    expect(failed(viaAnson)).toBe('validation_failed');
    expect(await proposalCount(t)).toBe(0);
  });
});

describe('pending proposals are bounded (round 2)', () => {
  it('allows one pending forget per entry and no pending remember of a note already waiting', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Forget candidate'));
    const first = await f.propose(t, 'memory.forget', { memoryId: id });
    const second = await f.exec('memory.forget', { memoryId: id }, f.anson(), t.key);
    expect(failed(second)).toBe('invalid_state');
    expect(message(second)).toMatch(/already waiting/i);
    // A person is not held to it, and a decided proposal makes room for another.
    applied(await f.exec('proposal.reject', { proposalId: first }, member, t.key));
    await f.propose(t, 'memory.forget', { memoryId: id });
    expect(await proposalCount(t)).toBe(2);

    await f.propose(t, 'memory.remember', { kind: 'fact', text: 'Standup at 9:15' });
    for (const text of ['standup at 9:15', ' STANDUP   at 9:15 ']) {
      const dup = await f.exec('memory.remember', { kind: 'preference', text }, f.anson(), t.key);
      expect(failed(dup)).toBe('invalid_state');
      expect(message(dup)).toMatch(/already waiting/i);
    }
    const active = await f.exec(
      'memory.remember',
      { kind: 'fact', text: 'forget candidate' },
      f.anson(),
      t.key,
    );
    expect(failed(active)).toBe('invalid_state');
    expect(await proposalCount(t)).toBe(3);
  });

  it('holds when the calls arrive together', async () => {
    const t = await f.teamBoard();
    const id = memoryId(await remember(t, 'Raced forget'));
    const asAnson = async (name: string, input: unknown) => {
      const runId = randomUUID();
      await ensureRun(db, t.id, runId);
      return f.exec(name, input, f.anson(runId), t.key);
    };
    const forgets = await Promise.all(
      Array.from({ length: 5 }, () => asAnson('memory.forget', { memoryId: id })),
    );
    expect(forgets.map(failed).sort()).toEqual([
      'invalid_state',
      'invalid_state',
      'invalid_state',
      'invalid_state',
      'proposed',
    ]);
    const same = await Promise.all(
      ['Pair note', 'pair  NOTE', 'Pair Note'].map((text) =>
        asAnson('memory.remember', { kind: 'fact', text }),
      ),
    );
    expect(same.map(failed).sort()).toEqual(['invalid_state', 'invalid_state', 'proposed']);

    // The pending cap under a race: 47 notes leave room for three proposals out of eight.
    const u = await f.teamBoard();
    await fill(u, 47);
    const runExec = async (i: number) => {
      const runId = randomUUID();
      await ensureRun(db, u.id, runId);
      return f.exec('memory.remember', { kind: 'fact', text: `Racer ${i}` }, f.anson(runId), u.key);
    };
    const racers = await Promise.all(Array.from({ length: 8 }, (_, i) => runExec(i)));
    expect(racers.filter((r) => failed(r) === 'proposed')).toHaveLength(3);
    expect(racers.filter((r) => failed(r) === 'invalid_state')).toHaveLength(5);
    expect(await proposalCount(u)).toBe(3);
  });
});

describe('other races (round 2)', () => {
  it('lets one of several remembers of the same note through, whatever the case and spacing', async () => {
    const t = await f.teamBoard();
    const variants = [
      'Retro on Fridays',
      'retro  on fridays',
      'RETRO ON FRIDAYS',
      ' Retro on Fridays ',
      'Retro\non Fridays',
      'retro on Fridays',
    ];
    const results = await Promise.all(
      variants.map((text, i) => remember(t, text, i % 2 === 0 ? member : owner)),
    );
    expect(results.filter((r) => failed(r) === 'applied')).toHaveLength(1);
    expect(results.filter((r) => failed(r) === 'invalid_state')).toHaveLength(5);
    expect(await activeCount(t)).toBe(1);
  });

  it('lets one of a remember and an undo restore take the last place at 49', async () => {
    const t = await f.teamBoard();
    const ids = await fill(t, 50);
    applied(await forget(t, ids[0] as string));
    const forgetEvent = Number(
      (await f.events(t.id)).filter((e) => e.type === 'memory.archived').pop()?.id,
    );
    expect(await activeCount(t)).toBe(49);
    const [a, b] = await Promise.all([
      remember(t, 'Takes the last place'),
      f.exec('undo.event', { eventId: forgetEvent }, owner, t.key),
    ]);
    expect([failed(a), failed(b)].sort()).toEqual(
      failed(a) === 'applied' ? ['applied', 'undo_conflict'] : ['applied', 'invalid_state'],
    );
    expect(await activeCount(t)).toBe(50);
  });

  it('accepts a proposal once when two people accept it together', async () => {
    const t = await f.teamBoard();
    const proposalId = await proposeRemember(t, 'Accepted twice');
    const results = await Promise.all([
      f.exec('proposal.accept', { proposalId }, member, t.key),
      f.exec('proposal.accept', { proposalId }, owner, t.key),
      f.exec('proposal.accept', { proposalId }, member, t.key),
    ]);
    expect(results.map(failed).sort()).toEqual(['applied', 'invalid_state', 'invalid_state']);
    expect(await activeCount(t)).toBe(1);
  });

  it('accepts one of two proposals of the same note and leaves the other pending', async () => {
    const t = await f.teamBoard();
    // Anson cannot make the second one any more, so it is stored as an older writer would have.
    const ids: string[] = [];
    for (const kind of ['fact', 'preference']) {
      ids.push(
        await seedProposal(db, {
          boardId: t.id,
          command: 'memory.remember',
          input: { kind, text: 'Same words' },
          actionTypes: ['remember'],
          decidingActionType: 'remember',
          createdAt: new Date(f.clock.now().getTime() + ids.length),
        }),
      );
    }
    const results = await Promise.all(
      ids.map((proposalId, i) =>
        f.exec('proposal.accept', { proposalId }, i === 0 ? member : owner, t.key),
      ),
    );
    expect(results.map(failed).sort()).toEqual(['applied', 'invalid_state']);
    expect(await activeCount(t)).toBe(1);
    const statuses = await Promise.all(ids.map(async (id) => (await f.proposal(id)).status));
    expect(statuses.sort()).toEqual(['accepted', 'pending']);
  });
});

describe('structural backstop for events (round 2)', () => {
  it('throws, as a bug, when a memory event carries free text', async () => {
    const t = await f.teamBoard();
    const leaky = defineCommand({
      name: 'memory.leak',
      input: z.strictObject({}),
      minRole: 'member',
      versionOf: null,
      run: () =>
        Promise.resolve(
          ok({
            value: null,
            events: [
              {
                entityType: 'memory' as const,
                type: 'memory.added',
                undoable: false,
                payload: { after: { text: 'A note with free text in it' } },
              },
            ],
          }),
        ),
    });
    const res = await f.exec('memory.leak', {}, member, t.key, createRegistry([leaky]));
    expect(failed(res)).toBe('internal');
    expect(
      await f.scalar<number>(
        `select count(*)::int as v from events where board_id = $1 and type = 'memory.added'`,
        [t.id],
      ),
    ).toBe(0);
  });
});

describe('the memory route checks the role before the query (round 2)', () => {
  it('answers a Viewer with a bad query 403, and a Member with it 422', async () => {
    const t = await f.teamBoard();
    const url = `/api/boards/${t.key}/memory?limit=5`;
    expect((await call(api.app, sessions.viewer, 'GET', url)).statusCode).toBe(403);
    expect((await call(api.app, sessions.member, 'GET', url)).statusCode).toBe(422);
  });
});
