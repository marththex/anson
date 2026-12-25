import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { ANSON_USER_ID } from '../../src/shared/anson';
import {
  AUTONOMY_ACTION_TYPES,
  AUTOPILOT_PRESET,
  SUPERVISED_PRESET,
  autonomyPreset,
} from '../../src/shared/autonomy';
import type { AutonomyLevel, AutonomyMatrix } from '../../src/shared/autonomy';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import type { BoardCreateInput } from '../../src/shared/commands/boards';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const U = {
  admin: '12000000-0000-4000-8000-000000000001',
  owner: '12000000-0000-4000-8000-000000000002',
  member: '12000000-0000-4000-8000-000000000003',
  viewer: '12000000-0000-4000-8000-000000000004',
  stranger: '12000000-0000-4000-8000-000000000005',
  otherOwner: '12000000-0000-4000-8000-000000000006',
};
const RUN_ID = '52000000-0000-4000-8000-000000000001';
const START = new Date('2026-05-06T07:08:09.000Z');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let db: TestDb;
let clock: FakeClock;
let boardCounter = 0;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const anson: Actor = {
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Trying to change my own settings',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

function ctxFor(actor: Actor, boardKey: string): CommandContext {
  return { actor, boardKey, clock, requestId: 'req-autonomy-1', pool: db.app };
}

/** Runs a command of the production registry as the runtime role. */
const exec = (name: string, input: unknown, actor: Actor, boardKey = '') =>
  executeCommand(name, input, ctxFor(actor, boardKey), commandRegistry);

async function rows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await db.owner.query<T>(sql, values)).rows;
}

async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  return ((await rows<{ v: T }>(sql, values))[0] as { v: T }).v;
}

interface EventRow {
  type: string;
  entity_type: string;
  entity_id: string | null;
  actor_type: string;
  actor_id: string | null;
  undoable: boolean;
  payload: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  };
}
const eventsOf = (boardId: string, type?: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select type, entity_type, entity_id, actor_type, actor_id, undoable, payload
       from events where board_id = $1 and ($2::text is null or type = $2) order by id`,
    [boardId, type ?? null],
  );

interface AuditRow {
  actor_id: string | null;
  target_type: string;
  details: Record<string, unknown>;
}
const auditsOf = (boardId: string, action?: string): Promise<AuditRow[]> =>
  rows<AuditRow>(
    `select actor_id, target_type, details from audit_log
      where board_id = $1 and ($2::text is null or action = $2) order by id`,
    [boardId, action ?? null],
  );

/** Event and audit rows of a board, as one number to compare before and after. */
const trail = async (boardId: string): Promise<[number, number]> => [
  (await eventsOf(boardId)).length,
  (await auditsOf(boardId)).length,
];

interface MatrixRow {
  action_type: string;
  level: string;
  updated_by: string | null;
}
const matrixRows = (boardId: string): Promise<MatrixRow[]> =>
  rows<MatrixRow>(
    'select action_type, level, updated_by from autonomy_settings where board_id = $1 order by action_type',
    [boardId],
  );
async function matrixOf(boardId: string): Promise<Record<string, string>> {
  return Object.fromEntries((await matrixRows(boardId)).map((r) => [r.action_type, r.level]));
}
const expectedMatrix = (m: AutonomyMatrix): Record<string, string> =>
  Object.fromEntries(AUTONOMY_ACTION_TYPES.map((t) => [t, m[t]]));

interface BoardState {
  autonomy_mode: string;
  autonomy_custom: boolean;
  budget_run_tokens: number;
  budget_day_tokens: number;
  version: number;
  anson_paused: boolean;
  drafting_warmup: boolean;
}
const stateOf = async (boardId: string): Promise<BoardState> =>
  (
    await rows<BoardState>(
      `select b.autonomy_mode, b.autonomy_custom, b.budget_run_tokens, b.budget_day_tokens,
              b.version, s.anson_paused, s.drafting_warmup
         from boards b join board_state s on s.board_id = b.id where b.id = $1`,
      [boardId],
    )
  )[0] as BoardState;

interface Fixture {
  key: string;
  id: string;
}

function boardInput(key: string, extra: Partial<BoardCreateInput> = {}): BoardCreateInput {
  return {
    name: `Board ${key}`,
    key,
    timezone: 'Europe/Berlin',
    ...DEFAULT_BOARD_SETTINGS,
    columns: [...DEFAULT_BOARD_COLUMNS],
    ...extra,
  };
}

/** A board made through `board.create` with an Owner, a member and a viewer. */
async function teamBoard(extra: Partial<BoardCreateInput> = {}, owner = U.owner): Promise<Fixture> {
  boardCounter += 1;
  const key = `AU${boardCounter}`;
  const res = await exec('board.create', boardInput(key, extra), user(owner));
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  for (const [userId, role] of [
    [U.member, 'member'],
    [U.viewer, 'viewer'],
  ] as const) {
    await db.owner.query(
      'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
      [id, userId, role, owner],
    );
  }
  return { key, id };
}

async function insertSuggestion(boardId: string, actionType: string): Promise<string> {
  return scalar<string>(
    `insert into autonomy_suggestions (board_id, action_type, to_level, stats)
     values ($1, $2, 'auto', '{"window":50,"approved":49,"rate":0.98}') returning id as v`,
    [boardId, actionType],
  );
}

/** Waits until some backend waits on a lock whose statement matches `pattern`. */
async function waitForLockWaiter(pattern: RegExp): Promise<string> {
  const end = Date.now() + 5000;
  for (;;) {
    const found = await rows<{ query: string }>(
      `select query from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    const hit = found.find((f) => pattern.test(f.query));
    if (hit !== undefined) return hit.query;
    if (Date.now() > end) throw new Error(`nothing waited for a lock matching ${String(pattern)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user') =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, true)`,
      [id, name, role],
    );
  await insertUser(U.admin, 'ac-admin', 'admin');
  await insertUser(U.owner, 'ac-owner', 'user');
  await insertUser(U.member, 'ac-member', 'user');
  await insertUser(U.viewer, 'ac-viewer', 'user');
  await insertUser(U.stranger, 'ac-stranger', 'user');
  await insertUser(U.otherOwner, 'ac-other-owner', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
});

