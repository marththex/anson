import { SEED_LOCK_KEY, seedDemo } from '../../src/server/seed/demo';
import type { SeedOptions } from '../../src/server/seed/demo';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

// Two seed runs on one instance (dev.ts plus a manual seed:demo) take turns: the second waits for
// the first and then shares its six users, instead of refusing them as "real users".

const options = (key: string): SeedOptions => ({
  seed: 1,
  boardKey: key,
  password: 'demo-password-1',
  ownerAdmin: true,
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('concurrent seedDemo on one instance', () => {
  let db: TestDb;
  beforeEach(async () => {
    db = await createTestDb({ max: 8 });
  }, 60_000);
  afterEach(async () => {
    await db.drop();
  });

  /** Waits until a session waits for an advisory lock it has not been granted. */
  async function waitForLockWaiter(): Promise<void> {
    for (let i = 0; i < 500; i++) {
      const w = await db.owner.query(
        "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
      );
      if (w.rows.length > 0) return;
      await sleep(10);
    }
    throw new Error('no seed run is waiting for the lock');
  }

  /** Holds the seed lock from the test; `release` frees it. */
  async function holdLock(): Promise<{ release: () => Promise<void> }> {
    const holder = await db.owner.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1)', [SEED_LOCK_KEY]);
    let done = false;
    return {
      release: async () => {
        if (done) return;
        done = true;
        await holder.query('ROLLBACK');
        holder.release();
      },
    };
  }

  it('a second run waits for the lock, then adopts the users the first one created', async () => {
    const held = await holdLock();
    let first: ReturnType<typeof seedDemo> | undefined;
    try {
      first = seedDemo(db.app, options('DEMO'));
      await waitForLockWaiter();
      // Held: the run has not started.
      expect((await db.owner.query('SELECT 1 FROM boards')).rows).toHaveLength(0);
      const second = seedDemo(db.app, options('TWO'));
      await held.release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.ok && a.value.created).toBe(true);
      expect(b.ok && b.value.created).toBe(true);
      const users = await db.owner.query(`SELECT 1 FROM users WHERE kind = 'human'`);
      expect(users.rows).toHaveLength(6);
      // Exactly one of the two created the users; the other shared them.
      const made = [a, b].map((r) => (r.ok ? r.value.usersCreated : -1)).sort();
      expect(made).toEqual([0, 6]);
    } finally {
      await held.release();
      if (first !== undefined) await first.catch(() => undefined);
    }
  }, 120_000);

  it('gives up with a clean error when the lock is not freed in time', async () => {
    const held = await holdLock();
    try {
      const r = await seedDemo(db.app, { ...options('DEMO'), lockTimeoutMs: 200 });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('invalid_state');
      expect((await db.owner.query('SELECT 1 FROM boards')).rows).toHaveLength(0);
    } finally {
      await held.release();
    }
  }, 60_000);

  it('does not starve on a pool as small as the number of concurrent runs', async () => {
    const small = await createTestDb({ max: 2 });
    try {
      const [a, b] = await Promise.all([
        seedDemo(small.app, options('DEMO')),
        seedDemo(small.app, options('TWO')),
      ]);
      expect(a.ok && a.value.created).toBe(true);
      expect(b.ok && b.value.created).toBe(true);
    } finally {
      await small.drop();
    }
  }, 120_000);

  it('a run that starts while another has made the users but no marker yet still succeeds', async () => {
    const first = seedDemo(db.app, options('DEMO'));
    try {
      for (;;) {
        const n = await db.owner.query(`SELECT 1 FROM users WHERE kind = 'human'`);
        if (n.rows.length > 0) break;
        await sleep(2);
      }
      const second = await seedDemo(db.app, options('TWO'));
      expect(second.ok && second.value.created).toBe(true);
      expect((await first).ok).toBe(true);
    } finally {
      await first.catch(() => undefined);
    }
  }, 120_000);

  it('two runs for the same board key: one seeds, the other reports it exists', async () => {
    const [a, b] = await Promise.all([
      seedDemo(db.app, options('DEMO')),
      seedDemo(db.app, options('DEMO')),
    ]);
    const created = [a, b].filter((r) => r.ok && r.value.created).length;
    const skipped = [a, b].filter((r) => r.ok && r.value.skipped === 'exists').length;
    expect([created, skipped]).toEqual([1, 1]);
  }, 120_000);
});
