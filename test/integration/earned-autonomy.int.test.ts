import { randomUUID } from 'node:crypto';
import { assertIdsAndCounts } from '../../src/server/commands/events';
import { poolQueryable } from '../../src/server/commands/context';
import { acceptBatch, rejectBatch } from '../../src/server/commands/proposal-service';
import type { BatchCall } from '../../src/server/commands/proposal-service';
import { insertOpenSuggestion } from '../../src/server/commands/suggestion-store';
import type { CommandResult } from '../../src/server/commands/types';
import { listActivity } from '../../src/server/domain/activity';
import { withTx } from '../../src/server/db/tx';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { call, errorOf, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { DAY_MS, START, addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';
import { ensureRun, seedProposal } from '../support/proposals';

/**
 * Warm-up, earned autonomy and suggestions end to end (P3-19, design 8.5, REQ-DRAFT-07,
 * REQ-AUTO-11): real PostgreSQL, real proposals made by Anson's own calls through the pipeline
 * and decided through the commands. Long histories (49 decisions) are seeded as rows, the last
 * decision is always a real one. The model is never involved.
 */

const U = userIds('1d');
let db: TestDb;
let f: ProposalFixture;
let api: ApiHarness;

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  await addUsers(db, U, 'ea');
  f = createFixture(db, U, 'EA');
  api = makeApi(db);
  await api.app.ready();
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

const member = () => f.user(U.member);
const owner = () => f.user(U.owner);

const must = (res: CommandResult): { value: unknown; eventIds: number[] } => {
  if (!res.ok || res.value.status !== 'applied') {
    throw new Error(`expected applied, got ${res.ok ? res.value.status : res.error.code}`);
  }
  return res.value;
};
const code = (res: CommandResult): string => (res.ok ? 'applied' : res.error.code);

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface LevelRow {
  level: string;
  updated_by: string | null;
}
const level = async (t: Board, actionType: string): Promise<string | undefined> =>
  (
    await f.rows<LevelRow>(
      'select level, updated_by from autonomy_settings where board_id = $1 and action_type = $2',
      [t.id, actionType],
    )
  )[0]?.level;
const warmupFlag = (t: Board): Promise<boolean> =>
  f.scalar<boolean>('select drafting_warmup as v from board_state where board_id = $1', [t.id]);
const openSuggestions = (t: Board, actionType: string): Promise<number> =>
  f.scalar<number>(
    `select count(*)::int as v from autonomy_suggestions
      where board_id = $1 and action_type = $2 and status = 'open'`,
    [t.id, actionType],
  );
const allSuggestions = (t: Board) =>
  f.rows<{
    id: string;
    action_type: string;
    status: string;
    stats: { window: number; approved: number; rate: number };
    decided_by: string | null;
    decided_at: Date | null;
    snooze_until: Date | null;
    created_at: Date;
  }>(
    `select id, action_type, status, stats, decided_by, decided_at, snooze_until, created_at
       from autonomy_suggestions where board_id = $1 order by created_at, id`,
    [t.id],
  );
const levelSetEvents = (t: Board) =>
  f.rows<{
    id: string;
    actor_type: string;
    run_id: string | null;
    reason: string | null;
    trigger_type: string | null;
    approved_by: string | null;
    command_id: string;
    undoable: boolean;
    payload: {
      before: { level: string };
      after: { level: string };
      extra: Record<string, unknown>;
    };
  }>(
    `select id::text as id, actor_type, run_id, reason, trigger_type, approved_by, command_id,
            undoable, payload
       from events where board_id = $1 and type = 'board.autonomyLevelSet' order by id`,
    [t.id],
  );
const audits = (t: Board, action: string) =>
  f.rows<{ details: Record<string, unknown>; actor_id: string | null }>(
    'select details, actor_id from audit_log where board_id = $1 and action = $2 order by occurred_at, id',
    [t.id, action],
  );

/** A pending story draft by Anson (the board is in Autopilot with warm-up on, or Supervised). */
async function draft(
  t: Board,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  return f.propose(t, 'item.create', { type: 'story', title, ...extra });
}
const accept = (id: string, t: Board, options: Record<string, unknown> = {}) =>
  f.exec('proposal.accept', { proposalId: id, ...options }, member(), t.key);
const reject = (id: string, t: Board) =>
  f.exec('proposal.reject', { proposalId: id }, member(), t.key);

/** A pending title change by Anson (action type `edit_text`, asks on a Supervised board). */
async function pendingEdit(
  t: Board,
  changes: Record<string, unknown> = { title: 'Renamed' },
): Promise<string> {
  const item = await f.newItem(t);
  return f.propose(t, 'item.update', { itemId: item.itemId, expectedVersion: 1, changes });
}

/** `accepted` + `rejected` decided proposals of one deciding type, older than any real one, with
 * `created_at` ascending so the order between them is fixed. */
async function seedDecided(
  t: Board,
  decidingActionType: string,
  counts: { accepted?: number; rejected?: number; superseded?: number; expired?: number },
  options: { newer?: boolean } = {},
): Promise<void> {
  const base = START.getTime() + (options.newer === true ? -DAY_MS : -400 * DAY_MS);
  let n = 0;
  const statuses = [
    ...Array<'accepted'>(counts.accepted ?? 0).fill('accepted'),
    ...Array<'rejected'>(counts.rejected ?? 0).fill('rejected'),
    ...Array<'superseded'>(counts.superseded ?? 0).fill('superseded'),
    ...Array<'expired'>(counts.expired ?? 0).fill('expired'),
  ];
  for (const status of statuses) {
    n += 1;
    await seedProposal(db, {
      boardId: t.id,
      command: 'item.update',
      input: { itemId: randomUUID(), expectedVersion: 1, changes: { title: `seed ${n}` } },
      actionTypes: [decidingActionType],
      decidingActionType,
      status,
      createdAt: new Date(base + n * 60_000),
    });
  }
}

/** A board where `edit_text` has `n` decided proposals already (seeded), all accepted unless
 * `rejected` says otherwise. */
async function boardWithHistory(
  accepted: number,
  rejected = 0,
  mode: 'supervised' | 'autopilot' = 'supervised',
): Promise<Board> {
  const t = await f.teamBoard(mode);
  await seedDecided(t, 'edit_text', { accepted, rejected });
  return t;
}

const decide = (t: Board, suggestionId: string, accept: boolean, who = owner()) =>
  f.exec('suggestion.decide', { suggestionId, accept }, who, t.key);

// ---------------------------------------------------------------------------------------------
// Warm-up
// ---------------------------------------------------------------------------------------------

describe('warm-up clears after 20 accepted story drafts with a median edit ratio of 0.15 or less', () => {
  it('stays on for 19 clean drafts, clears with the 20th, and announces it in "What Anson did"', async () => {
    const t = await f.teamBoard('autopilot');
    expect(await warmupFlag(t)).toBe(true);
    expect(await level(t, 'draft_story')).toBe('ask');

    let last = '';
    for (let i = 1; i <= 20; i += 1) {
      last = await draft(t, `Story number ${i}`);
      must(await accept(last, t));
      if (i < 20) {
        expect(await warmupFlag(t)).toBe(true);
        expect(await level(t, 'draft_story')).toBe('ask');
      }
    }
    // The 20th accept ended it.
    expect(await warmupFlag(t)).toBe(false);
    expect(await level(t, 'draft_story')).toBe('auto');
    const row = await f.rows<{ updated_by: string | null }>(
      "select updated_by from autonomy_settings where board_id = $1 and action_type = 'draft_story'",
      [t.id],
    );
    // A rule moved it, not a person; the board is not "custom" (the preset says the same).
    expect(row[0]?.updated_by).toBeNull();
    expect(
      await f.scalar<boolean>('select autonomy_custom as v from boards where id = $1', [t.id]),
    ).toBe(false);

    // One announcement, written by Anson in the run of the draft that completed it.
    const set = await levelSetEvents(t);
    expect(set).toHaveLength(1);
    const [event] = set;
    const accepted = await f.proposal(last);
    expect(event).toMatchObject({
      actor_type: 'anson',
      run_id: accepted.run_id,
      trigger_type: 'request',
      approved_by: null,
      undoable: false,
      payload: {
        before: { level: 'ask' },
        after: { level: 'auto' },
        extra: {
          actionType: 'draft_story',
          viaWarmup: true,
          warmupEnded: true,
          levelChanged: true,
          draftsCounted: 20,
        },
      },
    });
    expect(event?.reason).toBe(
      'Drafting warm-up is over: Anson now drafts stories without asking first.',
    );
    // No free text anywhere in the payload (ids, enums, counts).
    expect(() => assertIdsAndCounts(event?.payload)).not.toThrow();
    // Same transaction as the accept: it shares the accept's command id and follows its events.
    const accepted20 = (await f.events(t.id)).filter((e) => e.command_id === event?.command_id);
    expect(accepted20.map((e) => e.type)).toEqual([
      'proposal.accepted',
      'item.created',
      'board.autonomyLevelSet',
    ]);

    // "What Anson did" shows it inside that run.
    const feed = await listActivity(
      poolQueryable(db.app),
      { id: t.id, role: 'owner' },
      { limit: 50 },
    );
    const run = feed.items.find((r) => r.runId === accepted.run_id);
    expect(run?.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['board.autonomyLevelSet', 'item.created']),
    );
    const entry = run?.events.find((e) => e.type === 'board.autonomyLevelSet');
    expect(entry?.reason).toContain('warm-up is over');

    // Anson now drafts without asking.
    const direct = await f.exec(
      'item.create',
      { type: 'story', title: 'No ask needed' },
      f.anson(),
      t.key,
    );
    expect(direct.ok && direct.value.status).toBe('applied');
  });

  it('is idempotent: it never fires twice, and a later explicit change of the cell stands', async () => {
    const t = await f.teamBoard('autopilot');
    // All 21 are asked for while warm-up runs; the 20th accepted one ends it.
    const pending: string[] = [];
    for (let i = 1; i <= 21; i += 1) pending.push(await draft(t, `Idem ${i}`));
    for (const id of pending) must(await accept(id, t));
    expect(await warmupFlag(t)).toBe(false);
    expect(
      (await levelSetEvents(t)).filter((e) => e.payload.extra.viaWarmup === true),
    ).toHaveLength(1);
    // An Owner turns drafting back to ask; further accepted drafts leave it alone.
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'draft_story', level: 'ask' },
        owner(),
        t.key,
      ),
    );
    for (let i = 1; i <= 21; i += 1) must(await accept(await draft(t, `After ${i}`), t));
    expect(await level(t, 'draft_story')).toBe('ask');
    expect(
      (await levelSetEvents(t)).filter((e) => e.payload.extra.viaWarmup === true),
    ).toHaveLength(1);
  });

  it('waits while the median is above 0.15 and clears on the accept that brings it down', async () => {
    const t = await f.teamBoard('autopilot');
    // Ten heavily edited drafts, then clean ones. The latest 20 have a median of 0.15 or less once
    // 11 of them are clean (the 10th and 11th values of the 20 are then both 0).
    for (let i = 1; i <= 10; i += 1) {
      must(
        await accept(await draft(t, `Original wording ${i}`), t, {
          edits: { title: `Completely different words ${i}` },
        }),
      );
    }
    for (let i = 1; i <= 10; i += 1) must(await accept(await draft(t, `Clean ${i}`), t));
    // 20 accepted: 10 heavy (ratio about 0.7) and 10 clean: the median is above 0.15.
    expect(await warmupFlag(t)).toBe(true);
    must(await accept(await draft(t, 'Clean 11'), t));
    // The latest 20 are now 9 heavy and 11 clean: median 0.
    expect(await warmupFlag(t)).toBe(false);
    expect(await level(t, 'draft_story')).toBe('auto');
  });

  it('clears at a median of exactly 0.15 and not at 0.2', async () => {
    // Title of 18 characters plus the two separators is 20 code points: 3 changed is 0.15 and 4
    // changed is 0.2.
    const exact = await f.teamBoard('autopilot');
    const above = await f.teamBoard('autopilot');
    for (let i = 1; i <= 20; i += 1) {
      const title = `abcdefghijklmnopq${String.fromCharCode(96 + i)}`;
      must(
        await accept(await draft(exact, title), exact, {
          edits: { title: `XYZ${title.slice(3)}` },
        }),
      );
      must(
        await accept(await draft(above, title), above, {
          edits: { title: `WXYZ${title.slice(4)}` },
        }),
      );
    }
    expect(await warmupFlag(exact)).toBe(false);
    expect(await warmupFlag(above)).toBe(true);
    expect(await level(above, 'draft_story')).toBe('ask');
  });

  it('counts edits of the description and the criteria, not only the title', async () => {
    const t = await f.teamBoard('autopilot');
    for (let i = 1; i <= 20; i += 1) {
      const id = await draft(t, 'T', { description: 'x'.repeat(10), criteria: [{ text: 'c' }] });
      // Description replaced completely: 10 of about 15 code points.
      must(await accept(id, t, { edits: { description: 'y'.repeat(10) } }));
    }
    expect(await warmupFlag(t)).toBe(true);
  });

  it('ends with the same accept when a batch accepts the drafts, in the run of the 20th', async () => {
    const t = await f.teamBoard('autopilot');
    const ids: string[] = [];
    for (let i = 1; i <= 20; i += 1) ids.push(await draft(t, `Batch ${i}`));
    const call: BatchCall = {
      pool: db.app,
      clock: f.clock,
      requestId: 'req-batch',
      boardKey: t.key,
      userId: U.member,
      instanceRole: 'user',
    };
    const done = await acceptBatch(call, ids);
    expect(done.ok && done.value.map((r) => r.status)).toEqual(Array(20).fill('accepted'));
    expect(await warmupFlag(t)).toBe(false);
    const set = (await levelSetEvents(t)).filter((e) => e.payload.extra.viaWarmup === true);
    expect(set).toHaveLength(1);
    const lastProposal = await f.rows<{ id: string }>(
      'select id from proposals where board_id = $1 order by created_at desc limit 1',
      [t.id],
    );
    expect(set[0]?.run_id).toBe((await f.proposal(lastProposal[0]?.id ?? '')).run_id);
  });

  it('ignores task creates and accepts of other commands', async () => {
    const t = await f.teamBoard('supervised'); // creates of a task ask in Supervised
    for (let i = 1; i <= 21; i += 1) {
      const id = await f.propose(t, 'item.create', { type: 'task', title: `Task ${i}` });
      must(await accept(id, t));
    }
    expect(await warmupFlag(t)).toBe(true);
    expect(await levelSetEvents(t)).toHaveLength(0);
  });

  it('counts only story drafts: accepted task creates do not bring the 20th forward', async () => {
    const t = await f.teamBoard('autopilot');
    // Tasks ask when an Owner says so; ten of them are accepted before any story.
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'create_task', level: 'ask' },
        owner(),
        t.key,
      ),
    );
    for (let i = 1; i <= 10; i += 1) {
      const id = await f.propose(t, 'item.create', { type: 'task', title: `Task ${i}` });
      expect((await f.proposal(id)).action_types).toEqual(['create_task']);
      must(await accept(id, t));
    }
    // 19 stories: with the tasks that would be 29 accepted creates, but warm-up is still on.
    for (let i = 1; i <= 19; i += 1) {
      must(await accept(await draft(t, `Counted story ${i}`), t));
      expect(await warmupFlag(t)).toBe(true);
    }
    must(await accept(await draft(t, 'Counted story 20'), t));
    expect(await warmupFlag(t)).toBe(false);
  });

  it('on a Supervised board ends the flag but leaves the ask level, and says so', async () => {
    const t = await f.teamBoard('supervised');
    for (let i = 1; i <= 20; i += 1) must(await accept(await draft(t, `Sup ${i}`), t));
    expect(await warmupFlag(t)).toBe(false);
    expect(await level(t, 'draft_story')).toBe('ask');
    const [event] = await levelSetEvents(t);
    expect(event?.payload).toMatchObject({
      before: { level: 'ask' },
      after: { level: 'ask' },
      extra: { viaWarmup: true, levelChanged: false },
    });
    expect(event?.reason).toBe('Drafting warm-up is over.');
    // Switching to Autopilot now gives the warmed-up preset: draft_story is auto.
    must(await f.exec('autonomy.setMode', { mode: 'autopilot' }, owner(), t.key));
    expect(await level(t, 'draft_story')).toBe('auto');
  });

  it.each(['never', 'ask'] as const)(
    'never overrides a cell an Owner set (%s): it only clears the flag',
    async (setTo) => {
      const t = await f.teamBoard('autopilot');
      // A cell a person set while the flag is still on (cannot happen through the commands, which
      // end warm-up when they set it; written directly to prove the second guard).
      await db.owner.query(
        "update autonomy_settings set level = $3, updated_by = $2 where board_id = $1 and action_type = 'draft_story'",
        [t.id, U.owner, setTo],
      );
      for (let i = 1; i <= 20; i += 1) {
        await seedProposal(db, {
          boardId: t.id,
          command: 'item.create',
          input: { type: 'story', title: `Seeded ${i}` },
          actionTypes: ['draft_story'],
          decidingActionType: 'draft_story',
          status: 'accepted',
          createdAt: new Date(START.getTime() - (30 - i) * 60_000),
        });
      }
      await db.owner.query(
        "update proposals set final_input = input where board_id = $1 and status = 'accepted'",
        [t.id],
      );
      // A real accept needs a pending draft, which `never` forbids Anson to make: seed one.
      const id = await seedProposal(db, {
        boardId: t.id,
        command: 'item.create',
        input: { type: 'story', title: 'Last one' },
        actionTypes: ['draft_story'],
        decidingActionType: 'draft_story',
        createdAt: new Date(START.getTime() - 1000),
      });
      must(await accept(id, t));
      expect(await warmupFlag(t)).toBe(false);
      expect(await level(t, 'draft_story')).toBe(setTo);
      const [event] = await levelSetEvents(t);
      expect(event?.payload.extra).toMatchObject({ viaWarmup: true, levelChanged: false });
      // An `ask` a person wrote stays `ask`, and is not rewritten by the rule.
      expect(
        await f.scalar<string>(
          "select updated_by::text as v from autonomy_settings where board_id = $1 and action_type = 'draft_story'",
          [t.id],
        ),
      ).toBe(U.owner);
    },
  );
});

