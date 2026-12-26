// Upgrade test for migration 0007 (P3-30, carry-over of P3-20 review A L11): a database built by
// 0001 to 0006 and holding Phase 2 and Phase 3 style events, with and without run_id, takes 0007
// and then 0008, and the composite foreign key holds afterwards. A stray run_id (an event whose
// run has no row on its board) makes 0007 fail loudly and atomically; the operator's way out is
// tested too and is written down in docs/design.md 3.5.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { devRoot } from '../../scripts/embedded-pg';
import { runMigrations } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import type { TestDb } from '../support/db';
import { createTestDb, TEST_APP_PASSWORD, urlForDatabase } from '../support/db';

const ARGON = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');

let db: TestDb;
let admin: Pool;
let fixtureDir = '';
const opened: Pool[] = [];

beforeAll(async () => {
  db = await createTestDb({ max: 2 });
  admin = createPool(db.ownerUrl, { max: 1 });
  const root = devRoot();
  await fs.mkdir(root, { recursive: true });
  fixtureDir = await fs.mkdtemp(path.join(root, 'm0007-fixtures-'));
}, 120_000);

afterAll(async () => {
  for (const pool of opened.splice(0)) await pool.end().catch(() => undefined);
  await admin?.end();
  if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
  await db?.drop();
});

interface Upgrade {
  url: string;
  pool: Pool;
  /** Copies the migration files up to and including `last` (a number) into the staging folder and runs them. */
  migrateTo(last: number): ReturnType<typeof runMigrations>;
}

/** A fresh database, migrated in stages from one staging folder (so each stage is a real upgrade). */
async function freshDatabase(): Promise<Upgrade> {
  const name = `t_m0007_${randomBytes(6).toString('hex')}`;
  await admin.query(`create database ${name}`);
  const url = urlForDatabase(db.ownerUrl, name);
  await fs.rm(fixtureDir, { recursive: true, force: true });
  await fs.mkdir(fixtureDir, { recursive: true });
  const pool = createPool(url, { max: 2 });
  opened.push(pool);
  return {
    url,
    pool,
    async migrateTo(last) {
      const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => Number(f.slice(0, 4)) <= last);
      for (const file of files) {
        await fs.copyFile(path.join(MIGRATIONS_DIR, file), path.join(fixtureDir, file));
      }
      return runMigrations({
        databaseUrl: url,
        appPassword: TEST_APP_PASSWORD,
        migrationsDir: fixtureDir,
      });
    },
  };
}

const rowsOf = async <R extends object>(pool: Pool, sql: string, params: unknown[] = []) =>
  (await pool.query(sql, params)).rows as R[];

interface Seed {
  boards: { id: string; key: string; run: string }[];
  user: string;
  /** Event ids by kind. */
  events: { person: number[]; system: number[]; ansonRun: number[]; ansonNoRun: number[] };
}

