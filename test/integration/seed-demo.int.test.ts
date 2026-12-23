import { DUMMY_PASSWORD_HASH } from '../../src/server/auth/password';
import { seedDemo, seedMarkerKey } from '../../src/server/seed/demo';
import type { SeedOptions } from '../../src/server/seed/demo';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

// P2-16 checks: the generator is deterministic, a rerun is a no-op, a half-built board is refused,
// the safety rules hold. P2-17 owns the metrics-on-seed tests.

const PASSWORD = 'demo-password-1';
const options = (key: string, extra: Partial<SeedOptions> = {}): SeedOptions => ({
  seed: 1,
  boardKey: key,
  password: PASSWORD,
  ownerAdmin: true,
  ...extra,
});

/** Items, sprints and events of a board with every uuid replaced by a stable label, so two runs
 * (or two board keys, with the key masked) compare equal when and only when the data is. */
async function dump(db: TestDb, key: string): Promise<{ items: string; events: string }> {
  const q = async <T extends object>(sql: string): Promise<T[]> =>
    (await db.owner.query<T & Record<string, unknown>>(sql, sql.includes('$1') ? [key] : [])).rows;
  const labels = new Map<string, string>();
  for (const r of await q<{ id: string; label: string }>(
    `SELECT i.id::text, i.key AS label FROM items i JOIN boards b ON b.id = i.board_id WHERE b.key = $1`,
  )) {
    labels.set(r.id, r.label);
  }
  for (const r of await q<{ id: string; label: string }>(
    `SELECT s.id::text, 'sprint-' || s.number AS label FROM sprints s
       JOIN boards b ON b.id = s.board_id WHERE b.key = $1`,
  )) {
    labels.set(r.id, r.label);
  }
  for (const r of await q<{ id: string; label: string }>(
    `SELECT c.id::text, 'col-' || c.name AS label FROM columns c
       JOIN boards b ON b.id = c.board_id WHERE b.key = $1`,
  )) {
    labels.set(r.id, r.label);
  }
  for (const r of await q<{ id: string; label: string }>(
    `SELECT u.id::text, u.username AS label FROM users u`,
  )) {
    labels.set(r.id, r.label);
  }
  const mask = (text: string): string =>
    text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
        return labels.get(id) ?? '<id>';
      })
      .replaceAll(key, 'KEY');
  const items = await q<object>(
    `SELECT i.key, i.type, i.title, i.points::text, i.priority, i.labels, i.criteria, i.version,
            c.name AS col, a.username AS assignee, s.number AS sprint, p.key AS parent,
            i.blocked_reason, i.rank, i.created_at, i.updated_at, i.done_at
       FROM items i JOIN boards b ON b.id = i.board_id JOIN columns c ON c.id = i.column_id
       LEFT JOIN users a ON a.id = i.assignee_id LEFT JOIN sprints s ON s.id = i.sprint_id
       LEFT JOIN items p ON p.id = i.parent_id
      WHERE b.key = $1 ORDER BY i.number`,
  );
  const events = await q<object>(
    `SELECT e.type, e.entity_type, e.entity_id::text, e.item_id::text,
            e.sprint_id::text, e.entity_version, e.occurred_at, u.username AS actor, e.payload
       FROM events e JOIN boards b ON b.id = e.board_id LEFT JOIN users u ON u.id = e.actor_id
      WHERE b.key = $1 ORDER BY e.id`,
  );
  return { items: mask(JSON.stringify(items)), events: mask(JSON.stringify(events)) };
}