describe('an explicit Owner set clears warm-up and stays distinguishable from the automatic end', () => {
  it('clears the flag, writes warmupEnded without viaWarmup, and the drafts then change nothing', async () => {
    const t = await f.teamBoard('autopilot');
    expect(await warmupFlag(t)).toBe(true);
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'draft_story', level: 'auto' },
        owner(),
        t.key,
      ),
    );
    expect(await warmupFlag(t)).toBe(false);
    const [explicit] = await levelSetEvents(t);
    expect(explicit).toMatchObject({
      actor_type: 'user',
      payload: {
        after: { level: 'auto' },
        extra: { actionType: 'draft_story', warmupEnded: true },
      },
    });
    expect(explicit?.payload.extra.viaWarmup).toBeUndefined();

    // Accepted drafts afterwards do not announce anything (warm-up is not running).
    for (let i = 1; i <= 20; i += 1) {
      await db.owner.query(
        "update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'draft_story'",
        [t.id],
      );
      must(await accept(await draft(t, `Post ${i}`), t));
    }
    expect(
      (await levelSetEvents(t)).filter((e) => e.payload.extra.viaWarmup === true),
    ).toHaveLength(0);
  });

  it('is what an explicit set to ask or never does too', async () => {
    for (const value of ['ask', 'never'] as const) {
      const t = await f.teamBoard('autopilot');
      must(
        await f.exec(
          'autonomy.setLevel',
          { actionType: 'draft_story', level: value },
          owner(),
          t.key,
        ),
      );
      expect(await warmupFlag(t)).toBe(false);
      expect(await level(t, 'draft_story')).toBe(value);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Earned autonomy: when a suggestion is made
// ---------------------------------------------------------------------------------------------

describe('a suggestion is created at 50 decisions with an approval rate of 95 percent or more', () => {
  it('not at 49 decisions, yes at 50, and only one while it stays open', async () => {
    const t = await boardWithHistory(48);
    must(await accept(await pendingEdit(t), t)); // the 49th
    expect(await allSuggestions(t)).toHaveLength(0);
    must(await accept(await pendingEdit(t), t)); // the 50th
    const rows = await allSuggestions(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action_type: 'edit_text',
      status: 'open',
      stats: { window: 50, approved: 50, rate: 1 },
      decided_by: null,
      decided_at: null,
      snooze_until: null,
    });
    expect(rows[0]?.created_at.toISOString()).toBe(f.clock.now().toISOString());
    // The 51st decision finds one open: still one.
    must(await accept(await pendingEdit(t), t));
    expect(await allSuggestions(t)).toHaveLength(1);
    // The suggestion is for the Owners; it adds no event and no audit row of its own.
    expect(await audits(t, 'suggestion.decided')).toHaveLength(0);
  });

  it('takes 48 of 50 (96 percent) and refuses 47 of 50 (94 percent)', async () => {
    const yes = await boardWithHistory(47, 2);
    must(await accept(await pendingEdit(yes), yes)); // 48 accepted of 50
    expect(await allSuggestions(yes)).toHaveLength(1);
    expect((await allSuggestions(yes))[0]?.stats).toEqual({ window: 50, approved: 48, rate: 0.96 });

    const no = await boardWithHistory(46, 3);
    must(await accept(await pendingEdit(no), no)); // 47 of 50
    expect(await allSuggestions(no)).toHaveLength(0);
  });

  it('counts only the latest 50: an old run of rejections has left the window', async () => {
    // 20 old rejections, then 49 accepted; with the real accept the latest 50 are all accepted.
    const t = await f.teamBoard('supervised');
    await seedDecided(t, 'edit_text', { rejected: 20 });
    await seedDecided(t, 'edit_text', { accepted: 49 }, { newer: true });
    must(await accept(await pendingEdit(t), t));
    expect((await allSuggestions(t))[0]?.stats).toEqual({ window: 50, approved: 50, rate: 1 });
  });

  it('counts a rejection as not approved, and the rejection itself can complete the record', async () => {
    const t = await boardWithHistory(49);
    must(await reject(await pendingEdit(t), t)); // 49 accepted + this rejection = 98 percent
    expect((await allSuggestions(t))[0]?.stats).toEqual({ window: 50, approved: 49, rate: 0.98 });

    const low = await boardWithHistory(47);
    must(await reject(await pendingEdit(low), low)); // 47 of 48: not 50 yet
    expect(await allSuggestions(low)).toHaveLength(0);
    must(await reject(await pendingEdit(low), low)); // 47 of 49
    must(await reject(await pendingEdit(low), low)); // 47 of 50: 94 percent
    expect(await allSuggestions(low)).toHaveLength(0);
  });

  it('counts a partial accept and an accept after edits as approved', async () => {
    const t = await boardWithHistory(48, 0);
    const item1 = await f.newItem(t);
    const item2 = await f.newItem(t);
    const partial = await f.propose(t, 'item.update', {
      itemId: item1.itemId,
      expectedVersion: 1,
      changes: { title: 'Both', priority: 'high' },
    });
    const edited = await f.propose(t, 'item.update', {
      itemId: item2.itemId,
      expectedVersion: 1,
      changes: { title: 'Before edit' },
    });
    must(await accept(partial, t, { fields: ['priority'] }));
    expect(await allSuggestions(t)).toHaveLength(0); // 49 decided
    must(await accept(edited, t, { edits: { title: 'After edit' } }));
    expect((await allSuggestions(t))[0]?.stats).toEqual({ window: 50, approved: 50, rate: 1 });
    expect((await f.proposal(partial)).status).toBe('accepted');
    expect((await f.proposal(edited)).decision).toMatchObject({ edits: { title: 'After edit' } });
  });

  it('ignores superseded and expired proposals: they neither count nor fill the window', async () => {
    const t = await f.teamBoard('supervised');
    await seedDecided(t, 'edit_text', { accepted: 48 });
    // Newer than the accepted ones, and plenty of them.
    await seedDecided(t, 'edit_text', { superseded: 12, expired: 12 }, { newer: true });
    must(await accept(await pendingEdit(t), t)); // 49 decided, not 50
    expect(await allSuggestions(t)).toHaveLength(0);
    must(await accept(await pendingEdit(t), t)); // 50
    expect((await allSuggestions(t))[0]?.stats).toEqual({ window: 50, approved: 50, rate: 1 });
  });

  it('is not triggered by expiry or supersede', async () => {
    const t = await boardWithHistory(49);
    const item = await f.newItem(t);
    const first = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'One' },
    });
    // A newer proposal for the same field supersedes the first.
    await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'Two' },
    });
    expect((await f.proposal(first)).status).toBe('superseded');
    expect(await allSuggestions(t)).toHaveLength(0);
    // And expiring the pending one (15 days later, the system job) changes no rate either.
    f.clock.advance(15 * DAY_MS);
    const pending = await f.rows<{ id: string }>(
      "select id from proposals where board_id = $1 and status = 'pending'",
      [t.id],
    );
    for (const row of pending) {
      must(
        await f.exec(
          'proposal.expire',
          { proposalId: row.id },
          { type: 'system', job: 'housekeeping' },
          t.key,
        ),
      );
    }
    expect(await allSuggestions(t)).toHaveLength(0);
  });

  it('runs on the paths of a batch accept and a batch reject', async () => {
    const accepted = await boardWithHistory(48);
    const ids = [await pendingEdit(accepted), await pendingEdit(accepted)];
    const call = (t: Board): BatchCall => ({
      pool: db.app,
      clock: f.clock,
      requestId: 'req-batch',
      boardKey: t.key,
      userId: U.member,
      instanceRole: 'user',
    });
    const done = await acceptBatch(call(accepted), ids);
    expect(done.ok && done.value.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    expect(await allSuggestions(accepted)).toHaveLength(1);

    const rejected = await boardWithHistory(49);
    const more = [await pendingEdit(rejected), await pendingEdit(rejected)];
    const gone = await rejectBatch(call(rejected), more, 'not needed');
    expect(gone.ok && gone.value.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    // 49 accepted + 1 rejection = 98 percent at the 50th; the 51st (also rejected) is 96 percent
    // over the latest 50 and finds the suggestion already open.
    expect(await allSuggestions(rejected)).toHaveLength(1);
  });

  it('counts a warm-up ask to draft_story and the suggestion, once accepted, ends warm-up', async () => {
    const t = await f.teamBoard('autopilot');
    await seedDecided(t, 'draft_story', { accepted: 49 });
    const id = await draft(t, 'The 50th draft');
    expect((await f.proposal(id)).deciding_action_type).toBe('draft_story');
    must(await accept(id, t));
    const [suggestion] = await allSuggestions(t);
    expect(suggestion).toMatchObject({ action_type: 'draft_story', status: 'open' });
    // Warm-up is still on (the seeded drafts have no final text to measure) ...
    expect(await warmupFlag(t)).toBe(true);
    // ... and accepting the suggestion is an explicit set of the cell: it ends it.
    const done = must(await decide(t, suggestion?.id ?? '', true));
    expect(done.value).toMatchObject({
      status: 'accepted',
      actionType: 'draft_story',
      levelChanged: true,
    });
    expect(await warmupFlag(t)).toBe(false);
    expect(await level(t, 'draft_story')).toBe('auto');
    const events = await levelSetEvents(t);
    expect(events.at(-1)?.payload.extra).toMatchObject({
      warmupEnded: true,
      viaSuggestionId: suggestion?.id,
    });
    expect(events.at(-1)?.payload.extra.viaWarmup).toBeUndefined();
  });
});

