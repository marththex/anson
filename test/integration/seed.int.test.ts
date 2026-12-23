import { DEMO_PEOPLE } from '../../src/server/seed/scenario';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { DEMO_TEST_PASSWORD, seedDemo } from '../support/seed';
import type { SeedSummary } from '../support/seed';
import { DUMMY_PASSWORD_HASH } from '../../src/server/auth/password';
import { seedDemo as runSeed } from '../../src/server/seed/demo';

// P2-17: shape and integrity of the seeded board, plus the user-recognition rules. Determinism,
// idempotency and the guards are in seed-demo.int.test.ts; failure and CLI cases are in
// seed-failure.int.test.ts and seed-cli.int.test.ts.

describe('seeded board shape', () => {
  let db: TestDb;
  let summary: SeedSummary;
  const rows = async <T extends object>(sql: string, params: unknown[] = []): Promise<T[]> =>
    (await db.owner.query<T & Record<string, unknown>>(sql, params)).rows;

  beforeAll(async () => {
    db = await createTestDb({ max: 4 });
    summary = await seedDemo(db);
  }, 120_000);

  afterAll(async () => {
    await db.drop();
  });

  it('has exactly one board, DEMO, and the six humans as members', async () => {
    expect(await rows('SELECT key FROM boards')).toEqual([{ key: 'DEMO' }]);
    expect(summary.members).toBe(6);
    const members = await rows<{ username: string }>(
      `SELECT u.username FROM board_members m JOIN users u ON u.id = m.user_id
        WHERE u.kind = 'human' AND m.removed_at IS NULL ORDER BY u.username`,
    );
    expect(members.map((m) => m.username)).toEqual(DEMO_PEOPLE.map((p) => p.username).sort());
  });

  it('has 5 completed sprints with committed and completed values, and one active', async () => {
    const sprints = await rows<{
      number: number;
      state: string;
      committed_points: string | null;
      committed_item_count: number | null;
      completed_points: string | null;
      completed_item_count: number | null;
    }>(
      `SELECT number, state, committed_points, committed_item_count, completed_points,
              completed_item_count FROM sprints ORDER BY number`,
    );
    const completed = sprints.filter((s) => s.state === 'completed');
    expect(completed).toHaveLength(5);
    for (const s of completed) {
      expect(s.committed_points).not.toBeNull();
      expect(s.committed_item_count).toBeGreaterThan(0);
      expect(s.completed_points).not.toBeNull();
      expect(s.completed_item_count).toBeGreaterThan(0);
    }
    expect(sprints.filter((s) => s.state === 'active')).toHaveLength(1);
    expect(sprints.filter((s) => s.state === 'planned')).toHaveLength(1);
  });

  it('has no event after the fake now,', async () => {
    const [r] = await rows<{ late: number }>(
      `SELECT count(*) FILTER (WHERE occurred_at > $1)::int AS late FROM events`,
      [summary.now],
    );
    expect(r?.late).toBe(0);
    const items = await rows<{ late: number }>(
      `SELECT count(*)::int AS late FROM items
        WHERE greatest(created_at, updated_at, coalesce(done_at, created_at)) > $1`,
      [summary.now],
    );
    expect(items[0]?.late).toBe(0);
  });

  it('has events and counters that match the items table, with no orphan or cross-board rows', async () => {
    const [board] = await rows<{ id: string }>('SELECT id FROM boards');
    const [counts] = await rows<{
      items: number;
      max_no: number;
      next_item: number;
      sprints: number;
      next_sprint: number;
    }>(
      `SELECT (SELECT count(*) FROM items)::int AS items,
              (SELECT max(number) FROM items)::int AS max_no,
              (SELECT next_item_number FROM board_state)::int AS next_item,
              (SELECT count(*) FROM sprints)::int AS sprints,
              (SELECT next_sprint_number FROM board_state)::int AS next_sprint`,
    );
    expect(counts?.max_no).toBe(counts?.items);
    expect(counts?.next_item).toBe((counts?.items ?? 0) + 1);
    expect(counts?.next_sprint).toBe((counts?.sprints ?? 0) + 1);
    expect(summary.items.total).toBe(counts?.items);

    const orphans = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM events e
        WHERE e.board_id <> $1
           OR (e.entity_type = 'item' AND NOT EXISTS (
                 SELECT 1 FROM items i WHERE i.id = e.entity_id AND i.board_id = e.board_id))
           OR (e.entity_type = 'sprint' AND NOT EXISTS (
                 SELECT 1 FROM sprints s WHERE s.id = e.entity_id AND s.board_id = e.board_id))
           OR (e.item_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM items i WHERE i.id = e.item_id AND i.board_id = e.board_id))
           OR (e.sprint_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM sprints s WHERE s.id = e.sprint_id AND s.board_id = e.board_id))`,
      [board?.id],
    );
    expect(orphans[0]?.n).toBe(0);

    // Every item has a creation event and its latest event version equals its row version.
    const mismatched = await rows<{ key: string }>(
      `SELECT i.key FROM items i
         LEFT JOIN (SELECT entity_id, max(entity_version) AS v, count(*) FILTER (WHERE type = 'item.created') AS c
                      FROM events WHERE entity_type = 'item' GROUP BY entity_id) e ON e.entity_id = i.id
        WHERE e.v IS DISTINCT FROM i.version OR e.c <> 1`,
    );
    expect(mismatched).toEqual([]);

    // Rows of items, sprints, columns, comments and links all belong to the one board.
    const stray = await rows<{ n: number }>(
      `SELECT ((SELECT count(*) FROM items WHERE board_id <> $1)
             + (SELECT count(*) FROM sprints WHERE board_id <> $1)
             + (SELECT count(*) FROM columns WHERE board_id <> $1)
             + (SELECT count(*) FROM comments c JOIN items i ON i.id = c.item_id WHERE i.board_id <> $1))::int AS n`,
      [board?.id],
    );
    expect(stray[0]?.n).toBe(0);
    expect(summary.events).toBe(
      (await rows<{ n: number }>('SELECT count(*)::int AS n FROM events'))[0]?.n,
    );
  });
});

describe('seed user recognition', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ max: 2 });
  }, 60_000);
  afterAll(async () => {
    await db.drop();
  });

  const addUser = (username: string, role: string): Promise<unknown> =>
    db.owner.query(
      `INSERT INTO users (kind, username, display_name, password_hash, role)
       VALUES ('human', $1, $1, $2, $3)`,
      [username, DUMMY_PASSWORD_HASH, role],
    );

  it('treats a real user named demo-manager as real: the guard refuses, nothing is written', async () => {
    await addUser('demo-manager', 'admin');
    const r = await runSeed(db.app, {
      seed: 1,
      boardKey: 'DEMO',
      password: DEMO_TEST_PASSWORD,
      ownerAdmin: true,
    });
    expect(!r.ok && r.error.message).toMatch(/real users/);
    expect((await db.owner.query('SELECT 1 FROM boards')).rows).toHaveLength(0);
    expect(
      (await db.owner.query("SELECT 1 FROM users WHERE username LIKE 'demo-%'")).rows,
    ).toHaveLength(1);
  });

  it('treats a demo-alex with no earlier seed marker as a real user (guard, no promotion)', async () => {
    const other = await createTestDb({ max: 2 });
    try {
      await other.owner.query(
        `INSERT INTO users (kind, username, display_name, password_hash, role)
         VALUES ('human', 'demo-alex', 'Real Alex', $1, 'user')`,
        [DUMMY_PASSWORD_HASH],
      );
      const r = await runSeed(other.app, {
        seed: 1,
        boardKey: 'DEMO',
        password: DEMO_TEST_PASSWORD,
        ownerAdmin: true,
      });
      expect(!r.ok && r.error.message).toMatch(/real users/);
      const alex = await other.owner.query<{ role: string }>(
        "SELECT role FROM users WHERE username = 'demo-alex'",
      );
      expect(alex.rows[0]?.role).toBe('user');
    } finally {
      await other.drop();
    }
  });

  it('promotes an existing demo-alex with --owner-admin and keeps their password', async () => {
    const other = await createTestDb({ max: 4 });
    try {
      await other.owner.query(
        `INSERT INTO users (kind, username, display_name, password_hash, role)
         VALUES ('human', 'demo-alex', 'Alex', $1, 'user'), ('human', 'demo-priya', 'P', $1, 'user')`,
        [DUMMY_PASSWORD_HASH],
      );
      // An earlier seed run (another board) left its marker: demo names now mean demo users.
      await other.owner.query(
        "INSERT INTO instance_settings (key, value) VALUES ('demo_seed:OLD', '{}'::jsonb)",
      );
      // The no-Admin rule forbids seeding without --owner-admin, so this is the only way in.
      const summary = await seedDemo(other, { boardKey: 'PROMO' });
      expect(summary.usersCreated).toBe(DEMO_PEOPLE.length - 2);
      const alex = await other.owner.query<{ role: string; password_hash: string }>(
        "SELECT role, password_hash FROM users WHERE username = 'demo-alex'",
      );
      expect(alex.rows[0]?.role).toBe('admin');
      expect(alex.rows[0]?.password_hash).toBe(DUMMY_PASSWORD_HASH);
      const priya = await other.owner.query<{ role: string }>(
        "SELECT role FROM users WHERE username = 'demo-priya'",
      );
      expect(priya.rows[0]?.role).toBe('user');
    } finally {
      await other.drop();
    }
  }, 60_000);
});