describe('seedDemo', () => {
  let a: TestDb;
  let b: TestDb;
  let created: Awaited<ReturnType<typeof seedDemo>>[];

  beforeAll(async () => {
    a = await createTestDb({ max: 8 });
    b = await createTestDb({ max: 4 });
    // Two boards at once on database A (the users race), one board on database B.
    created = await Promise.all([
      seedDemo(a.app, options('DEMO')),
      seedDemo(a.app, options('TWO')),
      seedDemo(b.app, options('DEMO')),
    ]);
  }, 120_000);

  afterAll(async () => {
    await a.drop();
    await b.drop();
  });

  it('seeds the whole scenario, and two runs at once share the six users', async () => {
    for (const r of created) expect(r.ok && r.value.created).toBe(true);
    const first = created[0];
    if (first === undefined || !first.ok) throw new Error('seed failed');
    expect(first.value.members).toBe(6);
    expect(first.value.sprints).toEqual({ completed: 5, active: 1, planned: 1 });
    expect(first.value.items.epics).toBe(6);
    expect(first.value.items.backlog).toBeGreaterThanOrEqual(15);
    const humans = await a.owner.query(`SELECT 1 FROM users WHERE kind = 'human'`);
    expect(humans.rows).toHaveLength(6);
    const owner = await a.owner.query<{ role: string }>(
      `SELECT role FROM users WHERE username = 'demo-alex'`,
    );
    expect(owner.rows[0]?.role).toBe('admin');
  });

  it('gives the same items and the same events (with their items) for the same seed', async () => {
    const [demoA, twoA, demoB] = [
      await dump(a, 'DEMO'),
      await dump(a, 'TWO'),
      await dump(b, 'DEMO'),
    ];
    expect(demoA.items.length).toBeGreaterThan(1000);
    expect(demoA.events.length).toBeGreaterThan(1000);
    expect(demoB.items).toBe(demoA.items);
    expect(demoB.events).toBe(demoA.events);
    expect(twoA.items).toBe(demoA.items);
    expect(twoA.events).toBe(demoA.events);
  });

  it('gives different data for a different seed', async () => {
    const other = await seedDemo(a.app, options('ALT', { seed: 2 }));
    expect(other.ok && other.value.created).toBe(true);
    expect((await dump(a, 'ALT')).items).not.toBe((await dump(a, 'DEMO')).items);
  }, 60_000);

  it('does nothing the second time', async () => {
    const count = async (): Promise<string> =>
      JSON.stringify(
        (
          await a.owner.query(
            `SELECT (SELECT count(*) FROM events) e, (SELECT count(*) FROM items) i,
                    (SELECT count(*) FROM users) u, (SELECT count(*) FROM instance_settings) s`,
          )
        ).rows,
      );
    const before = await count();
    const again = await seedDemo(a.app, options('DEMO'));
    expect(again.ok && again.value.created).toBe(false);
    expect(again.ok && again.value.skipped).toBe('exists');
    expect(await count()).toBe(before);
  });

  it('leaves a standing blocker in the active sprint, with a blocks link from an open item', async () => {
    const blocked = await a.owner.query(
      `SELECT i.key FROM items i JOIN boards b ON b.id = i.board_id
         JOIN sprints s ON s.id = i.sprint_id
         JOIN columns c ON c.id = i.column_id
        WHERE b.key = 'DEMO' AND s.state = 'active' AND c.status_group = 'in_progress'
          AND i.blocked_reason IS NOT NULL`,
    );
    expect(blocked.rows.length).toBeGreaterThanOrEqual(1);
    const links = await a.owner.query(
      `SELECT 1 FROM item_links l JOIN items f ON f.id = l.from_item_id
         JOIN boards b ON b.id = f.board_id JOIN sprints s ON s.id = f.sprint_id
         JOIN columns c ON c.id = f.column_id
        WHERE b.key = 'DEMO' AND l.type = 'blocks' AND s.state = 'active'
          AND c.status_group <> 'done'`,
    );
    expect(links.rows.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses a board that an earlier run did not finish', async () => {
    await a.owner.query('DELETE FROM instance_settings WHERE key = $1', [seedMarkerKey('TWO')]);
    const r = await seedDemo(a.app, options('TWO'));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.message).toMatch(/did not finish/);
    await a.owner.query(`INSERT INTO instance_settings (key, value) VALUES ($1, '{}'::jsonb)`, [
      seedMarkerKey('TWO'),
    ]);
  });

  it('refuses in production, on real users, without an Admin, and a bad password', async () => {
    const empty = await createTestDb({ max: 2 });
    try {
      const prod = await seedDemo(empty.app, options('PROD', { production: true }));
      expect(!prod.ok && prod.error.message).toMatch(/production/);

      const noAdmin = await seedDemo(empty.app, options('NOADM', { ownerAdmin: false }));
      expect(!noAdmin.ok && noAdmin.error.message).toMatch(/no Admin/);

      const weak = await seedDemo(empty.app, options('WEAK', { password: 'short' }));
      expect(weak.ok).toBe(false);

      const skip = await seedDemo(a.app, options('SKIP', { onlyIfEmpty: true }));
      expect(skip.ok && skip.value.skipped).toBe('has_users');

      await empty.owner.query(
        `INSERT INTO users (kind, username, display_name, password_hash, role)
         VALUES ('human', 'real-admin', 'Real Admin', $1, 'admin')`,
        [DUMMY_PASSWORD_HASH],
      );
      const real = await seedDemo(empty.app, options('REAL'));
      expect(!real.ok && real.error.message).toMatch(/real users/);
      const adminClash = await seedDemo(empty.app, options('REAL', { force: true }));
      // --force passes the real-user rule, but a real Admin makes --owner-admin a second Admin: it
      // goes ahead with a warning rather than failing; nothing is written before the checks.
      expect(adminClash.ok).toBe(true);
      const nothing = await empty.owner.query(`SELECT 1 FROM boards WHERE key = 'PROD'`);
      expect(nothing.rows).toHaveLength(0);
    } finally {
      await empty.drop();
    }
  }, 60_000);
});
