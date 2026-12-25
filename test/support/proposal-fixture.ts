// Fixture for the proposal integration tests: boards made by `board.create` (Anson is a member),
// real proposals created by Anson's own calls through the pipeline, and a controllable clock.
import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { commandRegistry } from '../../src/server/commands/registry';
import type { CommandRegistry } from '../../src/server/commands/registry';
import { executeCommand } from '../../src/server/commands/pipeline';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import type { Actor, CommandContext, CommandResult } from '../../src/server/commands/types';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ensureRun } from './proposals';
import { withRun } from './runs';
import type { TestDb } from './db';

/** Users of a proposal test file; `prefix` keeps the ids of the files apart. */
export function userIds(prefix: string) {
  const id = (n: number): string => `${prefix}000000-0000-4000-8000-00000000000${n}`;
  return {
    owner: id(1),
    member: id(2),
    viewer: id(3),
    stranger: id(4),
    admin: id(5),
    otherOwner: id(6),
  };
}
export type Users = ReturnType<typeof userIds>;

export interface Board {
  key: string;
  id: string;
}

export const START = new Date('2026-08-03T09:00:00.000Z');
export const DAY_MS = 86_400_000;

export interface ProposalFixture {
  db: TestDb;
  U: Users;
  clock: FakeClock;
  user(userId: string, claim?: 'admin' | 'user'): Actor;
  anson(runId?: string, reason?: string): Actor;
  exec(
    name: string,
    input: unknown,
    actor: Actor,
    boardKey: string,
    registry?: CommandRegistry,
  ): Promise<CommandResult>;
  rows<T extends QueryResultRow>(sql: string, values?: unknown[]): Promise<T[]>;
  scalar<T>(sql: string, values?: unknown[]): Promise<T>;
  /** A board by `board.create` with the member and the viewer added. */
  teamBoard(mode?: 'autopilot' | 'supervised'): Promise<Board>;
  /** An item made by the member. */
  newItem(
    t: Board,
    type?: 'task' | 'story' | 'epic',
    extra?: Record<string, unknown>,
  ): Promise<Item>;
  /** Anson's call, which must come back as a proposal (a new run row is made for it). */
  propose(
    t: Board,
    name: string,
    input: unknown,
    options?: { runId?: string; reason?: string },
  ): Promise<string>;
  proposal(id: string): Promise<ProposalRow>;
  events(boardId: string, afterId?: number): Promise<EventRow[]>;
}

export interface Item {
  itemId: string;
  key: string;
}

export interface ProposalRow extends QueryResultRow {
  id: string;
  status: string;
  command_name: string;
  proposed_by: string;
  input: Record<string, unknown>;
  action_types: string[];
  deciding_action_type: string;
  item_id: string | null;
  base_version: number | null;
  base_event_id: string | null;
  summary: string;
  reason: string;
  preview: { field: string; from: unknown; to: unknown }[];
  trigger_type: string;
  trigger_ref: string;
  run_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision: Record<string, unknown> | null;
  final_input: Record<string, unknown> | null;
  result_event_ids: string[];
  created_at: Date;
}

export interface EventRow extends QueryResultRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  actor_type: string;
  actor_id: string | null;
  approved_by: string | null;
  trigger_type: string | null;
  trigger_ref: string | null;
  reason: string | null;
  run_id: string | null;
  command_id: string;
  undoable: boolean;
  payload: Record<string, unknown>;
}

export async function addUsers(db: TestDb, U: Users, tag: string): Promise<void> {
  const people: [string, string, string][] = [
    [U.owner, 'owner', 'user'],
    [U.member, 'member', 'user'],
    [U.viewer, 'viewer', 'user'],
    [U.stranger, 'stranger', 'user'],
    [U.admin, 'admin', 'admin'],
    [U.otherOwner, 'otherowner', 'user'],
  ];
  for (const [id, name, role] of people) {
    await db.owner.query(
      `insert into users (id, username, display_name, role, is_active)
       values ($1, $2, $3, $4, true)`,
      [id, `${name}-${tag}`, `${name.charAt(0).toUpperCase()}${name.slice(1)} ${tag}`, role],
    );
  }
}