const COMMANDS = [
  ['autonomy.setMode', { mode: 'supervised' }, 'owner'],
  ['autonomy.setLevel', { actionType: 'comment', level: 'never' }, 'owner'],
  ['budget.set', { runTokens: 5000, dayTokens: 50_000 }, 'owner'],
  ['anson.pause', {}, 'member'],
  ['anson.resume', {}, 'member'],
] as const;

describe('registry flags', () => {
  it.each(COMMANDS)('%s is closed to Anson and the system, and unversioned', (name, _i, role) => {
    expect(commandRegistry.get(name)).toMatchObject({
      scope: 'board',
      minRole: role,
      ansonAllowed: false,
      proposable: false,
      systemMode: 'never',
      requiresAdmin: false,
      allowsArchivedBoard: false,
      versioned: false,
    });
  });

  it.each(COMMANDS)(
    '%s refuses Anson and the system actor and writes nothing',
    async (name, input) => {
      const { key, id } = await teamBoard();
      const before = await trail(id);
      const stateBefore = await stateOf(id);
      const matrixBefore = await matrixOf(id);
      for (const actor of [anson, system]) {
        expect(await exec(name, input, actor, key)).toMatchObject({
          ok: false,
          error: { code: 'forbidden' },
        });
      }
      expect(await trail(id)).toEqual(before);
      expect(await stateOf(id)).toEqual(stateBefore);
      expect(await matrixOf(id)).toEqual(matrixBefore);
    },
  );
});

