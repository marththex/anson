import { seedDemo, seedMarkerKey } from '../../src/server/seed/demo';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { DEMO_TEST_PASSWORD, runSeedCli } from '../support/seed';

// P2-17 carry-over: a real failure in the middle of a run. The command pipeline is the module
// boundary the seed writes through; the mock below makes it fail from command number
// `mockState.failFrom` on (0 means never) and otherwise runs the real one.
const mockState = { calls: 0, failFrom: 0 };
jest.mock('../../src/server/commands/pipeline', () => {
  const actual = jest.requireActual<typeof import('../../src/server/commands/pipeline')>(
    '../../src/server/commands/pipeline',
  );
  return {
    ...actual,
    executeCommand: (...args: Parameters<typeof actual.executeCommand>) => {
      mockState.calls += 1;
      if (mockState.failFrom > 0 && mockState.calls >= mockState.failFrom) {
        return Promise.reject(new Error('injected failure'));
      }
      return actual.executeCommand(...args);
    },
  };
});

describe('a seed run that fails midway', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ max: 4 });
  }, 60_000);
  afterAll(async () => {
    await db.drop();
  });

  it('leaves no marker, and every later run refuses (library and CLI exit 1)', async () => {
    mockState.calls = 0;
    mockState.failFrom = 60;
    await expect(
      seedDemo(db.app, {
        seed: 1,
        boardKey: 'DEMO',
        password: DEMO_TEST_PASSWORD,
        ownerAdmin: true,
      }),
    ).rejects.toThrow(/injected failure/);
    mockState.failFrom = 0;

    const board = await db.owner.query('SELECT 1 FROM boards WHERE key = $1', ['DEMO']);
    expect(board.rows).toHaveLength(1);
    const events = await db.owner.query('SELECT count(*)::int AS n FROM events');
    expect((events.rows[0] as { n: number }).n).toBeGreaterThan(10);
    const marker = await db.owner.query('SELECT 1 FROM instance_settings WHERE key = $1', [
      seedMarkerKey('DEMO'),
    ]);
    expect(marker.rows).toHaveLength(0);

    const again = await seedDemo(db.app, {
      seed: 1,
      boardKey: 'DEMO',
      password: DEMO_TEST_PASSWORD,
      ownerAdmin: true,
    });
    expect(!again.ok && again.error.message).toMatch(/did not finish/);

    const cli = await runSeedCli(db, ['--owner-admin']);
    expect(cli.code).toBe(1);
    expect(cli.stderr).toMatch(/did not finish/);
    expect(cli.stdout).not.toMatch(/already exists/);
  }, 120_000);
});