export function createFixture(db: TestDb, U: Users, keyPrefix: string): ProposalFixture {
  const clock = fakeClock(START);
  let boardCounter = 0;

  const fixture: ProposalFixture = {
    db,
    U,
    clock,
    user: (userId, claim = 'user') => ({ type: 'user', userId, instanceRole: claim }),
    anson: (runId = randomUUID(), reason = 'Because the team asked') => ({
      type: 'anson',
      runId,
      trigger: { type: 'request', ref: 'msg-1' },
      reason,
    }),
    async exec(name, input, actor, boardKey, registry = commandRegistry) {
      const ctx: CommandContext = {
        // An Anson actor needs its run row on the board (P3-20).
        actor: await withRun(db, actor, boardKey),
        boardKey,
        clock,
        requestId: 'req-proposals',
        pool: db.app,
        anson: { writeLimiter: new WriteLimiter() },
      };
      return executeCommand(name, input, ctx, registry);
    },
    async rows<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      return (await db.owner.query<T>(sql, values)).rows;
    },
    async scalar<T>(sql: string, values: unknown[] = []) {
      return ((await fixture.rows<{ v: T }>(sql, values))[0] as { v: T }).v;
    },
    async teamBoard(mode = 'supervised') {
      boardCounter += 1;
      const key = `${keyPrefix}${boardCounter}`;
      const res = await fixture.exec(
        'board.create',
        {
          name: `Board ${key}`,
          key,
          timezone: 'Europe/Berlin',
          ...DEFAULT_BOARD_SETTINGS,
          columns: [...DEFAULT_BOARD_COLUMNS],
          autonomyMode: mode,
        },
        fixture.user(U.owner),
        '',
      );
      if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
      const id = await fixture.scalar<string>('select id as v from boards where key = $1', [key]);
      for (const [userId, role] of [
        [U.member, 'member'],
        [U.viewer, 'viewer'],
      ]) {
        await db.owner.query(
          'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
          [id, userId, role, U.owner],
        );
      }
      return { key, id };
    },
    async newItem(t, type = 'story', extra = {}) {
      const res = await fixture.exec(
        'item.create',
        { type, title: `A ${type}`, ...extra },
        fixture.user(U.member),
        t.key,
      );
      if (!res.ok || res.value.status !== 'applied') {
        throw new Error(`fixture item failed: ${res.ok ? 'proposed' : res.error.code}`);
      }
      return res.value.value as Item;
    },
    async propose(t, name, input, options = {}) {
      const runId = options.runId ?? randomUUID();
      await ensureRun(db, t.id, runId);
      const res = await fixture.exec(name, input, fixture.anson(runId, options.reason), t.key);
      if (!res.ok || res.value.status !== 'proposed') {
        throw new Error(`expected a proposal, got ${res.ok ? res.value.status : res.error.code}`);
      }
      return res.value.proposalId;
    },
    async proposal(id) {
      const rows = await fixture.rows<ProposalRow>(
        `select id, status, command_name, proposed_by, input, action_types, deciding_action_type,
                item_id, base_version, base_event_id::text as base_event_id, summary, reason,
                preview, trigger_type, trigger_ref, run_id, decided_by, decided_at, decision,
                final_input, result_event_ids::text[] as result_event_ids, created_at
           from proposals where id = $1`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('no such proposal');
      return row;
    },
    events: (boardId, afterId = 0) =>
      fixture.rows<EventRow>(
        `select id::text as id, type, entity_type, entity_id, item_id, actor_type, actor_id,
                approved_by, trigger_type, trigger_ref, reason, run_id, command_id, undoable, payload
           from events where board_id = $1 and id > $2 order by id`,
        [boardId, afterId],
      ),
  };
  return fixture;
}