describe('permissions', () => {
  it.each(COMMANDS.filter(([, , role]) => role === 'owner'))(
    '%s needs an Owner: Member and Viewer are forbidden, a stranger gets not_found, an Admin may',
    async (name, input) => {
      const { key, id } = await teamBoard();
      const before = await trail(id);
      for (const who of [U.member, U.viewer]) {
        expect(await exec(name, input, user(who), key)).toMatchObject({
          ok: false,
          error: { code: 'forbidden' },
        });
      }
      expect(await exec(name, input, user(U.stranger), key)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(await exec(name, input, user(U.otherOwner), key)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(await trail(id)).toEqual(before);
      // The instance Admin acts as Owner without being a member.
      expect(await exec(name, input, user(U.admin, 'admin'), key)).toMatchObject({ ok: true });
      expect(await trail(id)).toEqual([before[0] + 1, before[1] + 1]);
    },
  );

  it('lets any Member pause and resume, and keeps Viewers and strangers out', async () => {
    const { key, id } = await teamBoard();
    for (const name of ['anson.pause', 'anson.resume']) {
      expect(await exec(name, {}, user(U.viewer), key)).toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
      expect(await exec(name, {}, user(U.stranger), key)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    }
    expect(await exec('anson.pause', {}, user(U.member), key)).toMatchObject({ ok: true });
    expect((await stateOf(id)).anson_paused).toBe(true);
    expect(await exec('anson.resume', {}, user(U.member), key)).toMatchObject({ ok: true });
    expect((await stateOf(id)).anson_paused).toBe(false);
    expect(await exec('anson.pause', {}, user(U.owner), key)).toMatchObject({ ok: true });
    expect(await exec('anson.resume', {}, user(U.admin, 'admin'), key)).toMatchObject({ ok: true });
  });

  it.each(COMMANDS)(
    '%s refuses an archived board and unknown input fields',
    async (name, input) => {
      const { key, id } = await teamBoard();
      expect(await exec(name, { ...input, extra: 1 }, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      const before = await trail(id);
      const version = await scalar<number>('select version as v from boards where id = $1', [id]);
      expect(
        await exec('board.archive', { expectedVersion: version }, user(U.owner), key),
      ).toMatchObject({ ok: true });
      const archived = await trail(id);
      expect(await exec(name, input, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'invalid_state' },
      });
      expect(await trail(id)).toEqual(archived);
      expect(before[0]).toBeLessThan(archived[0]);
    },
  );
});

describe('board.create seeds the matrix from the preset', () => {
  it('writes one Autopilot row per action type, draft_story at ask while warm-up runs', async () => {
    const { id } = await teamBoard({ autonomyMode: 'autopilot' });
    expect(await matrixOf(id)).toEqual(expectedMatrix(AUTOPILOT_PRESET));
    expect(await matrixOf(id)).toMatchObject({
      draft_story: 'ask',
      reassign_in_progress: 'ask',
      commit_sprint: 'ask',
      change_scope_active: 'ask',
      archive_item: 'ask',
      update_style_guide: 'ask',
      remember: 'ask',
      move_item: 'auto',
      pin_chart: 'auto',
    });
    const written = await matrixRows(id);
    expect(written).toHaveLength(AUTONOMY_ACTION_TYPES.length);
    expect(written.every((r) => r.updated_by === null)).toBe(true);
    expect(await stateOf(id)).toMatchObject({
      autonomy_mode: 'autopilot',
      autonomy_custom: false,
      drafting_warmup: true,
      anson_paused: false,
      budget_run_tokens: 100_000,
      budget_day_tokens: 2_000_000,
    });
  });

  it('writes the Supervised preset for a Supervised board', async () => {
    const { id } = await teamBoard({ autonomyMode: 'supervised' });
    expect(await matrixOf(id)).toEqual(expectedMatrix(SUPERVISED_PRESET));
    expect(await stateOf(id)).toMatchObject({
      autonomy_mode: 'supervised',
      autonomy_custom: false,
    });
  });

  it('writes no rows when board.create fails', async () => {
    const before = await scalar<number>('select count(*)::int as v from autonomy_settings');
    expect(
      await exec('board.create', boardInput('BADTZ', { timezone: 'Mars/Olympus' }), user(U.owner)),
    ).toMatchObject({ ok: false });
    expect(await scalar<number>('select count(*)::int as v from autonomy_settings')).toBe(before);
  });
});

describe('autonomy.setMode', () => {
  it('rewrites every cell to the preset, clears custom, and writes an event and an audit row', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    expect(
      await exec('autonomy.setMode', { mode: 'supervised' }, user(U.owner), key),
    ).toMatchObject({ ok: true, value: { status: 'applied', value: { mode: 'supervised' } } });
    expect(await matrixOf(id)).toEqual(expectedMatrix(SUPERVISED_PRESET));
    expect(await stateOf(id)).toMatchObject({
      autonomy_mode: 'supervised',
      autonomy_custom: false,
    });
    expect((await matrixRows(id)).every((r) => r.updated_by === null)).toBe(true);

    const [event, ...more] = await eventsOf(id, 'board.autonomyModeSet');
    expect(more).toEqual([]);
    expect(event).toMatchObject({
      entity_type: 'board',
      entity_id: id,
      actor_type: 'user',
      actor_id: U.owner,
      undoable: false,
      payload: {
        before: { mode: 'autopilot', custom: false },
        after: { mode: 'supervised', custom: false },
      },
    });
    const audits = await auditsOf(id, 'autonomy.mode_set');
    expect(audits).toEqual([
      {
        actor_id: U.owner,
        target_type: 'autonomy',
        details: { boardId: id, from: 'autopilot', to: 'supervised' },
      },
    ]);
  });

  it('discards single-cell edits and the custom flag when a mode is chosen again', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'supervised' });
    await exec('autonomy.setLevel', { actionType: 'move_item', level: 'auto' }, user(U.owner), key);
    expect((await stateOf(id)).autonomy_custom).toBe(true);
    expect((await matrixRows(id)).filter((r) => r.updated_by !== null)).toEqual([
      { action_type: 'move_item', level: 'auto', updated_by: U.owner },
    ]);
    // Choosing the same mode again is a reset to the preset, and is recorded.
    expect(
      await exec('autonomy.setMode', { mode: 'supervised' }, user(U.owner), key),
    ).toMatchObject({ ok: true });
    expect(await matrixOf(id)).toEqual(expectedMatrix(SUPERVISED_PRESET));
    // The reset also clears the author of the earlier edit: a preset wrote every row.
    expect((await matrixRows(id)).filter((r) => r.updated_by !== null)).toEqual([]);
    expect(await stateOf(id)).toMatchObject({
      autonomy_mode: 'supervised',
      autonomy_custom: false,
    });
    expect(await auditsOf(id, 'autonomy.mode_set')).toHaveLength(1);
    expect((await auditsOf(id, 'autonomy.mode_set'))[0]?.details).toMatchObject({
      from: 'supervised',
      to: 'supervised',
    });
  });

  it('makes Autopilot draft_story auto once warm-up is done, and ask while it runs', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'supervised' });
    await exec('autonomy.setMode', { mode: 'autopilot' }, user(U.owner), key);
    expect((await matrixOf(id)).draft_story).toBe('ask');
    expect((await stateOf(id)).drafting_warmup).toBe(true);

    await db.owner.query('update board_state set drafting_warmup = false where board_id = $1', [
      id,
    ]);
    await exec('autonomy.setMode', { mode: 'supervised' }, user(U.owner), key);
    await exec('autonomy.setMode', { mode: 'autopilot' }, user(U.owner), key);
    expect(await matrixOf(id)).toEqual(
      expectedMatrix(autonomyPreset('autopilot', { warmupDone: true })),
    );
    expect((await matrixOf(id)).draft_story).toBe('auto');
    // Choosing a mode never touches the warm-up flag.
    expect((await stateOf(id)).drafting_warmup).toBe(false);
  });

  it('rewrites a board that has lost its rows, and refuses a bad mode', async () => {
    const { key, id } = await teamBoard();
    await db.owner.query('delete from autonomy_settings where board_id = $1', [id]);
    expect(await exec('autonomy.setMode', { mode: 'autopilot' }, user(U.owner), key)).toMatchObject(
      { ok: true },
    );
    expect(await matrixOf(id)).toEqual(expectedMatrix(AUTOPILOT_PRESET));
    for (const bad of [{ mode: 'custom' }, {}, { mode: 'autopilot', level: 'auto' }]) {
      expect(await exec('autonomy.setMode', bad, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
  });

  it('does not change the board version', async () => {
    const { key, id } = await teamBoard();
    const before = (await stateOf(id)).version;
    await exec('autonomy.setMode', { mode: 'supervised' }, user(U.owner), key);
    await exec('budget.set', { runTokens: 2000, dayTokens: 20_000 }, user(U.owner), key);
    expect((await stateOf(id)).version).toBe(before);
  });
});

describe('autonomy.setLevel', () => {
  it('edits one cell, marks the board custom, keeps the mode label and leaves other cells alone', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    const before = await matrixOf(id);
    const res = await exec(
      'autonomy.setLevel',
      { actionType: 'archive_item', level: 'auto' },
      user(U.owner),
      key,
    );
    expect(res).toMatchObject({
      ok: true,
      value: {
        status: 'applied',
        value: { actionType: 'archive_item', level: 'auto', custom: true, changed: true },
      },
    });
    expect(await matrixOf(id)).toEqual({ ...before, archive_item: 'auto' });
    expect(await stateOf(id)).toMatchObject({ autonomy_mode: 'autopilot', autonomy_custom: true });
    const updated = (await matrixRows(id)).filter((r) => r.updated_by !== null);
    expect(updated).toEqual([{ action_type: 'archive_item', level: 'auto', updated_by: U.owner }]);

    const [event, ...more] = await eventsOf(id, 'board.autonomyLevelSet');
    expect(more).toEqual([]);
    expect(event).toMatchObject({
      entity_type: 'board',
      entity_id: id,
      actor_id: U.owner,
      undoable: false,
      payload: {
        before: { level: 'ask' },
        after: { level: 'auto' },
        extra: { actionType: 'archive_item', warmupEnded: false },
      },
    });
    expect(await auditsOf(id, 'autonomy.level_set')).toEqual([
      {
        actor_id: U.owner,
        target_type: 'autonomy',
        details: { boardId: id, actionType: 'archive_item', from: 'ask', to: 'auto' },
      },
    ]);
  });

  it('accepts every level for every action type except auto for remember', async () => {
    const { key, id } = await teamBoard();
    for (const actionType of AUTONOMY_ACTION_TYPES) {
      for (const level of ['auto', 'ask', 'never'] as AutonomyLevel[]) {
        const res = await exec('autonomy.setLevel', { actionType, level }, user(U.owner), key);
        if (actionType === 'remember' && level === 'auto') {
          expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
        } else {
          expect(res).toMatchObject({ ok: true });
          expect((await matrixOf(id))[actionType]).toBe(level);
        }
      }
    }
  });

  it('rejects auto for remember, whoever asks, and changes nothing', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    const before = await trail(id);
    for (const actor of [user(U.owner), user(U.admin, 'admin')]) {
      expect(
        await exec('autonomy.setLevel', { actionType: 'remember', level: 'auto' }, actor, key),
      ).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'level' }] },
      });
    }
    expect((await matrixOf(id)).remember).toBe('ask');
    expect((await stateOf(id)).autonomy_custom).toBe(false);
    expect(await trail(id)).toEqual(before);
    // The database refuses it too, for any writer.
    await expect(
      db.owner.query(
        `update autonomy_settings set level = 'auto' where board_id = $1 and action_type = 'remember'`,
        [id],
      ),
    ).rejects.toMatchObject({ constraint: 'autonomy_settings_remember_check' });
    // ask and never are fine.
    for (const level of ['never', 'ask']) {
      expect(
        await exec('autonomy.setLevel', { actionType: 'remember', level }, user(U.owner), key),
      ).toMatchObject({ ok: true });
    }
  });

  it('clears the warm-up flag when draft_story is set explicitly, to any level', async () => {
    for (const level of ['auto', 'ask', 'never']) {
      const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
      expect((await stateOf(id)).drafting_warmup).toBe(true);
      expect(
        await exec('autonomy.setLevel', { actionType: 'draft_story', level }, user(U.owner), key),
      ).toMatchObject({ ok: true });
      expect((await stateOf(id)).drafting_warmup).toBe(false);
      expect((await matrixOf(id)).draft_story).toBe(level);
      const [event] = await eventsOf(id, 'board.autonomyLevelSet');
      expect(event?.payload.extra).toMatchObject({ actionType: 'draft_story', warmupEnded: true });
    }
  });

  it('ends warm-up even when the cell already holds that level, without marking the board custom', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    // The row says ask during warm-up; an Owner who sets ask explicitly ends warm-up.
    expect(
      await exec(
        'autonomy.setLevel',
        { actionType: 'draft_story', level: 'ask' },
        user(U.owner),
        key,
      ),
    ).toMatchObject({ ok: true, value: { value: { changed: true, custom: false } } });
    expect(await stateOf(id)).toMatchObject({ drafting_warmup: false, autonomy_custom: false });
    expect(await eventsOf(id, 'board.autonomyLevelSet')).toHaveLength(1);
    expect(await auditsOf(id, 'autonomy.level_set')).toHaveLength(1);
  });

  it('leaves the warm-up flag alone for every other action type', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    await exec(
      'autonomy.setLevel',
      { actionType: 'create_task', level: 'ask' },
      user(U.owner),
      key,
    );
    expect((await stateOf(id)).drafting_warmup).toBe(true);
  });

  it('succeeds without an event, audit row or custom flag when the cell is unchanged', async () => {
    const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
    const before = await trail(id);
    expect(
      await exec(
        'autonomy.setLevel',
        { actionType: 'move_item', level: 'auto' },
        user(U.owner),
        key,
      ),
    ).toMatchObject({ ok: true, value: { value: { changed: false, custom: false } } });
    expect(await trail(id)).toEqual(before);
    expect((await stateOf(id)).autonomy_custom).toBe(false);
    expect((await matrixRows(id)).filter((r) => r.updated_by !== null)).toEqual([]);
  });

  it('writes a missing row, reading it as ask', async () => {
    const { key, id } = await teamBoard();
    await db.owner.query(
      `delete from autonomy_settings where board_id = $1 and action_type = 'comment'`,
      [id],
    );
    expect(
      await exec('autonomy.setLevel', { actionType: 'comment', level: 'ask' }, user(U.owner), key),
    ).toMatchObject({ ok: true, value: { value: { changed: true } } });
    expect((await matrixOf(id)).comment).toBe('ask');
    expect((await auditsOf(id, 'autonomy.level_set'))[0]?.details).toMatchObject({
      from: 'ask',
      to: 'ask',
    });
  });

  it('records the suggestion it came from only when suggestion.decide accepts it', async () => {
    const a = await teamBoard();
    const b = await teamBoard();
    const owner = user(U.owner);
    expect(
      await exec('autonomy.setLevel', { actionType: 'comment', level: 'ask' }, owner, a.key),
    ).toMatchObject({ ok: true });
    const mine = await insertSuggestion(a.id, 'comment');
    const theirs = await insertSuggestion(b.id, 'comment');
    // A direct call cannot claim a suggestion, whatever it names and whatever level it sets: its
    // event and audit row would say a suggestion was accepted that stays open.
    const before = await trail(a.id);
    for (const via of [mine, theirs, randomUUID()]) {
      for (const level of ['auto', 'never'] as const) {
        expect(
          await exec(
            'autonomy.setLevel',
            { actionType: 'comment', level, viaSuggestionId: via },
            owner,
            a.key,
          ),
        ).toMatchObject({
          ok: false,
          error: { code: 'validation_failed', fields: [{ path: 'viaSuggestionId' }] },
        });
      }
    }
    expect(await trail(a.id)).toEqual(before);
    expect((await matrixOf(a.id)).comment).toBe('ask');
    expect(
      await scalar<string>('select status as v from autonomy_suggestions where id = $1', [mine]),
    ).toBe('open');

    // Accepting it is the one way: the event and the audit row then name it, and it is accepted.
    expect(
      await exec('suggestion.decide', { suggestionId: theirs, accept: true }, owner, a.key),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(
      await exec('suggestion.decide', { suggestionId: mine, accept: true }, owner, a.key),
    ).toMatchObject({ ok: true });
    expect(
      await scalar<string>('select status as v from autonomy_suggestions where id = $1', [mine]),
    ).toBe('accepted');
    expect((await auditsOf(a.id, 'autonomy.level_set')).at(-1)?.details).toEqual({
      boardId: a.id,
      actionType: 'comment',
      from: 'ask',
      to: 'auto',
      viaSuggestionId: mine,
    });
    expect((await eventsOf(a.id, 'board.autonomyLevelSet')).at(-1)?.payload.extra).toMatchObject({
      viaSuggestionId: mine,
    });
  });

  it('refuses an unknown action type or level', async () => {
    const { key } = await teamBoard();
    for (const bad of [
      { actionType: 'delete_everything', level: 'auto' },
      { actionType: 'comment', level: 'sometimes' },
      { actionType: 'comment' },
      { level: 'auto' },
    ]) {
      expect(await exec('autonomy.setLevel', bad, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
  });
});

describe('budget.set', () => {
  it('stores both budgets with an event of before and after and an audit row of counts', async () => {
    const { key, id } = await teamBoard();
    expect(
      await exec('budget.set', { runTokens: 50_000, dayTokens: 500_000 }, user(U.owner), key),
    ).toMatchObject({
      ok: true,
      value: { value: { runTokens: 50_000, dayTokens: 500_000, changed: true } },
    });
    expect(await stateOf(id)).toMatchObject({
      budget_run_tokens: 50_000,
      budget_day_tokens: 500_000,
    });
    const [event] = await eventsOf(id, 'board.budgetSet');
    expect(event).toMatchObject({
      entity_type: 'board',
      actor_id: U.owner,
      undoable: false,
      payload: {
        before: { runTokens: 100_000, dayTokens: 2_000_000 },
        after: { runTokens: 50_000, dayTokens: 500_000 },
      },
    });
    expect(await auditsOf(id, 'budget.set')).toEqual([
      {
        actor_id: U.owner,
        target_type: 'budget',
        details: { boardId: id, runTokens: 50_000, dayTokens: 500_000 },
      },
    ]);
  });

  it('accepts the bounds of design 4.3 and nothing outside them', async () => {
    const { key, id } = await teamBoard();
    expect(
      await exec('budget.set', { runTokens: 1000, dayTokens: 10_000 }, user(U.owner), key),
    ).toMatchObject({ ok: true });
    expect(
      await exec(
        'budget.set',
        { runTokens: 2_000_000, dayTokens: 200_000_000 },
        user(U.owner),
        key,
      ),
    ).toMatchObject({ ok: true });
    const before = await trail(id);
    for (const bad of [
      { runTokens: 999, dayTokens: 10_000 },
      { runTokens: 2_000_001, dayTokens: 10_000 },
      { runTokens: 1000, dayTokens: 9999 },
      { runTokens: 1000, dayTokens: 200_000_001 },
      { runTokens: 1000.5, dayTokens: 10_000 },
      { runTokens: '1000', dayTokens: 10_000 },
      { runTokens: 1000 },
      { dayTokens: 10_000 },
    ]) {
      expect(await exec('budget.set', bad, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
    expect(await trail(id)).toEqual(before);
    expect(await stateOf(id)).toMatchObject({
      budget_run_tokens: 2_000_000,
      budget_day_tokens: 200_000_000,
    });
  });

  it('succeeds without an event or audit row when nothing changes', async () => {
    const { key, id } = await teamBoard();
    const before = await trail(id);
    expect(
      await exec('budget.set', { runTokens: 100_000, dayTokens: 2_000_000 }, user(U.owner), key),
    ).toMatchObject({ ok: true, value: { value: { changed: false } } });
    expect(await trail(id)).toEqual(before);
  });
});

describe('anson.pause and anson.resume', () => {
  it('pause sets the flag, writes the event and the audit row, and resume undoes it', async () => {
    const { key, id } = await teamBoard();
    expect(await exec('anson.pause', {}, user(U.member), key)).toMatchObject({
      ok: true,
      value: { value: { paused: true, changed: true } },
    });
    expect((await stateOf(id)).anson_paused).toBe(true);
    expect(await eventsOf(id, 'board.ansonPaused')).toEqual([
      {
        type: 'board.ansonPaused',
        entity_type: 'board',
        entity_id: id,
        actor_type: 'user',
        actor_id: U.member,
        undoable: false,
        payload: { before: { paused: false }, after: { paused: true } },
      },
    ]);
    expect(await auditsOf(id, 'anson.paused')).toEqual([
      { actor_id: U.member, target_type: 'board', details: { boardId: id } },
    ]);

    expect(await exec('anson.resume', {}, user(U.owner), key)).toMatchObject({
      ok: true,
      value: { value: { paused: false, changed: true } },
    });
    expect((await stateOf(id)).anson_paused).toBe(false);
    expect(await eventsOf(id, 'board.ansonResumed')).toHaveLength(1);
    expect(await auditsOf(id, 'anson.resumed')).toEqual([
      { actor_id: U.owner, target_type: 'board', details: { boardId: id } },
    ]);
  });

  it('is idempotent: pausing a paused board or resuming a running one writes nothing', async () => {
    const { key, id } = await teamBoard();
    const start = await trail(id);
    expect(await exec('anson.resume', {}, user(U.member), key)).toMatchObject({
      ok: true,
      value: { value: { paused: false, changed: false } },
    });
    expect(await trail(id)).toEqual(start);
    await exec('anson.pause', {}, user(U.member), key);
    const paused = await trail(id);
    expect(await exec('anson.pause', {}, user(U.owner), key)).toMatchObject({
      ok: true,
      value: { value: { paused: true, changed: false } },
    });
    expect(await trail(id)).toEqual(paused);
  });

  it('leaves the warm-up flag and the matrix alone', async () => {
    const { key, id } = await teamBoard();
    const matrix = await matrixOf(id);
    await exec('anson.pause', {}, user(U.member), key);
    await exec('anson.resume', {}, user(U.member), key);
    expect(await matrixOf(id)).toEqual(matrix);
    expect((await stateOf(id)).drafting_warmup).toBe(true);
  });

  it('sets the flag on a board that has no board_state row', async () => {
    const { key, id } = await teamBoard();
    // The only way to lose the row is the owner role; the command must still work.
    await db.owner.query('delete from board_state where board_id = $1', [id]);
    expect(await exec('anson.pause', {}, user(U.member), key)).toMatchObject({ ok: true });
    expect(await stateOf(id)).toMatchObject({ anson_paused: true, drafting_warmup: true });
  });

  it('writes one event and one audit row when two Members pause at once', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { key, id } = await teamBoard();
      const results = await Promise.all([
        exec('anson.pause', {}, user(U.member), key),
        exec('anson.pause', {}, user(U.owner), key),
        exec('anson.pause', {}, user(U.admin, 'admin'), key),
      ]);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(await eventsOf(id, 'board.ansonPaused')).toHaveLength(1);
      expect(await auditsOf(id, 'anson.paused')).toHaveLength(1);
      expect((await stateOf(id)).anson_paused).toBe(true);
    }
  });
});

describe('the per-board lock and concurrency', () => {
  it.each(COMMANDS)(
    '%s waits for the board lock held by another transaction',
    async (name, input) => {
      const { key } = await teamBoard();
      const holder = await db.owner.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM boards WHERE key = $1 FOR NO KEY UPDATE', [key]);
        let finished = false;
        const pending = exec(name, input, user(U.owner), key).then((r) => {
          finished = true;
          return r;
        });
        expect(await waitForLockWaiter(/FROM boards/i)).toMatch(/FOR NO KEY UPDATE/i);
        await new Promise((r) => setTimeout(r, 100));
        expect(finished).toBe(false);
        await holder.query('COMMIT');
        expect(await pending).toMatchObject({ ok: true });
      } finally {
        holder.release();
      }
    },
  );

  it('applies two concurrent edits of different cells, both audited, and marks custom once', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
      const results = await Promise.all([
        exec('autonomy.setLevel', { actionType: 'comment', level: 'never' }, user(U.owner), key),
        exec(
          'autonomy.setLevel',
          { actionType: 'archive_item', level: 'auto' },
          user(U.owner),
          key,
        ),
        exec(
          'autonomy.setLevel',
          { actionType: 'rank_item', level: 'ask' },
          user(U.admin, 'admin'),
          key,
        ),
      ]);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(await matrixOf(id)).toEqual({
        ...expectedMatrix(AUTOPILOT_PRESET),
        comment: 'never',
        archive_item: 'auto',
        rank_item: 'ask',
      });
      expect(await eventsOf(id, 'board.autonomyLevelSet')).toHaveLength(3);
      expect(await auditsOf(id, 'autonomy.level_set')).toHaveLength(3);
      expect((await stateOf(id)).autonomy_custom).toBe(true);
    }
  });

  it('gives the last writer the cell when two Owners edit the same one, with consistent before values', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
      await Promise.all([
        exec('autonomy.setLevel', { actionType: 'comment', level: 'never' }, user(U.owner), key),
        exec(
          'autonomy.setLevel',
          { actionType: 'comment', level: 'ask' },
          user(U.admin, 'admin'),
          key,
        ),
      ]);
      const audits = await auditsOf(id, 'autonomy.level_set');
      // Whichever ran first read auto; the second read the first one's result.
      expect(audits).toHaveLength(2);
      expect(audits[0]?.details.from).toBe('auto');
      expect(audits[1]?.details.from).toBe(audits[0]?.details.to);
      expect((await matrixOf(id)).comment).toBe(audits[1]?.details.to);
    }
  });

  it('leaves setMode racing a cell edit in one of the two serial states', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { key, id } = await teamBoard({ autonomyMode: 'autopilot' });
      const results = await Promise.all([
        exec('autonomy.setMode', { mode: 'supervised' }, user(U.owner), key),
        exec(
          'autonomy.setLevel',
          { actionType: 'pin_chart', level: 'never' },
          user(U.admin, 'admin'),
          key,
        ),
      ]);
      expect(results.every((r) => r.ok)).toBe(true);
      const state = await stateOf(id);
      const matrix = await matrixOf(id);
      expect(state.autonomy_mode).toBe('supervised');
      if (state.autonomy_custom) {
        // The edit ran after the mode change: the preset, plus the one cell.
        expect(matrix).toEqual({ ...expectedMatrix(SUPERVISED_PRESET), pin_chart: 'never' });
      } else {
        // The mode change ran last and reset the cell.
        expect(matrix).toEqual(expectedMatrix(SUPERVISED_PRESET));
      }
      expect(await auditsOf(id, 'autonomy.mode_set')).toHaveLength(1);
    }
  });
});