describe('no suggestion is made when', () => {
  it('one is already open (the unique index; a 23505 is "already open")', async () => {
    const t = await boardWithHistory(49);
    await db.owner.query(
      `insert into autonomy_suggestions (board_id, action_type, to_level, stats)
       values ($1, 'edit_text', 'auto', '{"window":50,"approved":50,"rate":1}'::jsonb)`,
      [t.id],
    );
    must(await accept(await pendingEdit(t), t));
    expect(await openSuggestions(t, 'edit_text')).toBe(1);
    expect(await allSuggestions(t)).toHaveLength(1);
  });

  it('turns a conflict on the open-suggestion index into "already open" without breaking the transaction', async () => {
    const t = await f.teamBoard('supervised');
    const stats = { window: 50, approved: 50, rate: 1 };
    const out = await withTx(db.app, async (tx) => {
      const first = await insertOpenSuggestion(tx, t.id, 'edit_text', stats, f.clock.now());
      const second = await insertOpenSuggestion(tx, t.id, 'edit_text', stats, f.clock.now());
      const other = await insertOpenSuggestion(tx, t.id, 'comment', stats, f.clock.now());
      // The transaction still works after the conflict (the savepoint was rolled back).
      const count = await tx.query<{ n: number }>(
        'select count(*)::int as n from autonomy_suggestions where board_id = $1',
        [t.id],
      );
      return ok({ first, second, other, rows: count[0]?.n });
    });
    expect(out.ok && out.value.first).toEqual(expect.any(String));
    expect(out.ok && out.value.second).toBeNull();
    expect(out.ok && out.value.other).toEqual(expect.any(String));
    expect(out.ok && out.value.rows).toBe(2);
    expect(await openSuggestions(t, 'edit_text')).toBe(1);
  });

  it('a dismissal is still snoozed', async () => {
    const t = await boardWithHistory(49);
    await db.owner.query(
      `insert into autonomy_suggestions (board_id, action_type, to_level, stats, status, decided_at,
         snooze_until)
       values ($1, 'edit_text', 'auto', '{"window":50,"approved":50,"rate":1}'::jsonb, 'dismissed',
         $2, $3)`,
      [
        t.id,
        new Date(f.clock.now().getTime() - DAY_MS),
        new Date(f.clock.now().getTime() + DAY_MS),
      ],
    );
    must(await accept(await pendingEdit(t), t));
    expect(await openSuggestions(t, 'edit_text')).toBe(0);
  });

  it('the level is already auto', async () => {
    const t = await boardWithHistory(49);
    // Asked for while the level was ask; an Owner has made it auto since.
    const id = await pendingEdit(t);
    await db.owner.query(
      "update autonomy_settings set level = 'auto' where board_id = $1 and action_type = 'edit_text'",
      [t.id],
    );
    must(await accept(id, t));
    expect(await allSuggestions(t)).toHaveLength(0);
  });

  it('the level is never (the Owner said no)', async () => {
    const t = await boardWithHistory(49);
    // Asked for first (a blocked type cannot propose); the Owner blocks it before it is decided.
    const id = await pendingEdit(t);
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'edit_text', level: 'never' },
        owner(),
        t.key,
      ),
    );
    must(await accept(id, t));
    expect(await allSuggestions(t)).toHaveLength(0);
  });

  it('the action type can never be auto (remember)', async () => {
    const t = await f.teamBoard('supervised');
    await seedDecided(t, 'remember', { accepted: 49 });
    const id = await f.propose(t, 'memory.remember', {
      kind: 'fact',
      text: 'We deploy on Fridays',
    });
    expect((await f.proposal(id)).deciding_action_type).toBe('remember');
    must(await accept(id, t));
    expect(await allSuggestions(t)).toHaveLength(0);
    expect(await level(t, 'remember')).toBe('ask');
  });

  it('there are fewer than 50 decisions even with a perfect record', async () => {
    const t = await boardWithHistory(40);
    for (let i = 0; i < 3; i += 1) must(await accept(await pendingEdit(t), t));
    expect(await allSuggestions(t)).toHaveLength(0);
  });

  it('the record is of another action type or another board', async () => {
    const t = await boardWithHistory(49);
    const other = await boardWithHistory(49);
    // A perfect record of `edit_text` on another board does not count here, and a decision of
    // another type here does not complete the record of `edit_text`.
    must(await accept(await f.propose(t, 'item.create', { type: 'task', title: 'A task' }), t));
    expect(await allSuggestions(t)).toHaveLength(0);
    expect(await allSuggestions(other)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// suggestion.decide
// ---------------------------------------------------------------------------------------------

/** A board with one open `edit_text` suggestion, made by the real flow. */
async function boardWithSuggestion(): Promise<{ t: Board; suggestionId: string }> {
  const t = await boardWithHistory(49);
  must(await accept(await pendingEdit(t), t));
  const [row] = await allSuggestions(t);
  if (row === undefined) throw new Error('no suggestion made');
  return { t, suggestionId: row.id };
}

describe('an Owner who sets the cell by hand settles the open suggestion', () => {
  it('accepts it when the cell becomes auto, and it cannot be decided again', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    f.clock.advance(1000);
    must(
      await f.exec('autonomy.setLevel', { actionType: 'edit_text', level: 'auto' }, owner(), t.key),
    );
    const [row] = await allSuggestions(t);
    expect(row).toMatchObject({ status: 'accepted', decided_by: U.owner, snooze_until: null });
    expect(row?.decided_at?.toISOString()).toBe(f.clock.now().toISOString());
    expect(code(await decide(t, suggestionId, true))).toBe('invalid_state');
    expect(code(await decide(t, suggestionId, false))).toBe('invalid_state');
    expect(await openSuggestions(t, 'edit_text')).toBe(0);
  });

  it('dismisses it with the 30-day snooze when the cell becomes never', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'edit_text', level: 'never' },
        owner(),
        t.key,
      ),
    );
    const [row] = await allSuggestions(t);
    expect(row).toMatchObject({ id: suggestionId, status: 'dismissed', decided_by: U.owner });
    expect(row?.snooze_until?.toISOString()).toBe(
      new Date(f.clock.now().getTime() + 30 * DAY_MS).toISOString(),
    );
    expect(code(await decide(t, suggestionId, true))).toBe('invalid_state');
    expect(await level(t, 'edit_text')).toBe('never');
  });

  it('leaves the suggestions of other types and other boards open, and an unchanged cell alone', async () => {
    const one = await boardWithSuggestion();
    const two = await boardWithSuggestion();
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'comment', level: 'never' },
        owner(),
        one.t.key,
      ),
    );
    // The same level it has now: nothing changes, so nothing is settled.
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'edit_text', level: 'ask' },
        owner(),
        one.t.key,
      ),
    );
    must(
      await f.exec(
        'autonomy.setLevel',
        { actionType: 'edit_text', level: 'never' },
        owner(),
        two.t.key,
      ),
    );
    expect((await allSuggestions(one.t))[0]?.status).toBe('open');
    expect((await allSuggestions(two.t))[0]?.status).toBe('dismissed');
  });

  it('does not disturb accepting the suggestion itself', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    must(await decide(t, suggestionId, true));
    expect((await allSuggestions(t))[0]?.status).toBe('accepted');
    expect(await audits(t, 'suggestion.decided')).toHaveLength(1);
  });
});