/** Two boards with items and events as Phases 2 and 3 wrote them, on a database at 0006. */
async function seedAt0006(pool: Pool, options: { stray?: boolean } = {}): Promise<Seed> {
  const user = (
    await rowsOf<{ id: string }>(
      pool,
      `insert into users (username, display_name, password_hash) values ('upgrader', 'Upgrader', $1) returning id`,
      [ARGON],
    )
  )[0]?.id as string;
  const seed: Seed = {
    boards: [],
    user,
    events: { person: [], system: [], ansonRun: [], ansonNoRun: [] },
  };
  for (const key of ['UPA', 'UPB']) {
    const board = (
      await rowsOf<{ id: string }>(
        pool,
        `insert into boards (key, name, timezone, working_days, sprint_length_days, sprint_start_dow,
                             autonomy_mode, created_by)
         values ($1, 'Board', 'Europe/Berlin', '{1,2,3,4,5}', 14, 1, 'supervised', $2) returning id`,
        [key, user],
      )
    )[0]?.id as string;
    const run = (
      await rowsOf<{ id: string }>(
        pool,
        `insert into anson_runs (board_id, trigger_type, trigger_ref, task, tier, status, finished_at)
         values ($1, 'request', 'conv-1', 'chat', 'writer', 'succeeded', now()) returning id`,
        [board],
      )
    )[0]?.id as string;
    const event = async (
      actorType: 'user' | 'system' | 'anson',
      runId: string | null,
    ): Promise<number> =>
      Number(
        (
          await rowsOf<{ id: string }>(
            pool,
            `insert into events (board_id, entity_type, entity_id, type, actor_type, actor_id,
                                 run_id, command_id, undoable, payload)
             values ($1, 'board', $1, 'board.updated', $2, $3, $4, $5, true, '{}') returning id`,
            [board, actorType, actorType === 'system' ? null : user, runId, randomUUID()],
          )
        )[0]?.id,
      );
    seed.events.person.push(await event('user', null));
    seed.events.system.push(await event('system', null));
    // Phase 3 style: an Anson event whose run row exists. Phase 2 style: Anson-typed, no run.
    seed.events.ansonRun.push(await event('anson', run));
    seed.events.ansonNoRun.push(await event('anson', null));
    seed.boards.push({ id: board, key, run });
  }
  if (options.stray === true) {
    // The one thing 0007 refuses: a run id that names no run of the event's own board.
    const first = seed.boards[0] as Seed['boards'][number];
    const second = seed.boards[1] as Seed['boards'][number];
    await pool.query(
      `insert into events (board_id, entity_type, entity_id, type, actor_type, actor_id, run_id, command_id, undoable, payload)
       values ($1, 'board', $1, 'board.updated', 'anson', $4, $2, $3, true, '{}')`,
      [first.id, randomUUID(), randomUUID(), user],
    );
    // Also a run id that exists, but on the other board: the composite key does not allow it.
    await pool.query(
      `insert into events (board_id, entity_type, entity_id, type, actor_type, actor_id, run_id, command_id, undoable, payload)
       values ($1, 'board', $1, 'board.updated', 'anson', $4, $2, $3, true, '{}')`,
      [second.id, first.run, randomUUID(), user],
    );
  }
  return seed;
}

