import { seedMarkerKey } from '../../src/server/seed/demo';
import { SEED_HELP } from '../../src/server/seed/cli';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { runSeedCli, seedDemo } from '../support/seed';

// P2-17 carry-over: the CLI prints a generated password exactly once, `--anchor today` never makes
// an event dated after the real now, and `--help` points at the environment variable.
jest.setTimeout(150_000);

describe('seed-demo CLI', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ max: 4 });
  }, 60_000);
  afterAll(async () => {
    await db.drop();
  });

  it('recommends ANSON_DEMO_PASSWORD over --password because of the process list', async () => {
    const help = await runSeedCli(db, ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(SEED_HELP);
    expect(help.stdout).toMatch(/Prefer the environment\s+variable ANSON_DEMO_PASSWORD/);
    expect(help.stdout).toMatch(/process list/);
  });

  it('prints a random password once, caps --anchor today at the real now, and a rerun prints none', async () => {
    const before = Date.now();
    const first = await runSeedCli(db, ['--owner-admin', '--anchor', 'today'], {
      LOG_LEVEL: 'debug',
    });
    const after = Date.now();
    expect(first.code).toBe(0);
    const found = /shown once: (\S+)/.exec(first.stdout);
    const password = found?.[1] ?? '';
    expect(password.length).toBeGreaterThanOrEqual(10);
    expect((first.stdout + first.stderr).split(password)).toHaveLength(2);

    // The password really is the one that was stored: it verifies against demo-alex's hash.
    const { verifyPassword } = await import('../../src/server/auth/password');
    const hash = await db.owner.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE username = 'demo-alex'",
    );
    expect(await verifyPassword(hash.rows[0]?.password_hash ?? '', password)).toBe(true);

    // Weak by design: on most days the cap does not bind. The library cap test below is the real guard.
    const latest = await db.owner.query<{ last: Date }>(
      'SELECT max(occurred_at) AS last FROM events',
    );
    expect(latest.rows[0]?.last.getTime()).toBeLessThanOrEqual(after);
    expect(latest.rows[0]?.last.getTime()).toBeGreaterThan(before - 10 * 24 * 3600 * 1000);

    const second = await runSeedCli(db, ['--owner-admin', '--anchor', 'today']);
    expect(second.code).toBe(0);
    expect(second.stdout).toMatch(/already exists/);
    expect(second.stdout).not.toContain(password);
    const marker = await db.owner.query('SELECT 1 FROM instance_settings WHERE key = $1', [
      seedMarkerKey('DEMO'),
    ]);
    expect(marker.rows).toHaveLength(1);
  });

  it('caps the fake clock at the real now when the anchor week is not over (library)', async () => {
    // Anchor Monday 2026-03-09 would end at 12:00 UTC; the cap is the same Monday at 09:30.
    const cap = new Date('2026-03-09T09:30:00.000Z');
    const summary = await seedDemo(db, { boardKey: 'CAPD', anchor: '2026-03-09', cap });
    expect(new Date(summary.now).getTime()).toBeLessThanOrEqual(cap.getTime());
    const late = await db.owner.query(
      `SELECT 1 FROM events e JOIN boards b ON b.id = e.board_id
        WHERE b.key = 'CAPD' AND e.occurred_at > $1`,
      [cap],
    );
    expect(late.rows).toHaveLength(0);
  });
});