describe('suggestion.decide', () => {
  it('accepting sets the level to auto through autonomy.setLevel and marks the suggestion accepted', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    expect(await level(t, 'edit_text')).toBe('ask');
    f.clock.advance(60_000);
    const done = must(await decide(t, suggestionId, true));
    expect(done.value).toEqual({
      suggestionId,
      actionType: 'edit_text',
      status: 'accepted',
      levelChanged: true,
      snoozeUntil: null,
    });
    expect(await level(t, 'edit_text')).toBe('auto');
    const [row] = await allSuggestions(t);
    expect(row).toMatchObject({ status: 'accepted', decided_by: U.owner, snooze_until: null });
    expect(row?.decided_at?.toISOString()).toBe(f.clock.now().toISOString());

    const set = (await levelSetEvents(t)).at(-1);
    expect(set).toMatchObject({
      actor_type: 'user',
      payload: {
        before: { level: 'ask' },
        after: { level: 'auto' },
        extra: { actionType: 'edit_text', viaSuggestionId: suggestionId, warmupEnded: false },
      },
    });
    expect(await audits(t, 'suggestion.decided')).toEqual([
      { details: { boardId: t.id, suggestionId, accepted: true }, actor_id: U.owner },
    ]);
    expect((await audits(t, 'autonomy.level_set')).at(-1)?.details).toMatchObject({
      actionType: 'edit_text',
      from: 'ask',
      to: 'auto',
      viaSuggestionId: suggestionId,
    });
    // Anson now applies an edit without asking.
    const item = await f.newItem(t);
    const direct = await f.exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Applied at once' } },
      f.anson(),
      t.key,
    );
    expect(direct.ok && direct.value.status).toBe('applied');
  });

  it('accepting a suggestion whose cell is auto already records no level event, but still decides it', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    await db.owner.query(
      "update autonomy_settings set level = 'auto' where board_id = $1 and action_type = 'edit_text'",
      [t.id],
    );
    const eventsBefore = (await f.events(t.id)).length;
    const levelAuditsBefore = (await audits(t, 'autonomy.level_set')).length;
    const done = must(await decide(t, suggestionId, true));
    expect(done.value).toMatchObject({ status: 'accepted', levelChanged: false });
    expect(done.eventIds).toEqual([]);
    expect((await f.events(t.id)).length).toBe(eventsBefore);
    expect((await audits(t, 'autonomy.level_set')).length).toBe(levelAuditsBefore);
    expect((await allSuggestions(t))[0]?.status).toBe('accepted');
    expect(await audits(t, 'suggestion.decided')).toHaveLength(1);
  });

  it('dismissing sets dismissed and snooze_until now + 30 days on that row, and changes no level', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    const at = f.clock.now();
    const done = must(await decide(t, suggestionId, false));
    const until = new Date(at.getTime() + 30 * DAY_MS);
    expect(done.value).toMatchObject({
      status: 'dismissed',
      levelChanged: false,
      snoozeUntil: until.toISOString(),
    });
    const [row] = await allSuggestions(t);
    expect(row).toMatchObject({ status: 'dismissed', decided_by: U.owner });
    expect(row?.snooze_until?.toISOString()).toBe(until.toISOString());
    expect(row?.decided_at?.toISOString()).toBe(at.toISOString());
    expect(await level(t, 'edit_text')).toBe('ask');
    expect(await audits(t, 'suggestion.decided')).toEqual([
      { details: { boardId: t.id, suggestionId, accepted: false }, actor_id: U.owner },
    ]);
  });

  it('a dismissed suggestion snoozes for 30 days, then a new one can be made', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    // Three more decisions waiting, made now.
    const waiting = [await pendingEdit(t), await pendingEdit(t), await pendingEdit(t)];
    const dismissedAt = f.clock.now();
    must(await decide(t, suggestionId, false));
    // Inside the snooze (29 days, and one millisecond before the end): nothing new.
    f.clock.advance(29 * DAY_MS);
    must(await accept(waiting[0] as string, t));
    f.clock.set(new Date(dismissedAt.getTime() + 30 * DAY_MS - 1));
    must(await accept(waiting[1] as string, t));
    expect(await openSuggestions(t, 'edit_text')).toBe(0);
    expect(await allSuggestions(t)).toHaveLength(1);
    // When the snooze has passed (its end is not inside it): one new open suggestion.
    f.clock.set(new Date(dismissedAt.getTime() + 30 * DAY_MS));
    must(await accept(waiting[2] as string, t));
    const rows = await allSuggestions(t);
    expect(rows.map((r) => r.status)).toEqual(['dismissed', 'open']);
    expect(await openSuggestions(t, 'edit_text')).toBe(1);
  });

  it('decides a suggestion once: a second decision, in either direction, is invalid_state and changes nothing', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    must(await decide(t, suggestionId, false));
    const before = await allSuggestions(t);
    expect(code(await decide(t, suggestionId, true))).toBe('invalid_state');
    expect(code(await decide(t, suggestionId, false))).toBe('invalid_state');
    expect(await allSuggestions(t)).toEqual(before);
    expect(await level(t, 'edit_text')).toBe('ask');
    expect(await audits(t, 'suggestion.decided')).toHaveLength(1);

    const second = await boardWithSuggestion();
    must(await decide(second.t, second.suggestionId, true));
    expect(code(await decide(second.t, second.suggestionId, false))).toBe('invalid_state');
    expect((await allSuggestions(second.t))[0]?.status).toBe('accepted');
  });

  it('decides a suggestion once under concurrency (two at once, accept against accept and accept against dismiss)', async () => {
    for (const [a, b] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      const { t, suggestionId } = await boardWithSuggestion();
      const results = await Promise.all([
        decide(t, suggestionId, a),
        decide(t, suggestionId, b, f.user(U.admin, 'admin')),
      ]);
      expect(results.map(code).sort()).toEqual(['applied', 'invalid_state']);
      const [row] = await allSuggestions(t);
      const winner = code(results[0]) === 'applied' ? a : b;
      expect(row?.status).toBe(winner ? 'accepted' : 'dismissed');
      expect(await audits(t, 'suggestion.decided')).toHaveLength(1);
      expect(await level(t, 'edit_text')).toBe(winner ? 'auto' : 'ask');
    }
  });

  it('is for Owners: a Member and a Viewer are forbidden, a stranger gets not_found, an Admin acts as Owner', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    expect(code(await decide(t, suggestionId, true, member()))).toBe('forbidden');
    expect(code(await decide(t, suggestionId, true, f.user(U.viewer)))).toBe('forbidden');
    expect(code(await decide(t, suggestionId, true, f.user(U.stranger)))).toBe('not_found');
    expect((await allSuggestions(t))[0]?.status).toBe('open');
    must(await decide(t, suggestionId, true, f.user(U.admin, 'admin')));
    expect((await allSuggestions(t))[0]?.status).toBe('accepted');
  });

  it('cannot be called by Anson', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    const runId = randomUUID();
    await ensureRun(db, t.id, runId);
    const res = await decide(t, suggestionId, true, f.anson(runId));
    expect(code(res)).toBe('forbidden');
    expect((await allSuggestions(t))[0]?.status).toBe('open');
    expect(await level(t, 'edit_text')).toBe('ask');
  });

  it('refuses a suggestion of another board and an unknown id, and bad input', async () => {
    const one = await boardWithSuggestion();
    const two = await boardWithSuggestion();
    expect(code(await decide(two.t, one.suggestionId, true))).toBe('not_found');
    expect(code(await decide(two.t, randomUUID(), true))).toBe('not_found');
    expect(
      code(
        await f.exec('suggestion.decide', { suggestionId: 'x', accept: true }, owner(), one.t.key),
      ),
    ).toBe('validation_failed');
    expect(
      code(
        await f.exec('suggestion.decide', { suggestionId: one.suggestionId }, owner(), one.t.key),
      ),
    ).toBe('validation_failed');
    expect((await allSuggestions(one.t))[0]?.status).toBe('open');
    expect((await allSuggestions(two.t))[0]?.status).toBe('open');
  });

  it('autonomy.setLevel refuses a suggestion id from a direct call, even a valid one', async () => {
    const one = await boardWithSuggestion();
    const two = await boardWithSuggestion();
    const before = await levelSetEvents(one.t);
    for (const [t, via, actionType] of [
      [two.t, one.suggestionId, 'edit_text'], // another board's
      [one.t, one.suggestionId, 'comment'], // another type
      [one.t, one.suggestionId, 'edit_text'], // the right one: still not a way to accept it
    ] as const) {
      const res = await f.exec(
        'autonomy.setLevel',
        { actionType, level: 'auto', viaSuggestionId: via },
        owner(),
        t.key,
      );
      expect(code(res)).toBe('validation_failed');
    }
    expect(await level(two.t, 'edit_text')).toBe('ask');
    expect(await level(one.t, 'edit_text')).toBe('ask');
    expect(await levelSetEvents(one.t)).toEqual(before);
    expect((await allSuggestions(one.t))[0]?.status).toBe('open');
  });
});

