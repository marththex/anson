import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runMigrations } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import { devRoot } from '../../scripts/embedded-pg';
import type { TestDb } from '../support/db';
import { createTestDb, TEST_APP_PASSWORD, urlForDatabase } from '../support/db';

const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const ARGON = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');
const BOARD_TABLES = ['boards', 'board_state', 'board_members', 'columns'];

let db: TestDb;
let aliceId: string;
let bobId: string;

const q = <R extends object = Record<string, unknown>>(
  pool: Pool,
  text: string,
  params: unknown[] = [],
): Promise<R[]> => pool.query(text, params).then((r) => r.rows as R[]);

async function insertUser(username: string): Promise<string> {
  const rows = await q<{ id: string }>(
    db.app,
    `insert into users (username, display_name, password_hash)
     values ($1, $2, $3) returning id`,
    [username, `Name of ${username}`, ARGON],
  );
  return (rows[0] as { id: string }).id;
}

let boardSeq = 0;
/** Inserts a board as anson_app. `over` replaces column values (use the SQL column names). */
async function insertBoard(over: Record<string, unknown> = {}): Promise<string> {
  boardSeq += 1;
  const values: Record<string, unknown> = {
    key: `B${boardSeq.toString().padStart(3, '0')}`,
    name: 'Board',
    timezone: 'Europe/Berlin',
    working_days: [1, 2, 3, 4, 5],
    sprint_length_days: 14,
    sprint_start_dow: 1,
    autonomy_mode: 'supervised',
    created_by: aliceId,
    ...over,
  };
  const cols = Object.keys(values);
  const rows = await q<{ id: string }>(
    db.app,
    `insert into boards (${cols.join(', ')})
     values (${cols.map((_c, i) => `$${i + 1}`).join(', ')}) returning id`,
    Object.values(values),
  );
  return (rows[0] as { id: string }).id;
}

async function insertColumn(boardId: string, over: Record<string, unknown> = {}): Promise<string> {
  const values: Record<string, unknown> = {
    board_id: boardId,
    name: 'To Do',
    status_group: 'todo',
    rank: 'V',
    ...over,
  };
  const cols = Object.keys(values);
  const rows = await q<{ id: string }>(
    db.app,
    `insert into columns (${cols.join(', ')})
     values (${cols.map((_c, i) => `$${i + 1}`).join(', ')}) returning id`,
    Object.values(values),
  );
  return (rows[0] as { id: string }).id;
}

const denied = (sql: string, params: unknown[] = []): Promise<void> =>
  expect(db.app.query(sql, params)).rejects.toMatchObject({ code: '42501' });
const rejected = (code: string, sql: string, params: unknown[] = []): Promise<void> =>
  expect(db.app.query(sql, params)).rejects.toMatchObject({ code });