describe('migration 0007 on a database that holds Phase 2 and Phase 3 events', () => {
  it('applies after 0006, keeps every event, and the composite foreign key holds', async () => {
    const d = await freshDatabase();
    const first = await d.migrateTo(6);
    if (!first.ok) throw new Error(first.error.message);
    const seed = await seedAt0006(d.pool);
    const before = await rowsOf<{ id: string; run_id: string | null }>(
      d.pool,
      'select id::text, run_id::text from events order by id',
    );
    expect(before).toHaveLength(8);
    expect(before.filter((r) => r.run_id !== null)).toHaveLength(2);

    const second = await d.migrateTo(7);
    if (!second.ok) throw new Error(second.error.message);
    expect(second.value.applied).toEqual(['0007_run_writer.sql']);
    expect(second.value.line).toBe('1 applied, 6 already applied');

    // Nothing was rewritten: the same rows, with the same run ids.
    expect(await rowsOf(d.pool, 'select id::text, run_id::text from events order by id')).toEqual(
      before,
    );

    // The constraint is there, validated, and names the board with the run.
    const fk = await rowsOf<{ def: string; validated: boolean }>(
      d.pool,
      `select pg_get_constraintdef(oid) as def, convalidated as validated from pg_constraint
        where conname = 'events_run_fkey' and conrelid = 'events'::regclass`,
    );
    expect(fk).toEqual([
      {
        def: 'FOREIGN KEY (board_id, run_id) REFERENCES anson_runs(board_id, id)',
        validated: true,
      },
    ]);
    const indexes = (
      await rowsOf<{ indexname: string }>(
        d.pool,
        `select indexname from pg_indexes where tablename = 'events' and indexname like '%run%'`,
      )
    ).map((i) => i.indexname);
    expect(indexes).toEqual(['events_board_run_idx']);

    // The key holds for new events: unknown run, a run of the other board; a null run id is fine.
    const [a, b] = seed.boards as [Seed['boards'][number], Seed['boards'][number]];
    const insert = (board: string, runId: string | null) =>
      d.pool.query(
        `insert into events (board_id, entity_type, entity_id, type, actor_type, actor_id, run_id, command_id, undoable, payload)
         values ($1, 'board', $1, 'board.updated', 'anson', $4, $2, $3, true, '{}')`,
        [board, runId, randomUUID(), seed.user],
      );
    await expect(insert(a.id, randomUUID())).rejects.toMatchObject({
      code: '23503',
      constraint: 'events_run_fkey',
    });
    await expect(insert(b.id, a.run)).rejects.toMatchObject({
      code: '23503',
      constraint: 'events_run_fkey',
    });
    await insert(a.id, a.run);
    await insert(b.id, null);

    // 0008 on top of it succeeds too, and a third run is a no-op.
    const third = await d.migrateTo(8);
    if (!third.ok) throw new Error(third.error.message);
    expect(third.value.applied).toEqual(['0008_wizard_interview.sql']);
    const fourth = await d.migrateTo(8);
    if (!fourth.ok) throw new Error(fourth.error.message);
    expect(fourth.value.applied).toEqual([]);
    const versions = await rowsOf<{ version: number; name: string; checksum: string }>(
      d.pool,
      'select version, name, checksum from schema_migrations order by 1',
    );
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const bytes = await fs.readFile(path.join(MIGRATIONS_DIR, '0007_run_writer.sql'));
    expect(versions[6]?.checksum).toBe(
      createHash('sha256')
        .update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
        .digest('hex'),
    );
  }, 180_000);

  it('fails on a stray run_id without changing anything, and the operator can fix it from the owner role', async () => {
    const d = await freshDatabase();
    const first = await d.migrateTo(6);
    if (!first.ok) throw new Error(first.error.message);
    await seedAt0006(d.pool, { stray: true });

    const blocked = await d.migrateTo(7);
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    // The error names the file; nothing of the stray id is needed to find it (the query below does).
    expect(blocked.error.message).toContain('0007_run_writer.sql');
    // Atomic: the version row, the constraint and the old index are as before.
    expect(
      (await rowsOf<{ version: number }>(d.pool, 'select version from schema_migrations')).map(
        (r) => r.version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      await rowsOf(d.pool, `select 1 from pg_constraint where conname = 'events_run_fkey'`),
    ).toEqual([]);
    expect(
      (
        await rowsOf<{ indexname: string }>(
          d.pool,
          `select indexname from pg_indexes where indexname = 'events_run_idx'`,
        )
      ).length,
    ).toBe(1);

    // Operator step 1 (design 3.5): list the events whose run has no row on their board.
    const stray = await rowsOf<{ board_id: string; run_id: string; events: number }>(
      d.pool,
      `select e.board_id::text, e.run_id::text, count(*)::int as events
         from events e
        where e.run_id is not null
          and not exists (select 1 from anson_runs r where r.board_id = e.board_id and r.id = e.run_id)
        group by 1, 2 order by 1, 2`,
    );
    expect(stray).toHaveLength(2);
    // Operator step 2a: a run id that no run row has at all gets a closed placeholder run on the
    // event's own board (events are append-only, so the id cannot be cleared the plain way).
    const filled = await d.pool.query(
      `insert into anson_runs (id, board_id, trigger_type, trigger_ref, task, tier, status, finished_at, error_code)
       select distinct on (e.run_id) e.run_id, e.board_id, 'manual', 'migration-0007', 'unknown', 'writer', 'failed', now(), 'migrated_unowned'
         from events e
        where e.run_id is not null
          and not exists (select 1 from anson_runs r where r.id = e.run_id)
        order by e.run_id, e.id`,
    );
    expect(filled.rowCount).toBe(1);
    // Step 2b: a run id that belongs to another board cannot get a second row (the id is unique), so
    // the owner role clears it on those events: the append-only trigger is switched off for that one
    // statement, in one transaction, and back on. This is the only time anyone edits an event.
    const client = await d.pool.connect();
    try {
      await client.query('begin');
      await client.query('alter table events disable trigger events_forbid_update_delete');
      const cleared = await client.query(
        `update events e set run_id = null
          where e.run_id is not null
            and not exists (select 1 from anson_runs r where r.board_id = e.board_id and r.id = e.run_id)`,
      );
      expect(cleared.rowCount).toBe(1);
      await client.query('alter table events enable trigger events_forbid_update_delete');
      await client.query('commit');
    } finally {
      client.release();
    }
    // The trigger is back: an event cannot be changed again.
    await expect(d.pool.query('update events set reason = $1', ['x'])).rejects.toMatchObject({
      message: expect.stringMatching(/append-only|cannot be/i) as string,
    });
    // The same listing is now empty, and the migration goes through.
    const again = await d.migrateTo(7);
    if (!again.ok) throw new Error(again.error.message);
    expect(again.value.applied).toEqual(['0007_run_writer.sql']);
    const next = await d.migrateTo(8);
    if (!next.ok) throw new Error(next.error.message);
    expect(
      await rowsOf(
        d.pool,
        `select 1 from pg_constraint where conname = 'events_run_fkey' and convalidated`,
      ),
    ).toHaveLength(1);
  }, 180_000);
});