describe('autonomy.setMode settles the open suggestions of the cells it changes', () => {
  it('accepts the ones the preset makes auto and dismisses, with the snooze, the ones it takes off auto', async () => {
    // Supervised: every cell asks. Autopilot makes edit_text auto, and leaves update_style_guide
    // at ask. A board that is Autopilot goes the other way.
    const t = await f.teamBoard('supervised');
    const seed = (actionType: string) =>
      db.owner.query(
        `insert into autonomy_suggestions (board_id, action_type, to_level, stats)
         values ($1, $2, 'auto', '{"window":50,"approved":50,"rate":1}'::jsonb)`,
        [t.id, actionType],
      );
    await seed('edit_text');
    await seed('update_style_guide');
    f.clock.advance(1000);
    must(await f.exec('autonomy.setMode', { mode: 'autopilot' }, owner(), t.key));
    const byType = Object.fromEntries((await allSuggestions(t)).map((r) => [r.action_type, r]));
    expect(byType.edit_text).toMatchObject({
      status: 'accepted',
      decided_by: U.owner,
      snooze_until: null,
    });
    expect(byType.edit_text?.decided_at?.toISOString()).toBe(f.clock.now().toISOString());
    // update_style_guide asks in both modes: its cell did not change, so its suggestion stays.
    expect(byType.update_style_guide?.status).toBe('open');

    // Back to Supervised: edit_text goes from auto to ask. A new open suggestion for it (made by
    // hand, as the record would not make one while it was auto) is dismissed with the snooze.
    await seed('edit_text');
    must(await f.exec('autonomy.setMode', { mode: 'supervised' }, owner(), t.key));
    const rows = (await allSuggestions(t)).filter((r) => r.action_type === 'edit_text');
    expect(rows.map((r) => r.status)).toEqual(['accepted', 'dismissed']);
    expect(rows[1]?.snooze_until?.toISOString()).toBe(
      new Date(f.clock.now().getTime() + 30 * DAY_MS).toISOString(),
    );
    expect(await level(t, 'edit_text')).toBe('ask');
  });

  it('settles the suggestion made by the real flow when an Owner switches Supervised to Autopilot', async () => {
    const { t, suggestionId } = await boardWithSuggestion();
    must(await f.exec('autonomy.setMode', { mode: 'autopilot' }, owner(), t.key));
    expect(await level(t, 'edit_text')).toBe('auto');
    expect((await allSuggestions(t))[0]).toMatchObject({ id: suggestionId, status: 'accepted' });
    expect(code(await decide(t, suggestionId, true))).toBe('invalid_state');
  });
});