beforeAll(async () => {
  db = await createTestDb({ max: 3 });
  aliceId = await insertUser('alice');
  bobId = await insertUser('bob');
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('migration 0002 on top of 0001', () => {
  let fixtureDir = '';
  let admin: Pool;

  beforeAll(async () => {
    admin = createPool(db.ownerUrl, { max: 1 });
    const root = devRoot();
    await fs.mkdir(root, { recursive: true });
    fixtureDir = await fs.mkdtemp(path.join(root, 'm0002-fixtures-'));
  });

  afterAll(async () => {
    await admin?.end();
    if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it('applies to a database that holds 0001 data, records its checksum, and is a no-op twice', async () => {
    const name = `t_m0002_${randomBytes(6).toString('hex')}`;
    await admin.query(`create database ${name}`);
    const url = urlForDatabase(db.ownerUrl, name);
    const run = async () => {
      const result = await runMigrations({
        databaseUrl: url,
        appPassword: TEST_APP_PASSWORD,
        migrationsDir: fixtureDir,
      });
      if (!result.ok) throw new Error(`migrate failed: ${result.error.message}`);
      return result.value;
    };
    const file1 = '0001_init.sql';
    const file2 = '0002_boards.sql';
    await fs.copyFile(path.join(MIGRATIONS_DIR, file1), path.join(fixtureDir, file1));
    expect((await run()).applied).toEqual([file1]);

    // 0001 data that predates boards: an invite without a board, and the Anson row.
    const pool = createPool(url, { max: 1 });
    try {
      const admins = await q<{ id: string }>(
        pool,
        `insert into users (username, display_name, password_hash, role)
         values ('root', 'Root', $1, 'admin') returning id`,
        [ARGON],
      );
      await pool.query(
        `insert into invites (token_hash, created_by, expires_at)
         values ($1, $2, now() + interval '1 day')`,
        [randomBytes(32), (admins[0] as { id: string }).id],
      );

      await fs.copyFile(path.join(MIGRATIONS_DIR, file2), path.join(fixtureDir, file2));
      const second = await run();
      expect(second.applied).toEqual([file2]);
      expect(second.line).toBe('1 applied, 1 already applied');
      expect((await run()).applied).toEqual([]);

      const bytes = await fs.readFile(path.join(MIGRATIONS_DIR, file2));
      const checksum = createHash('sha256')
        .update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
        .digest('hex');
      const rows = await q(
        pool,
        'select version, name, checksum from schema_migrations order by 1',
      );
      expect(rows).toHaveLength(2);
      expect(rows[1]).toEqual({ version: 2, name: 'boards', checksum });
      const tables = await q<{ table_name: string }>(
        pool,
        `select table_name from information_schema.tables
         where table_schema = 'public' and table_name = any($1)`,
        [BOARD_TABLES],
      );
      expect(tables.map((t) => t.table_name).sort()).toEqual([...BOARD_TABLES].sort());
      // The old invite survived the new foreign key (board_id is null).
      expect(await q(pool, 'select 1 from invites')).toHaveLength(1);
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('does not edit 0001 and issues no DELETE or TRUNCATE', async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
    expect(sql).toContain('create function guard_anson_user()');
    expect(sql).not.toContain('new.username is distinct from old.username');
    const next = await fs.readFile(path.join(MIGRATIONS_DIR, '0002_boards.sql'), 'utf8');
    expect(next).not.toMatch(/\bdelete\s+from\b/i);
    expect(next).not.toMatch(/\btruncate\s+(table\s+)?["\w]/i);
  });
});

describe('schema of the board tables', () => {
  async function columnsOf(table: string): Promise<Record<string, string>> {
    const rows = await q<{ column_name: string; is_nullable: string; data_type: string }>(
      db.owner,
      `select column_name, is_nullable, data_type from information_schema.columns
       where table_schema = 'public' and table_name = $1`,
      [table],
    );
    return Object.fromEntries(
      rows.map((r) => [r.column_name, `${r.data_type}${r.is_nullable === 'YES' ? '?' : ''}`]),
    );
  }

  it('has the columns of design 3.2', async () => {
    expect(await columnsOf('boards')).toEqual({
      id: 'uuid',
      key: 'text',
      name: 'text',
      timezone: 'text',
      working_days: 'ARRAY',
      sprint_length_days: 'integer',
      sprint_start_dow: 'smallint',
      autonomy_mode: 'text',
      autonomy_custom: 'boolean',
      budget_run_tokens: 'integer',
      budget_day_tokens: 'integer',
      stale_days: 'integer',
      created_by: 'uuid',
      created_at: 'timestamp with time zone',
      archived_at: 'timestamp with time zone?',
      version: 'integer',
    });
    expect(await columnsOf('board_state')).toEqual({
      board_id: 'uuid',
      next_item_number: 'integer',
      next_sprint_number: 'integer',
      anson_paused: 'boolean',
      drafting_warmup: 'boolean',
      created_at: 'timestamp with time zone',
      updated_at: 'timestamp with time zone',
    });
    expect(await columnsOf('board_members')).toEqual({
      board_id: 'uuid',
      user_id: 'uuid',
      role: 'text',
      removed_at: 'timestamp with time zone?',
      added_by: 'uuid',
      created_at: 'timestamp with time zone',
    });
    expect(await columnsOf('columns')).toEqual({
      id: 'uuid',
      board_id: 'uuid',
      name: 'text',
      status_group: 'text',
      rank: 'text',
      wip_limit: 'integer?',
      created_at: 'timestamp with time zone',
      archived_at: 'timestamp with time zone?',
      version: 'integer',
    });
  });

  it('keeps board_state free of a version column, and ranks on the C collation', async () => {
    expect(Object.keys(await columnsOf('board_state'))).not.toContain('version');
    const rows = await q<{ collation_name: string }>(
      db.owner,
      `select collation_name from information_schema.columns
       where table_name = 'columns' and column_name = 'rank'`,
    );
    expect(rows[0]?.collation_name).toBe('C');
  });

  it('has the named CHECK constraints', async () => {
    const rows = await q<{ conname: string }>(
      db.owner,
      `select conname from pg_constraint
       where contype = 'c' and conrelid::regclass::text = any($1)`,
      [BOARD_TABLES],
    );
    expect(rows.map((r) => r.conname).sort()).toEqual(
      [
        'board_members_anson_not_owner_check',
        'board_members_role_check',
        'board_state_next_item_number_check',
        'board_state_next_sprint_number_check',
        'boards_autonomy_mode_check',
        'boards_budget_day_tokens_check',
        'boards_budget_run_tokens_check',
        'boards_key_check',
        'boards_name_check',
        'boards_sprint_length_check',
        'boards_sprint_start_dow_check',
        'boards_stale_days_check',
        'boards_timezone_check',
        'boards_version_check',
        'boards_working_days_check',
        'columns_name_check',
        'columns_rank_check',
        'columns_status_group_check',
        'columns_version_check',
        'columns_wip_limit_check',
      ].sort(),
    );
  });

  it('has the keys, foreign keys and indexes of design 3.2', async () => {
    const fks = await q<{ def: string }>(
      db.owner,
      `select conrelid::regclass::text || ' ' || pg_get_constraintdef(oid) as def
       from pg_constraint
       where contype = 'f' and (conrelid::regclass::text = any($1)
         or conname = 'invites_board_id_fkey')
       order by 1`,
      [BOARD_TABLES],
    );
    expect(fks.map((r) => r.def)).toEqual([
      'board_members FOREIGN KEY (added_by) REFERENCES users(id)',
      'board_members FOREIGN KEY (board_id) REFERENCES boards(id)',
      'board_members FOREIGN KEY (user_id) REFERENCES users(id)',
      'board_state FOREIGN KEY (board_id) REFERENCES boards(id)',
      'boards FOREIGN KEY (created_by) REFERENCES users(id)',
      'columns FOREIGN KEY (board_id) REFERENCES boards(id)',
      'invites FOREIGN KEY (board_id) REFERENCES boards(id)',
    ]);
    const keys = await q<{ def: string }>(
      db.owner,
      `select conrelid::regclass::text || ' ' || pg_get_constraintdef(oid) as def
       from pg_constraint
       where contype in ('p', 'u') and conrelid::regclass::text = any($1) order by 1`,
      [BOARD_TABLES],
    );
    expect(keys.map((r) => r.def)).toEqual([
      'board_members PRIMARY KEY (board_id, user_id)',
      'board_state PRIMARY KEY (board_id)',
      'boards PRIMARY KEY (id)',
      'boards UNIQUE (key)',
      'columns PRIMARY KEY (id)',
      'columns UNIQUE (board_id, id)',
    ]);
    const idx = await q<{ indexdef: string }>(
      db.owner,
      `select indexdef from pg_indexes where indexname = 'columns_board_rank_idx'`,
    );
    expect(idx[0]?.indexdef).toMatch(/\(board_id, rank\) WHERE \(archived_at IS NULL\)/);
  });
});

/** Tables with no board: the instance tables of design 3.2, plus the two whose board_id is nullable
 * by design. Later migrations add board-scoped tables without touching this list. */
const INSTANCE_TABLES = [
  'users',
  'sessions',
  'invites',
  'password_resets',
  'instance_settings',
  'model_providers',
  'model_tiers',
  'schema_migrations',
];
const NULLABLE_BOARD_ID_BY_DESIGN = ['audit_log', 'jobs'];

describe('board-scoped tables (reads the catalog, so it covers later migrations)', () => {
  async function allTables(): Promise<string[]> {
    const rows = await q<{ table_name: string }>(
      db.owner,
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`,
    );
    return rows.map((r) => r.table_name);
  }

  it('gives every table outside the instance list a board_id, not null unless nullable by design', async () => {
    const scoped = (await allTables()).filter((t) => !INSTANCE_TABLES.includes(t));
    expect(scoped).toEqual(expect.arrayContaining([...BOARD_TABLES, 'audit_log']));
    const cols = await q<{ table_name: string; is_nullable: string }>(
      db.owner,
      `select table_name, is_nullable from information_schema.columns
       where table_schema = 'public' and column_name = 'board_id'`,
    );
    const byTable = new Map(cols.map((c) => [c.table_name, c.is_nullable]));
    const missing = scoped.filter((t) => t !== 'boards' && !byTable.has(t));
    expect(missing).toEqual([]);
    const nullable = scoped.filter(
      (t) => byTable.get(t) === 'YES' && !NULLABLE_BOARD_ID_BY_DESIGN.includes(t),
    );
    expect(nullable).toEqual([]);
  });

  it('points every board_id at boards(id), and every reference to another board table is composite on (board_id, id)', async () => {
    const scoped = (await allTables()).filter(
      (t) => !INSTANCE_TABLES.includes(t) && !NULLABLE_BOARD_ID_BY_DESIGN.includes(t),
    );
    const fks = await q<{
      child: string;
      parent: string;
      child_cols: string[];
      parent_cols: string[];
    }>(
      db.owner,
      `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
         array(select a.attname::text from unnest(c.conkey) with ordinality k(n, o)
               join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.o) as child_cols,
         array(select a.attname::text from unnest(c.confkey) with ordinality k(n, o)
               join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.o) as parent_cols
       from pg_constraint c
       where c.contype = 'f' and c.connamespace = 'public'::regnamespace`,
    );
    const problems: string[] = [];
    for (const table of scoped.filter((t) => t !== 'boards')) {
      const own = fks.filter((f) => f.child === table);
      // Every board-scoped table has its board_id under a foreign key to boards.
      if (!own.some((f) => f.parent === 'boards' && f.child_cols.includes('board_id'))) {
        problems.push(`${table}: board_id has no foreign key to boards`);
      }
      for (const fk of own) {
        if (!scoped.includes(fk.parent) || fk.parent === 'boards') continue;
        const i = fk.child_cols.indexOf('board_id');
        if (i === -1 || fk.parent_cols[i] !== 'board_id' || fk.child_cols.length < 2) {
          problems.push(
            `${table} -> ${fk.parent}: (${fk.child_cols.join(', ')}) is not composite on board_id`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('rejects a cross-board reference through a composite foreign key to columns', async () => {
    // columns is the first board parent; its children arrive later, so build a probe child here.
    await db.owner.query(
      `create table probe_card (
         id uuid primary key default gen_random_uuid(),
         board_id uuid not null references boards (id),
         column_id uuid not null,
         foreign key (board_id, column_id) references columns (board_id, id)
       )`,
    );
    try {
      const boardA = await insertBoard();
      const boardB = await insertBoard();
      const colA = await insertColumn(boardA);
      await db.owner.query('insert into probe_card (board_id, column_id) values ($1, $2)', [
        boardA,
        colA,
      ]);
      await expect(
        db.owner.query('insert into probe_card (board_id, column_id) values ($1, $2)', [
          boardB,
          colA,
        ]),
      ).rejects.toMatchObject({ code: '23503' });
      // Moving a column to another board also fails while a child points at it (anson_app cannot
      // do that at all, see the column grants below).
      await expect(
        db.owner.query('update columns set board_id = $1 where id = $2', [boardB, colA]),
      ).rejects.toMatchObject({ code: '23503' });
    } finally {
      await db.owner.query('drop table probe_card');
    }
  });
});

describe('boards', () => {
  it('stores a valid board with the design defaults', async () => {
    const id = await insertBoard({ key: 'ANS', working_days: [1, 3, 5] });
    const rows = await q(db.app, 'select * from boards where id = $1', [id]);
    expect(rows[0]).toMatchObject({
      key: 'ANS',
      working_days: [1, 3, 5],
      autonomy_custom: false,
      budget_run_tokens: 100000,
      budget_day_tokens: 2000000,
      stale_days: 3,
      archived_at: null,
      version: 1,
    });
    await insertBoard({ key: 'A1' });
    await insertBoard({ key: 'A12345' });
  });

  it.each(['a1', 'A', 'ABCDEFG', 'A_B', '1AB', 'AB ', ' AB', 'AB\n', 'Ab', ''])(
    'rejects the key %j',
    async (key) => {
      await expect(insertBoard({ key })).rejects.toMatchObject({ code: '23514' });
    },
  );

  it('keeps keys unique', async () => {
    await insertBoard({ key: 'DUP' });
    await expect(insertBoard({ key: 'DUP' })).rejects.toMatchObject({ code: '23505' });
  });

  it.each([
    ['empty name', { name: '' }],
    ['name over 100', { name: 'x'.repeat(101) }],
    ['empty timezone', { timezone: '' }],
    ['timezone over 64', { timezone: 'x'.repeat(65) }],
    ['no working days', { working_days: [] }],
    ['weekday 0', { working_days: [0, 1] }],
    ['weekday 8', { working_days: [1, 8] }],
    ['duplicate weekdays', { working_days: [1, 1] }],
    ['null weekday', { working_days: [1, null] }],
    ['sprint length 10', { sprint_length_days: 10 }],
    ['start dow 0', { sprint_start_dow: 0 }],
    ['start dow 8', { sprint_start_dow: 8 }],
    ['autonomy mode', { autonomy_mode: 'wild' }],
    ['stale days 0', { stale_days: 0 }],
    ['stale days 366', { stale_days: 366 }],
    ['negative run budget', { budget_run_tokens: -1 }],
    ['negative day budget', { budget_day_tokens: -1 }],
    ['version 0', { version: 0 }],
  ])('rejects %s', async (_label, over) => {
    await expect(insertBoard(over)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the boundary values', async () => {
    for (const [i, over] of [
      { name: 'x', timezone: 'U', working_days: [7], sprint_length_days: 7, stale_days: 1 },
      {
        name: 'x'.repeat(100),
        timezone: 'x'.repeat(64),
        working_days: [1, 2, 3, 4, 5, 6, 7],
        sprint_length_days: 28,
        sprint_start_dow: 7,
        autonomy_mode: 'autopilot',
        stale_days: 365,
      },
    ].entries()) {
      await insertBoard({ key: `BND${i}`, ...over });
    }
  });

  it('requires a real creator', async () => {
    await expect(
      insertBoard({ created_by: '11111111-1111-4111-8111-111111111111' }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('lets anson_app change the mutable columns', async () => {
    const id = await insertBoard();
    await db.app.query(
      `update boards set name = 'New', timezone = 'UTC', working_days = '{2,4}',
         sprint_length_days = 21, sprint_start_dow = 3, autonomy_mode = 'autopilot',
         autonomy_custom = true, budget_run_tokens = 5, budget_day_tokens = 6, stale_days = 9,
         archived_at = now(), version = version + 1
       where id = $1`,
      [id],
    );
    const rows = await q(
      db.app,
      'select name, version, autonomy_custom from boards where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ name: 'New', version: 2, autonomy_custom: true });
  });

  it.each(['id', 'key', 'created_by', 'created_at'])(
    'denies anson_app any UPDATE of %s',
    async (column) => {
      const id = await insertBoard();
      await denied(`update boards set ${column} = ${column} where id = $1`, [id]);
    },
  );
});

describe('board_state', () => {
  it('has defaults and one row per board', async () => {
    const id = await insertBoard();
    await db.app.query('insert into board_state (board_id) values ($1)', [id]);
    const rows = await q(db.app, 'select * from board_state where board_id = $1', [id]);
    expect(rows[0]).toMatchObject({
      next_item_number: 1,
      next_sprint_number: 1,
      anson_paused: false,
      drafting_warmup: true,
    });
    await rejected('23505', 'insert into board_state (board_id) values ($1)', [id]);
    await rejected('23503', 'insert into board_state (board_id) values (gen_random_uuid())');
  });

  it('keeps counters at 1 or more and lets anson_app move counters and switches only', async () => {
    const id = await insertBoard();
    await db.app.query('insert into board_state (board_id) values ($1)', [id]);
    await db.app.query(
      `update board_state set next_item_number = 5, next_sprint_number = 2, anson_paused = true,
         drafting_warmup = false, updated_at = now() where board_id = $1`,
      [id],
    );
    await rejected('23514', 'update board_state set next_item_number = 0 where board_id = $1', [
      id,
    ]);
    await rejected('23514', 'update board_state set next_sprint_number = 0 where board_id = $1', [
      id,
    ]);
    await denied('update board_state set board_id = board_id where board_id = $1', [id]);
    await denied('update board_state set created_at = now() where board_id = $1', [id]);
  });

  it('does not bump the board version when state changes', async () => {
    const id = await insertBoard();
    await db.app.query('insert into board_state (board_id) values ($1)', [id]);
    await db.app.query('update board_state set next_item_number = 9 where board_id = $1', [id]);
    expect((await q(db.app, 'select version from boards where id = $1', [id]))[0]).toEqual({
      version: 1,
    });
  });
});

describe('board_members', () => {
  it('stores members and viewers, humans as owners, and Anson as member or viewer', async () => {
    const board = await insertBoard();
    const add = (user: string, role: string): Promise<unknown> =>
      db.app.query(
        'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
        [board, user, role, aliceId],
      );
    await add(aliceId, 'owner');
    await add(bobId, 'viewer');
    await add(ANSON_ID, 'member');
    await expect(add(bobId, 'member')).rejects.toMatchObject({ code: '23505' });
    await expect(add(await insertUser('carol'), 'admin')).rejects.toMatchObject({ code: '23514' });
  });

  it('never lets Anson be an owner, by insert or update', async () => {
    const board = await insertBoard();
    await expect(
      db.app.query(
        `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'owner', $3)`,
        [board, ANSON_ID, aliceId],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'board_members_anson_not_owner_check' });
    await db.app.query(
      `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'viewer', $3)`,
      [board, ANSON_ID, aliceId],
    );
    await expect(
      db.app.query(`update board_members set role = 'owner' where board_id = $1 and user_id = $2`, [
        board,
        ANSON_ID,
      ]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'board_members_anson_not_owner_check' });
    // The owner role is held to the same CHECK.
    await expect(
      db.owner.query(`update board_members set role = 'owner' where board_id = $1`, [board]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires a real board, user and adder', async () => {
    const board = await insertBoard();
    const ghost = '11111111-1111-4111-8111-111111111111';
    for (const [b, u, a] of [
      [ghost, aliceId, aliceId],
      [board, ghost, aliceId],
      [board, aliceId, ghost],
    ]) {
      await rejected(
        '23503',
        `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'member', $3)`,
        [b, u, a],
      );
    }
  });

  it('lets anson_app change role, removed_at and added_by only', async () => {
    const board = await insertBoard();
    await db.app.query(
      `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'member', $2)`,
      [board, bobId],
    );
    await db.app.query(
      `update board_members set role = 'viewer', removed_at = now(), added_by = $3
       where board_id = $1 and user_id = $2`,
      [board, bobId, aliceId],
    );
    await db.app.query(
      `update board_members set removed_at = null where board_id = $1 and user_id = $2`,
      [board, bobId],
    );
    for (const column of ['board_id', 'user_id', 'created_at']) {
      await denied(`update board_members set ${column} = ${column} where board_id = $1`, [board]);
    }
  });
});

describe('columns', () => {
  it('stores a column with defaults', async () => {
    const board = await insertBoard();
    const id = await insertColumn(board, { wip_limit: 3 });
    const rows = await q(db.app, 'select * from columns where id = $1', [id]);
    expect(rows[0]).toMatchObject({
      board_id: board,
      name: 'To Do',
      status_group: 'todo',
      rank: 'V',
      wip_limit: 3,
      archived_at: null,
      version: 1,
    });
    for (const group of ['todo', 'in_progress', 'review', 'done', 'parking_lot']) {
      await insertColumn(board, { status_group: group, rank: `r${group.length}` });
    }
  });

  it.each([
    ['empty name', { name: '' }],
    ['name over 60', { name: 'x'.repeat(61) }],
    ['unknown group', { status_group: 'qa' }],
    ['empty rank', { rank: '' }],
    ['rank ending in 0', { rank: 'V0' }],
    ['rank of only 0', { rank: '0' }],
    ['rank with a symbol', { rank: 'V-' }],
    ['rank with a space', { rank: 'V ' }],
    ['rank with a newline', { rank: 'V\n' }],
    ['WIP limit 0', { wip_limit: 0 }],
    ['WIP limit 1000', { wip_limit: 1000 }],
    ['version 0', { version: 0 }],
  ])('rejects %s', async (_label, over) => {
    const board = await insertBoard();
    await expect(insertColumn(board, over)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the boundaries and ranks that order by code point (collation C)', async () => {
    const board = await insertBoard();
    await insertColumn(board, { name: 'x'.repeat(60), wip_limit: 1, rank: 'a' });
    await insertColumn(board, { wip_limit: 999, rank: 'B' });
    await insertColumn(board, { rank: '10' + 'z'.repeat(60) });
    await insertColumn(board, { rank: 'Z1' });
    const rows = await q<{ rank: string }>(
      db.app,
      'select rank from columns where board_id = $1 and archived_at is null order by rank',
      [board],
    );
    expect(rows.map((r) => r.rank)).toEqual(['10' + 'z'.repeat(60), 'B', 'Z1', 'a']);
  });

  it('allows the same column name in different boards, and rejects an unknown board', async () => {
    await insertColumn(await insertBoard());
    await insertColumn(await insertBoard());
    await expect(insertColumn('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('lets anson_app rename, re-rank, set WIP, archive and bump the version', async () => {
    const board = await insertBoard();
    const id = await insertColumn(board);
    await db.app.query(
      `update columns set name = 'Doing', rank = 'W', wip_limit = 4, archived_at = now(),
         version = version + 1 where id = $1`,
      [id],
    );
    await db.app.query('update columns set wip_limit = null where id = $1', [id]);
    const rows = await q(
      db.app,
      'select name, rank, wip_limit, version from columns where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ name: 'Doing', rank: 'W', wip_limit: null, version: 2 });
  });

  it.each(['id', 'board_id', 'status_group', 'created_at'])(
    'denies anson_app any UPDATE of %s (a column group is immutable)',
    async (column) => {
      const id = await insertColumn(await insertBoard());
      await denied(`update columns set ${column} = ${column} where id = $1`, [id]);
    },
  );
});

describe('invites.board_id', () => {
  it('must name a real board, and still allows no board', async () => {
    const hash = (): Buffer => randomBytes(32);
    const insert = (board: string | null, role: string | null): Promise<unknown> =>
      db.app.query(
        `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
         values ($1, $2, $3, $4, now() + interval '1 day')`,
        [hash(), aliceId, board, role],
      );
    await insert(null, null);
    await insert(await insertBoard(), 'member');
    await expect(insert('11111111-1111-4111-8111-111111111111', 'member')).rejects.toMatchObject({
      code: '23503',
    });
  });
});

describe('anson_app has no DELETE, TRUNCATE or DDL on the board tables', () => {
  it.each(BOARD_TABLES)('is denied (42501) on %s', async (table) => {
    await denied(`delete from ${table}`);
    await denied(`truncate ${table}`);
    await denied(`alter table ${table} add column probe int`);
    await denied(`alter table ${table} disable trigger all`);
    await denied(`drop table ${table}`);
    await denied(`create index probe_idx on ${table} ((1))`);
    await denied(
      `create trigger probe before insert on ${table} for each row execute function forbid_update_delete()`,
    );
  });

  it('is denied (42501) on creating tables and functions', async () => {
    await denied('create table probe_table (id int)');
    await denied(`create function probe_fn() returns int language sql as 'select 1'`);
    await denied('alter table invites drop constraint invites_board_id_fkey');
  });

  it('holds no privilege beyond the explicit grants, read from the catalog', async () => {
    const rows = await q<{ table_name: string; privilege_type: string }>(
      db.owner,
      `select table_name, privilege_type from information_schema.table_privileges
       where grantee = 'anson_app' and table_name = any($1) order by 1, 2`,
      [BOARD_TABLES],
    );
    expect(rows).toEqual(
      BOARD_TABLES.slice()
        .sort()
        .flatMap((table_name) => [
          { table_name, privilege_type: 'INSERT' },
          { table_name, privilege_type: 'SELECT' },
        ]),
    );
    const cols = await q<{ table_name: string; column_name: string }>(
      db.owner,
      `select table_name, column_name from information_schema.column_privileges
       where grantee = 'anson_app' and privilege_type = 'UPDATE' and table_name = any($1)
       order by 1, 2`,
      [BOARD_TABLES],
    );
    const byTable: Record<string, string[]> = {};
    for (const c of cols) (byTable[c.table_name] ??= []).push(c.column_name);
    expect(byTable).toEqual({
      board_members: ['added_by', 'removed_at', 'role'],
      board_state: [
        'anson_paused',
        'drafting_warmup',
        'next_item_number',
        'next_sprint_number',
        'updated_at',
      ],
      boards: [
        'archived_at',
        'autonomy_custom',
        'autonomy_mode',
        'budget_day_tokens',
        'budget_run_tokens',
        'name',
        'sprint_length_days',
        'sprint_start_dow',
        'stale_days',
        'timezone',
        'version',
        'working_days',
      ],
      columns: ['archived_at', 'name', 'rank', 'version', 'wip_limit'],
    });
  });
});

describe('the Anson user guard (extended by 0002)', () => {
  const before = async (): Promise<Record<string, unknown>> =>
    (await q(db.owner, 'select * from users where id = $1', [ANSON_ID]))[0] as Record<
      string,
      unknown
    >;

  it.each([
    ['username', "username = 'renamed'"],
    ['username by case', "username = 'ANSON'"],
    ['is_active', 'is_active = false'],
    ['role', "role = 'admin'"],
    ['kind', "kind = 'human'"],
    ['id', 'id = gen_random_uuid()'],
    ['password_hash', "password_hash = '$argon2id$x'"],
  ])('freezes %s for anson_app and for the owner', async (_label, assignment) => {
    const row = await before();
    await rejected('23001', `update users set ${assignment} where id = $1`, [ANSON_ID]);
    await expect(
      db.owner.query(`update users set ${assignment} where id = $1`, [ANSON_ID]),
    ).rejects.toMatchObject({ code: '23001' });
    expect(await before()).toEqual(row);
  });

  it('still allows harmless updates of the Anson row, and a username or active change of a human', async () => {
    await db.app.query('update users set last_seen_at = now(), updated_at = now() where id = $1', [
      ANSON_ID,
    ]);
    // Setting a frozen column to its current value is not a change.
    await db.app.query(`update users set username = 'anson', is_active = true where id = $1`, [
      ANSON_ID,
    ]);
    const id = await insertUser('dave');
    await db.app.query(`update users set username = 'dave2', is_active = false where id = $1`, [
      id,
    ]);
    await db.app.query(`update users set is_active = true where id = $1`, [id]);
    // The name 'anson' stays reserved, since the Anson row can no longer be renamed.
    await rejected('23505', `update users set username = 'Anson' where id = $1`, [id]);
    await rejected('23001', `update users set kind = 'anson', password_hash = null where id = $1`, [
      id,
    ]);
  });
});