describe('REQ-BRD-07#2: nothing leaks between two boards', () => {
  it('keeps autonomy, budget and pause of board A out of board B, and the other way round', async () => {
    const a = await teamBoard({ autonomyMode: 'autopilot' });
    const b = await teamBoard({ autonomyMode: 'autopilot' }, U.otherOwner);
    const bStateBefore = await stateOf(b.id);
    const bMatrixBefore = await matrixOf(b.id);
    const bTrailBefore = await trail(b.id);
    const bRowsBefore = await matrixRows(b.id);

    // Every command on A, by A's Owner and Member.
    const asOwner = user(U.owner);
    await exec('autonomy.setMode', { mode: 'supervised' }, asOwner, a.key);
    await exec('autonomy.setLevel', { actionType: 'pin_chart', level: 'never' }, asOwner, a.key);
    await exec('autonomy.setLevel', { actionType: 'draft_story', level: 'auto' }, asOwner, a.key);
    await exec('budget.set', { runTokens: 3000, dayTokens: 30_000 }, asOwner, a.key);
    await exec('anson.pause', {}, user(U.member), a.key);

    expect(await stateOf(a.id)).toMatchObject({
      autonomy_mode: 'supervised',
      autonomy_custom: true,
      budget_run_tokens: 3000,
      budget_day_tokens: 30_000,
      anson_paused: true,
      drafting_warmup: false,
    });
    expect(await matrixOf(a.id)).toEqual({
      ...expectedMatrix(SUPERVISED_PRESET),
      pin_chart: 'never',
      draft_story: 'auto',
    });

    // Board B is exactly as it was: state, matrix rows (including who wrote them), trail.
    expect(await stateOf(b.id)).toEqual(bStateBefore);
    expect(await matrixOf(b.id)).toEqual(bMatrixBefore);
    expect(await matrixRows(b.id)).toEqual(bRowsBefore);
    expect(await trail(b.id)).toEqual(bTrailBefore);
    expect(await matrixOf(b.id)).toEqual(expectedMatrix(AUTOPILOT_PRESET));
    expect(bStateBefore).toMatchObject({
      autonomy_mode: 'autopilot',
      autonomy_custom: false,
      anson_paused: false,
      drafting_warmup: true,
      budget_run_tokens: 100_000,
      budget_day_tokens: 2_000_000,
    });

    // The events and audit rows of A name only A.
    for (const event of await eventsOf(a.id)) expect(JSON.stringify(event)).not.toContain(b.id);
    for (const audit of await auditsOf(a.id)) expect(audit.details.boardId).toBe(a.id);
    expect(
      await scalar<number>(
        `select count(*)::int as v from audit_log where board_id = $1 and action in
           ('autonomy.mode_set','autonomy.level_set','budget.set','anson.paused','anson.resumed')`,
        [b.id],
      ),
    ).toBe(0);

    // Now the other way round: B changes, A keeps its own values.
    const aStateBefore = await stateOf(a.id);
    const aMatrixBefore = await matrixOf(a.id);
    await exec(
      'autonomy.setLevel',
      { actionType: 'move_item', level: 'never' },
      user(U.otherOwner),
      b.key,
    );
    await exec('budget.set', { runTokens: 9000, dayTokens: 90_000 }, user(U.otherOwner), b.key);
    await exec('anson.pause', {}, user(U.member), b.key);
    expect(await stateOf(a.id)).toEqual(aStateBefore);
    expect(await matrixOf(a.id)).toEqual(aMatrixBefore);
    expect(await stateOf(b.id)).toMatchObject({
      autonomy_mode: 'autopilot',
      autonomy_custom: true,
      budget_run_tokens: 9000,
      budget_day_tokens: 90_000,
      anson_paused: true,
    });
  });

  it('refuses a person who is not a member of the board, whatever they own elsewhere', async () => {
    const a = await teamBoard();
    const b = await teamBoard({}, U.otherOwner);
    const before = await trail(b.id);
    for (const [name, input] of COMMANDS) {
      // U.owner owns A and has no seat on B.
      expect(await exec(name, input, user(U.owner), b.key)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    }
    expect(await trail(b.id)).toEqual(before);
    expect(await stateOf(b.id)).toMatchObject({ anson_paused: false, autonomy_custom: false });
    expect(a.id).not.toBe(b.id);
  });

  it('never lets a row of one board satisfy a command on another through its keys', async () => {
    const a = await teamBoard();
    const b = await teamBoard();
    // Both boards have a full matrix of their own; editing A's cell touches exactly one row.
    await exec(
      'autonomy.setLevel',
      { actionType: 'comment', level: 'never' },
      user(U.owner),
      a.key,
    );
    expect(
      await scalar<number>(
        `select count(*)::int as v from autonomy_settings where level = 'never' and board_id in ($1, $2)`,
        [a.id, b.id],
      ),
    ).toBe(1);
    expect((await matrixOf(b.id)).comment).toBe('auto');
  });
});

describe('audit rows hold ids, enums and counts only', () => {
  it('writes only uuids, short enum words, numbers and booleans, with the actor and no free text', async () => {
    const { key, id } = await teamBoard();
    const asOwner = user(U.owner);
    await exec('autonomy.setMode', { mode: 'supervised' }, asOwner, key);
    const suggestion = await insertSuggestion(id, 'comment');
    await exec('suggestion.decide', { suggestionId: suggestion, accept: true }, asOwner, key);
    await exec('budget.set', { runTokens: 4000, dayTokens: 40_000 }, asOwner, key);
    await exec('anson.pause', {}, user(U.member), key);
    await exec('anson.resume', {}, user(U.member), key);

    const audits = (await auditsOf(id)).filter(
      (a) => ['autonomy', 'budget'].includes(a.target_type) || a.details.boardId === id,
    );
    const actions = await rows<{ action: string }>(
      `select action from audit_log where board_id = $1 and action not in ('board.created') order by id`,
      [id],
    );
    expect(actions.map((a) => a.action)).toEqual([
      'autonomy.mode_set',
      'autonomy.level_set',
      'suggestion.decided',
      'budget.set',
      'anson.paused',
      'anson.resumed',
    ]);
    expect(audits.length).toBeGreaterThanOrEqual(5);
    for (const { details } of audits) {
      for (const value of Object.values(details)) {
        if (typeof value === 'string') {
          expect(UUID.test(value) || /^[a-z_]{1,24}$/.test(value)).toBe(true);
        } else {
          expect(['number', 'boolean']).toContain(typeof value);
        }
      }
    }
  });

  it('never names Anson as an author of these changes', async () => {
    const { key, id } = await teamBoard();
    await exec('anson.pause', {}, anson, key);
    await exec('autonomy.setMode', { mode: 'supervised' }, anson, key);
    expect(await eventsOf(id, 'board.ansonPaused')).toEqual([]);
    expect(
      await rows('select 1 from audit_log where actor_id = $1 and board_id = $2', [
        ANSON_USER_ID,
        id,
      ]),
    ).toEqual([]);
  });
});
