// P3-26: the rules layer on the DEMO seed and a real PostgreSQL. The pure rules are covered by
// src/server/anson/rules/rules.test.ts; this file proves what only the database can: the loader
// reads the state the rules need, `board_overview` and the rules agree on stale, blocked, WIP and
// unestimated, and renaming a column changes no finding (status follows the column id).
import { poolQueryable } from '../../src/server/commands/context';
import { boardOverview } from '../../src/server/domain/queries';
import { staleCutoff } from '../../src/server/domain/working-time';
import { evaluateRules } from '../../src/server/anson/rules';
import { loadRuleState } from '../../src/server/anson/rules/load';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { seedDemo } from '../support/seed';

const MON_FRI = [1, 2, 3, 4, 5];
/** Set by the scenario: a clock fixed in the test, whose stale cutoff is an item's last event. */
let FIXED = new Date(0);
let db: TestDb;
let scenarioIds: string[] = [];
let boardId: string;

beforeAll(async () => {
  db = await createTestDb({ max: 4 });
  await seedDemo(db, { seed: 1, boardKey: 'DEMO' });
  const r = await db.owner.query<{ id: string }>(`select id from boards where key = 'DEMO'`);
  boardId = (r.rows[0] as { id: string }).id;
  await buildScenario();
});

afterAll(async () => {
  await db.drop();
});

async function keysOf(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const r = await db.owner.query<{ key: string }>(
    'select key from items where board_id = $1 and id = any($2::uuid[]) order by number',
    [boardId, ids],
  );
  return r.rows.map((x) => x.key);
}

/** A non-UTC board, and the corner cases both definitions must agree on. */
async function buildScenario(): Promise<void> {
  await db.owner.query(`update boards set timezone = 'Pacific/Auckland' where id = $1`, [boardId]);
  const open = await db.owner.query<{ id: string; last: Date }>(
    `select i.id, (select max(e.occurred_at) from events e
                    where e.board_id = i.board_id and e.item_id = i.id) as last
       from items i join columns c on c.board_id = i.board_id and c.id = i.column_id
      where i.board_id = $1 and i.archived_at is null and c.status_group = 'in_progress'
      order by i.number limit 3`,
    [boardId],
  );
  expect(open.rows.length).toBeGreaterThanOrEqual(2);
  scenarioIds = open.rows.map((x) => x.id);
  // Events are append-only, so the clock moves: pick a clock whose stale cutoff is exactly the last
  // event of the first item (fresh at that clock, stale one millisecond later).
  const exact = (open.rows[0] as { last: Date }).last;
  let found: Date | null = null;
  for (let k = 3; k <= 10 && found === null; k++) {
    const candidate = new Date(exact.getTime() + k * 86_400_000);
    if (staleCutoff(candidate, 3, MON_FRI, 'Pacific/Auckland').getTime() === exact.getTime()) {
      found = candidate;
    }
  }
  expect(found).not.toBeNull();
  FIXED = found as Date;
  // The last item is created after all its events: the last event still decides on both sides.
  if (scenarioIds[2] !== undefined) {
    await db.owner.query(`update items set created_at = $2 where board_id = $1 and id = $3`, [
      boardId,
      new Date(exact.getTime() + 86_400_000),
      scenarioIds[2],
    ]);
  }
  // A task and an epic in the active sprint with no points, an archived column with a limit, and a
  // limit of one on every other column.
  await db.owner.query(
    `update items set sprint_id = (select id from sprints where board_id = $1 and state = 'active'),
            points = null
      where board_id = $1 and type in ('task', 'epic') and archived_at is null`,
    [boardId],
  );
  await db.owner.query(`update columns set wip_limit = 1 where board_id = $1`, [boardId]);
  await db.owner.query(
    `update columns set archived_at = now()
      where board_id = $1 and id = (select id from columns where board_id = $1
                                     and status_group = 'review' order by rank limit 1)`,
    [boardId],
  );
}