describe('concurrent decisions that would both create a suggestion', () => {
  it('leave exactly one open suggestion', async () => {
    for (let round = 0; round < 3; round += 1) {
      const t = await boardWithHistory(48);
      const ids = [await pendingEdit(t), await pendingEdit(t), await pendingEdit(t)];
      // Each alone would be the 49th, 50th... : the second and third find the first one's row.
      const results = await Promise.all(ids.map((id) => accept(id, t)));
      for (const res of results) must(res);
      expect(await openSuggestions(t, 'edit_text')).toBe(1);
      expect(await allSuggestions(t)).toHaveLength(1);
    }
  });

  it('also when an accept and a reject arrive together', async () => {
    const t = await boardWithHistory(49);
    const a = await pendingEdit(t);
    const b = await pendingEdit(t);
    const results = await Promise.all([accept(a, t), reject(b, t)]);
    for (const res of results) must(res);
    expect(await openSuggestions(t, 'edit_text')).toBe(1);
    expect(await allSuggestions(t)).toHaveLength(1);
  });
});

describe('races against the other writers', () => {
  it('ends warm-up once when 22 accepts that would each end it arrive together', async () => {
    const t = await f.teamBoard('autopilot');
    const ids: string[] = [];
    for (let i = 1; i <= 22; i += 1) ids.push(await draft(t, `Race ${i}`));
    const results = await Promise.all(ids.map((id) => accept(id, t)));
    for (const res of results) must(res);
    expect(await warmupFlag(t)).toBe(false);
    expect(await level(t, 'draft_story')).toBe('auto');
    expect(
      (await levelSetEvents(t)).filter((e) => e.payload.extra.viaWarmup === true),
    ).toHaveLength(1);
  });

  it('keeps one consistent outcome when an Owner sets the cell while the suggestion is decided', async () => {
    for (const [setTo, accept] of [
      ['never', true],
      ['never', false],
      ['auto', true],
      ['auto', false],
    ] as const) {
      const { t, suggestionId } = await boardWithSuggestion();
      const [set, decided] = await Promise.all([
        f.exec('autonomy.setLevel', { actionType: 'edit_text', level: setTo }, owner(), t.key),
        decide(t, suggestionId, accept),
      ]);
      must(set);
      const [row] = await allSuggestions(t);
      // Whoever came first settled it: the other either found it settled (invalid_state) or ran
      // after it was accepted by the first. Never two open, never a decided row without a decider.
      expect(await openSuggestions(t, 'edit_text')).toBe(0);
      expect(row?.decided_by).toBe(U.owner);
      expect(row?.decided_at).not.toBeNull();
      expect(['applied', 'invalid_state']).toContain(code(decided));
      if (code(decided) === 'invalid_state') {
        // The hand edit came first and settled it by its own level.
        expect(row?.status).toBe(setTo === 'auto' ? 'accepted' : 'dismissed');
        expect(await level(t, 'edit_text')).toBe(setTo);
        expect(await audits(t, 'suggestion.decided')).toHaveLength(0);
      } else {
        expect(await audits(t, 'suggestion.decided')).toHaveLength(1);
        expect(row?.status).toBe(accept ? 'accepted' : 'dismissed');
      }
      expect((await allSuggestions(t)).length).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The API and the database role
// ---------------------------------------------------------------------------------------------

describe('GET /api/boards/:key/suggestions', () => {
  let sessions: Record<'owner' | 'member' | 'viewer' | 'stranger' | 'admin', Session>;
  let t: Board;
  let other: Board;
  let suggestionId: string;
  const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);

  beforeAll(async () => {
    sessions = {
      owner: await signIn(db, U.owner),
      member: await signIn(db, U.member),
      viewer: await signIn(db, U.viewer),
      stranger: await signIn(db, U.stranger),
      admin: await signIn(db, U.admin),
    };
    const made = await boardWithSuggestion();
    t = made.t;
    suggestionId = made.suggestionId;
    other = (await boardWithSuggestion()).t;
  });

  it('lists the suggestions for an Owner, newest first, in the documented shape', async () => {
    const res = await get(sessions.owner, `/api/boards/${t.key}/suggestions`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const body = res.json<{ items: Record<string, unknown>[] }>();
    expect(body.items).toHaveLength(1);
    const { createdAt, ...rest } = body.items[0] ?? {};
    expect(typeof createdAt).toBe('string');
    expect(rest).toEqual({
      id: suggestionId,
      actionType: 'edit_text',
      toLevel: 'auto',
      stats: { window: 50, approved: 50, rate: 1 },
      status: 'open',
      decidedBy: null,
      decidedAt: null,
      snoozeUntil: null,
    });
    // Nothing of the other board.
    expect(res.body).not.toContain(other.key);
    expect(res.body).not.toContain(other.id);
  });

  it('filters by status and limit, and refuses bad queries', async () => {
    const open = await get(sessions.owner, `/api/boards/${t.key}/suggestions?status=open&limit=5`);
    expect(open.json<{ items: unknown[] }>().items).toHaveLength(1);
    const dismissed = await get(
      sessions.owner,
      `/api/boards/${t.key}/suggestions?status=dismissed`,
    );
    expect(dismissed.json<{ items: unknown[] }>().items).toHaveLength(0);
    for (const bad of ['status=nope', 'limit=0', 'limit=abc', 'extra=1']) {
      expect(
        (await get(sessions.owner, `/api/boards/${t.key}/suggestions?${bad}`)).statusCode,
      ).toBe(422);
    }
  });

  it('lets the Admin read it (acts as Owner) and refuses the rest', async () => {
    expect((await get(sessions.admin, `/api/boards/${t.key}/suggestions`)).statusCode).toBe(200);
    for (const who of ['member', 'viewer'] as const) {
      const res = await get(sessions[who], `/api/boards/${t.key}/suggestions`);
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe('forbidden');
      expect(res.body).not.toContain(suggestionId);
    }
    // A bad query does not leak past the role check.
    expect(
      (await get(sessions.member, `/api/boards/${t.key}/suggestions?status=nope`)).statusCode,
    ).toBe(403);
    const stranger = await get(sessions.stranger, `/api/boards/${t.key}/suggestions`);
    const missing = await get(sessions.stranger, '/api/boards/NOSUCH/suggestions');
    expect(stranger.statusCode).toBe(404);
    expect(errorOf(stranger).code).toBe('not_found');
    expect(errorOf(stranger).message).toBe(errorOf(missing).message);
    expect(stranger.body).not.toContain(suggestionId);
    expect((await get(undefined, `/api/boards/${t.key}/suggestions`)).statusCode).toBe(401);
  });

  it('shows a decided suggestion with who decided it and the snooze', async () => {
    const made = await boardWithSuggestion();
    must(await decide(made.t, made.suggestionId, false));
    const res = await get(sessions.owner, `/api/boards/${made.t.key}/suggestions`);
    const [item] = res.json<{
      items: { status: string; decidedBy: string; snoozeUntil: string }[];
    }>().items;
    expect(item).toMatchObject({ status: 'dismissed', decidedBy: U.owner });
    expect(new Date(item?.snoozeUntil ?? '').getTime()).toBe(f.clock.now().getTime() + 30 * DAY_MS);
  });

  it('can be decided over the generic command route by an Owner only', async () => {
    const made = await boardWithSuggestion();
    const url = `/api/boards/${made.t.key}/commands/suggestion.decide`;
    const input = { input: { suggestionId: made.suggestionId, accept: true } };
    expect((await call(api.app, sessions.member, 'POST', url, input)).statusCode).toBe(403);
    expect((await call(api.app, sessions.stranger, 'POST', url, input)).statusCode).toBe(404);
    const res = await call(api.app, sessions.owner, 'POST', url, input);
    expect(res.statusCode).toBe(200);
    expect((await allSuggestions(made.t))[0]?.status).toBe('accepted');
  });
});

describe('the runtime role', () => {
  it('cannot delete suggestions or change their identity columns', async () => {
    const { suggestionId } = await boardWithSuggestion();
    await expect(
      db.app.query('delete from autonomy_suggestions where id = $1', [suggestionId]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      db.app.query("update autonomy_suggestions set action_type = 'comment' where id = $1", [
        suggestionId,
      ]),
    ).rejects.toThrow(/permission denied/);
  });
});