describe('rules loaded from the database', () => {
  it.each([0, 5, 60])(
    'agree with board_overview on stale, blocked, WIP and unestimated items (clock +%i days)',
    async (days) => {
      const q = db.app;
      const state = await loadRuleState(q, boardId);
      expect(state).not.toBeNull();
      const at = new Date(FIXED.getTime() + days * 86_400_000);
      const findings = evaluateRules(state as NonNullable<typeof state>, at);
      const overview = await boardOverview(poolQueryable(q), boardId, at);
      for (const [kind, list] of [
        ['stale_item', overview.stale],
        ['blocked_item', overview.blocked],
        ['missing_estimate', overview.unestimated],
      ] as const) {
        const ruleKeys = await keysOf(
          findings.filter((f) => f.kind === kind).flatMap((f) => f.itemIds),
        );
        expect(ruleKeys.slice(0, list.keys.length)).toEqual(list.keys);
        expect(ruleKeys.length).toBe(list.count);
      }
      expect(
        findings
          .filter((f) => f.kind === 'wip_breach')
          .map((f) => String(f.details.columnId))
          .sort(),
      ).toEqual(overview.wipBreaches.map((b) => b.columnId).sort());
    },
  );

  it('treats an item exactly at the cutoff as fresh and a millisecond later as stale, on both sides', async () => {
    const state = (await loadRuleState(db.app, boardId)) as NonNullable<
      Awaited<ReturnType<typeof loadRuleState>>
    >;
    for (const [clock, stale] of [
      [FIXED, false],
      [new Date(FIXED.getTime() + 1), true],
    ] as const) {
      const staleIds = evaluateRules(state, clock)
        .filter((f) => f.kind === 'stale_item')
        .flatMap((f) => f.itemIds);
      expect(staleIds.includes(scenarioIds[0] as string)).toBe(stale);
      const overview = await boardOverview(poolQueryable(db.app), boardId, clock);
      const keys = await keysOf(staleIds);
      expect(keys.slice(0, overview.stale.keys.length)).toEqual(overview.stale.keys);
      expect(keys.length).toBe(overview.stale.count);
    }
  });

  it('reads a non-UTC board, skips an archived column and counts a task or epic as no estimate gap', async () => {
    const state = (await loadRuleState(db.app, boardId)) as NonNullable<
      Awaited<ReturnType<typeof loadRuleState>>
    >;
    expect(state.board.timeZone).toBe('Pacific/Auckland');
    const findings = evaluateRules(state, FIXED);
    const archived = state.columns.filter((c) => c.archived).map((c) => c.id);
    expect(archived.length).toBe(1);
    for (const f of findings.filter((x) => x.kind === 'wip_breach')) {
      expect(archived).not.toContain(f.details.columnId);
    }
    const types = await db.owner.query<{ type: string }>(
      'select distinct type from items where board_id = $1 and id = any($2::uuid[])',
      [boardId, findings.filter((f) => f.kind === 'missing_estimate').flatMap((f) => f.itemIds)],
    );
    expect(types.rows.map((t) => t.type).filter((t) => t === 'task' || t === 'epic')).toEqual([]);
  });

  it('finds the situations the demo board is built with, with a long gap in the clock', async () => {
    const q = db.app;
    const state = (await loadRuleState(q, boardId)) as NonNullable<
      Awaited<ReturnType<typeof loadRuleState>>
    >;
    const later = evaluateRules(state, new Date(FIXED.getTime() + 60 * 86_400_000));
    // Everything in progress or review is stale two months on.
    const stale = later.filter((f) => f.kind === 'stale_item').length;
    const inFlight = state.items.filter((i) => {
      const g = state.columns.find((c) => c.id === i.columnId)?.statusGroup;
      return g === 'in_progress' || g === 'review';
    }).length;
    expect(stale).toBe(inFlight);
  });

  it('give the same findings after every column is renamed', async () => {
    const q = db.app;
    const before = evaluateRules(
      (await loadRuleState(q, boardId)) as NonNullable<Awaited<ReturnType<typeof loadRuleState>>>,
      FIXED,
    );
    await db.owner.query(`update columns set name = 'Renamed ' || id::text where board_id = $1`, [
      boardId,
    ]);
    const after = evaluateRules(
      (await loadRuleState(q, boardId)) as NonNullable<Awaited<ReturnType<typeof loadRuleState>>>,
      FIXED,
    );
    expect(after).toEqual(before);
    expect(before.length).toBeGreaterThan(0);
  });

  it('returns null for a board that does not exist', async () => {
    expect(await loadRuleState(db.app, '00000000-0000-4000-8000-000000000000')).toBeNull();
  });
});
