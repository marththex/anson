import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
const GHOST = '11111111-1111-4111-8111-111111111111';
const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');
const NEW_TABLES = [
  'items',
  'item_links',
  'comments',
  'sprints',
  'sprint_commitments',
  'sprint_capacity',
  'events',
];
const APPEND_ONLY = ['events', 'sprint_commitments'];

let db: TestDb;
let aliceId: string;
let bobId: string;

const q = <R extends object = Record<string, unknown>>(
  pool: Pool,
  text: string,
  params: unknown[] = [],
): Promise<R[]> => pool.query(text, params).then((r) => r.rows as R[]);

const denied = (sql: string, params: unknown[] = []): Promise<void> =>
  expect(db.app.query(sql, params)).rejects.toMatchObject({ code: '42501' });

/** Runs an insert as anson_app from a column map (the SQL column names). */
async function insertRow(
  table: string,
  values: Record<string, unknown>,
  pool: Pool = db.app,
): Promise<Record<string, unknown>> {
  const cols = Object.keys(values);
  const rows = await q(
    pool,
    `insert into ${table} (${cols.join(', ')})
     values (${cols.map((_c, i) => `$${i + 1}`).join(', ')}) returning *`,
    Object.values(values),
  );
  return rows[0] as Record<string, unknown>;
}

async function insertUser(username: string): Promise<string> {
  const row = await insertRow('users', {
    username,
    display_name: `Name of ${username}`,
    password_hash: ARGON,
  });
  return row.id as string;
}

let boardSeq = 0;
async function insertBoard(): Promise<string> {
  boardSeq += 1;
  const row = await insertRow('boards', {
    key: `M${boardSeq.toString().padStart(3, '0')}`,
    name: 'Board',
    timezone: 'Europe/Berlin',
    working_days: [1, 2, 3, 4, 5],
    sprint_length_days: 14,
    sprint_start_dow: 1,
    autonomy_mode: 'supervised',
    created_by: aliceId,
  });
  return row.id as string;
}

async function insertColumn(boardId: string, over: Record<string, unknown> = {}): Promise<string> {
  const row = await insertRow('columns', {
    board_id: boardId,
    name: 'To Do',
    status_group: 'todo',
    rank: 'V',
    ...over,
  });
  return row.id as string;
}

let sprintSeq = 0;
async function insertSprint(boardId: string, over: Record<string, unknown> = {}): Promise<string> {
  sprintSeq += 1;
  const row = await insertRow('sprints', {
    board_id: boardId,
    number: sprintSeq,
    name: `Sprint ${sprintSeq}`,
    start_date: '2026-12-21',
    end_date: '2027-01-01',
    ...over,
  });
  return row.id as string;
}

interface Scope {
  board: string;
  key: string;
  column: string;
  nextNumber: number;
}

/** A board with one column; items numbered by the caller (the command layer owns the counter). */
async function scope(): Promise<Scope> {
  const board = await insertBoard();
  const rows = await q<{ key: string }>(db.app, 'select key from boards where id = $1', [board]);
  return {
    board,
    key: (rows[0] as { key: string }).key,
    column: await insertColumn(board),
    nextNumber: 1,
  };
}

async function insertItem(s: Scope, over: Record<string, unknown> = {}): Promise<string> {
  const number = (over.number as number | undefined) ?? s.nextNumber;
  s.nextNumber = Math.max(s.nextNumber, number) + 1;
  const row = await insertRow('items', {
    board_id: s.board,
    number,
    key: `${s.key}-${number}`,
    type: 'story',
    title: 'An item',
    column_id: s.column,
    rank: 'V',
    created_by: aliceId,
    ...over,
  });
  return row.id as string;
}

async function insertEvent(
  board: string,
  over: Record<string, unknown> = {},
  pool: Pool = db.app,
): Promise<Record<string, unknown>> {
  return insertRow(
    'events',
    {
      board_id: board,
      entity_type: 'item',
      type: 'item.created',
      actor_type: 'user',
      actor_id: aliceId,
      command_id: '22222222-2222-4222-8222-222222222222',
      undoable: true,
      payload: { before: {}, after: {} },
      ...over,
    },
    pool,
  );
}

beforeAll(async () => {
  db = await createTestDb({ max: 3 });
  aliceId = await insertUser('alice');
  bobId = await insertUser('bob');
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('migration 0003 on top of 0002', () => {
  let fixtureDir = '';
  let admin: Pool;

  beforeAll(async () => {
    admin = createPool(db.ownerUrl, { max: 1 });
    const root = devRoot();
    await fs.mkdir(root, { recursive: true });
    fixtureDir = await fs.mkdtemp(path.join(root, 'm0003-fixtures-'));
  });

  afterAll(async () => {
    await admin?.end();
    if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it('applies to a database that holds 0002 data, records its checksum, and is a no-op twice', async () => {
    const name = `t_m0003_${randomBytes(6).toString('hex')}`;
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
    const first = ['0001_init.sql', '0002_boards.sql'];
    for (const file of first) {
      await fs.copyFile(path.join(MIGRATIONS_DIR, file), path.join(fixtureDir, file));
    }
    expect((await run()).applied).toEqual(first);

    // Data that predates 0003: a board with an audit row, a board invite and a plain invite.
    const pool = createPool(url, { max: 1 });
    try {
      const admins = await q<{ id: string }>(
        pool,
        `insert into users (username, display_name, password_hash, role)
         values ('root', 'Root', $1, 'admin') returning id`,
        [ARGON],
      );
      const rootId = (admins[0] as { id: string }).id;
      const boards = await q<{ id: string }>(
        pool,
        `insert into boards (key, name, timezone, working_days, sprint_length_days,
           sprint_start_dow, autonomy_mode, created_by)
         values ('OLD', 'Old', 'UTC', '{1,2}', 14, 1, 'supervised', $1) returning id`,
        [rootId],
      );
      const boardId = (boards[0] as { id: string }).id;
      await pool.query(
        `insert into audit_log (board_id, actor_id, action, target_type, details)
         values ($1, $2, 'board.created', 'board', '{}'::jsonb), (null, $2, 'x.y', 'user', '{}'::jsonb)`,
        [boardId, rootId],
      );
      await pool.query(
        `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
         values ($1, $2, $3, 'member', now() + interval '1 day'),
                ($4, $2, null, null, now() + interval '1 day')`,
        [randomBytes(32), rootId, boardId, randomBytes(32)],
      );

      const file3 = '0003_items_sprints_events.sql';
      await fs.copyFile(path.join(MIGRATIONS_DIR, file3), path.join(fixtureDir, file3));
      const second = await run();
      expect(second.applied).toEqual([file3]);
      expect(second.line).toBe('1 applied, 2 already applied');
      expect((await run()).applied).toEqual([]);

      const bytes = await fs.readFile(path.join(MIGRATIONS_DIR, file3));
      const checksum = createHash('sha256')
        .update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
        .digest('hex');
      const rows = await q(
        pool,
        'select version, name, checksum from schema_migrations order by 1',
      );
      expect(rows).toHaveLength(3);
      expect(rows[2]).toEqual({ version: 3, name: 'items_sprints_events', checksum });
      const tables = await q<{ table_name: string }>(
        pool,
        `select table_name from information_schema.tables
         where table_schema = 'public' and table_name = any($1)`,
        [NEW_TABLES],
      );
      expect(tables.map((t) => t.table_name).sort()).toEqual([...NEW_TABLES].sort());
      // The old rows survived the new constraints.
      expect(await q(pool, 'select 1 from audit_log')).toHaveLength(2);
      expect(await q(pool, 'select 1 from invites')).toHaveLength(2);
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('leaves 0002 as shipped and issues no DELETE or TRUNCATE', async () => {
    const old = await fs.readFile(path.join(MIGRATIONS_DIR, '0002_boards.sql'), 'utf8');
    expect(old).not.toContain('array_ndims');
    const sql = await fs.readFile(
      path.join(MIGRATIONS_DIR, '0003_items_sprints_events.sql'),
      'utf8',
    );
    expect(sql).not.toMatch(/\bdelete\s+from\b/i);
    expect(sql).not.toMatch(/\btruncate\s+(table\s+)?["\w]/i);
  });
});

describe('schema of the new tables', () => {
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
    expect(await columnsOf('items')).toEqual({
      id: 'uuid',
      board_id: 'uuid',
      number: 'integer',
      key: 'text',
      type: 'text',
      title: 'text',
      description: 'text',
      criteria: 'jsonb',
      points: 'numeric?',
      priority: 'text',
      assignee_id: 'uuid?',
      labels: 'ARRAY',
      sprint_id: 'uuid?',
      parent_id: 'uuid?',
      column_id: 'uuid',
      rank: 'text',
      blocked_reason: 'text?',
      done_at: 'timestamp with time zone?',
      source_retro_id: 'uuid?',
      last_anson_event_id: 'bigint?',
      created_by: 'uuid',
      created_at: 'timestamp with time zone',
      updated_at: 'timestamp with time zone',
      archived_at: 'timestamp with time zone?',
      version: 'integer',
      search: 'tsvector?',
    });
    expect(await columnsOf('item_links')).toEqual({
      id: 'uuid',
      board_id: 'uuid',
      from_item_id: 'uuid',
      to_item_id: 'uuid',
      type: 'text',
      created_by: 'uuid',
      created_at: 'timestamp with time zone',
      removed_at: 'timestamp with time zone?',
    });
    expect(await columnsOf('comments')).toEqual({
      id: 'uuid',
      board_id: 'uuid',
      item_id: 'uuid',
      author_id: 'uuid',
      body: 'text',
      created_at: 'timestamp with time zone',
      edited_at: 'timestamp with time zone?',
      archived_at: 'timestamp with time zone?',
      version: 'integer',
    });
    expect(await columnsOf('sprints')).toEqual({
      id: 'uuid',
      board_id: 'uuid',
      number: 'integer',
      name: 'text',
      goal: 'text',
      state: 'text',
      start_date: 'date',
      end_date: 'date',
      started_at: 'timestamp with time zone?',
      completed_at: 'timestamp with time zone?',
      committed_points: 'numeric?',
      committed_item_count: 'integer?',
      completed_points: 'numeric?',
      completed_item_count: 'integer?',
      notes: 'text',
      start_no: 'integer',
      created_at: 'timestamp with time zone',
      archived_at: 'timestamp with time zone?',
      version: 'integer',
    });
    expect(await columnsOf('sprint_commitments')).toEqual({
      board_id: 'uuid',
      sprint_id: 'uuid',
      start_no: 'integer',
      item_id: 'uuid',
      points: 'numeric?',
      created_at: 'timestamp with time zone',
    });
    expect(await columnsOf('sprint_capacity')).toEqual({
      board_id: 'uuid',
      sprint_id: 'uuid',
      user_id: 'uuid',
      days_off: 'numeric',
      focus_factor: 'numeric',
      created_at: 'timestamp with time zone',
      updated_at: 'timestamp with time zone',
    });
    expect(await columnsOf('events')).toEqual({
      id: 'bigint',
      board_id: 'uuid',
      occurred_at: 'timestamp with time zone',
      entity_type: 'text',
      entity_id: 'uuid?',
      item_id: 'uuid?',
      sprint_id: 'uuid?',
      entity_version: 'integer?',
      type: 'text',
      actor_type: 'text',
      actor_id: 'uuid?',
      approved_by: 'uuid?',
      trigger_type: 'text?',
      trigger_ref: 'text?',
      reason: 'text?',
      run_id: 'uuid?',
      command_id: 'uuid',
      undo_of: 'bigint?',
      undoable: 'boolean',
      payload: 'jsonb',
    });
  });

  it('puts ranks on the C collation, makes events.id an identity and search a generated column', async () => {
    const rank = await q<{ collation_name: string }>(
      db.owner,
      `select collation_name from information_schema.columns
       where table_name = 'items' and column_name = 'rank'`,
    );
    expect(rank[0]?.collation_name).toBe('C');
    const ident = await q<{ is_identity: string; identity_generation: string }>(
      db.owner,
      `select is_identity, identity_generation from information_schema.columns
       where table_name = 'events' and column_name = 'id'`,
    );
    expect(ident[0]).toEqual({ is_identity: 'YES', identity_generation: 'ALWAYS' });
    const search = await q<{ is_generated: string; generation_expression: string }>(
      db.owner,
      `select is_generated, generation_expression from information_schema.columns
       where table_name = 'items' and column_name = 'search'`,
    );
    expect(search[0]?.is_generated).toBe('ALWAYS');
    expect(search[0]?.generation_expression).toMatch(/to_tsvector\('english'/);
  });

  it('has the keys, composite foreign keys and indexes of design 3.2', async () => {
    const keys = await q<{ def: string }>(
      db.owner,
      `select conrelid::regclass::text || ' ' || pg_get_constraintdef(oid) as def
       from pg_constraint
       where contype in ('p', 'u') and conrelid::regclass::text = any($1) order by 1`,
      [NEW_TABLES],
    );
    expect(keys.map((r) => r.def)).toEqual([
      'comments PRIMARY KEY (id)',
      'comments UNIQUE (board_id, id)',
      'events PRIMARY KEY (id)',
      'events UNIQUE (board_id, id)',
      'item_links PRIMARY KEY (id)',
      'item_links UNIQUE (board_id, id)',
      'items PRIMARY KEY (id)',
      'items UNIQUE (board_id, id)',
      'items UNIQUE (board_id, key)',
      'items UNIQUE (board_id, number)',
      'sprint_capacity PRIMARY KEY (sprint_id, user_id)',
      'sprint_commitments PRIMARY KEY (sprint_id, start_no, item_id)',
      'sprints PRIMARY KEY (id)',
      'sprints UNIQUE (board_id, id)',
      'sprints UNIQUE (board_id, number)',
    ]);
    const fks = await q<{ def: string }>(
      db.owner,
      `select conrelid::regclass::text || ' ' || pg_get_constraintdef(oid) as def
       from pg_constraint
       where contype = 'f' and conrelid::regclass::text = any($1) and array_length(conkey, 1) = 2
       order by 1`,
      [NEW_TABLES],
    );
    expect(fks.map((r) => r.def)).toEqual([
      'comments FOREIGN KEY (board_id, item_id) REFERENCES items(board_id, id)',
      'events FOREIGN KEY (board_id, item_id) REFERENCES items(board_id, id)',
      // Added by 0007 (P3-20), when the run writer made anson_runs the owner of run ids.
      'events FOREIGN KEY (board_id, run_id) REFERENCES anson_runs(board_id, id)',
      'events FOREIGN KEY (board_id, sprint_id) REFERENCES sprints(board_id, id)',
      'events FOREIGN KEY (board_id, undo_of) REFERENCES events(board_id, id)',
      'item_links FOREIGN KEY (board_id, from_item_id) REFERENCES items(board_id, id)',
      'item_links FOREIGN KEY (board_id, to_item_id) REFERENCES items(board_id, id)',
      'items FOREIGN KEY (board_id, column_id) REFERENCES columns(board_id, id)',
      'items FOREIGN KEY (board_id, last_anson_event_id) REFERENCES events(board_id, id)',
      'items FOREIGN KEY (board_id, parent_id) REFERENCES items(board_id, id)',
      'items FOREIGN KEY (board_id, sprint_id) REFERENCES sprints(board_id, id)',
      'sprint_capacity FOREIGN KEY (board_id, sprint_id) REFERENCES sprints(board_id, id)',
      'sprint_commitments FOREIGN KEY (board_id, item_id) REFERENCES items(board_id, id)',
      'sprint_commitments FOREIGN KEY (board_id, sprint_id) REFERENCES sprints(board_id, id)',
    ]);
    const idx = await q<{ indexname: string; indexdef: string }>(
      db.owner,
      `select indexname, indexdef from pg_indexes
       where schemaname = 'public' and tablename = any($1)`,
      [NEW_TABLES],
    );
    const has = (name: string, fragment: string): void => {
      const found = idx.find((i) => i.indexname === name);
      expect(found?.indexdef).toContain(fragment);
    };
    has('items_search_idx', 'USING gin (search)');
    has('items_board_key_lower_idx', '(board_id, lower(key) text_pattern_ops)');
    has('items_board_scope_idx', '(board_id, sprint_id, column_id, rank, id)');
    has('items_board_backlog_idx', '(board_id, rank, id) WHERE (archived_at IS NULL)');
    has('items_board_parent_idx', '(board_id, parent_id)');
    has('items_board_assignee_idx', '(board_id, assignee_id)');
    has(
      'sprints_one_active_idx',
      "UNIQUE INDEX sprints_one_active_idx ON public.sprints USING btree (board_id) WHERE (state = 'active'::text)",
    );
    has(
      'item_links_active_key',
      '(board_id, from_item_id, to_item_id, type) WHERE (removed_at IS NULL)',
    );
    has('item_links_board_to_idx', '(board_id, to_item_id)');
    has('comments_board_item_idx', '(board_id, item_id, created_at)');
    has('events_board_item_idx', '(board_id, item_id, id)');
    has('events_board_type_idx', '(board_id, type, id)');
    // events_run_idx (run_id) was dropped by 0007 for events_board_run_idx (board_id, run_id, id).
    expect(idx.find((i) => i.indexname === 'events_run_idx')).toBeUndefined();
    has('events_command_idx', '(command_id)');
    has('events_board_occurred_idx', '(board_id, occurred_at)');
    // (board, id) is served by the unique constraint events_board_id_id_key.
    has('events_board_id_id_key', '(board_id, id)');
  });
});

describe('sprints', () => {
  it('stores a sprint with the design defaults', async () => {
    const board = await insertBoard();
    const id = await insertSprint(board);
    const rows = await q(db.app, 'select * from sprints where id = $1', [id]);
    expect(rows[0]).toMatchObject({
      board_id: board,
      goal: '',
      state: 'planned',
      notes: '',
      start_no: 0,
      version: 1,
      started_at: null,
      completed_at: null,
      committed_points: null,
      committed_item_count: null,
      completed_points: null,
      completed_item_count: null,
    });
  });

  it('rejects a second active sprint on a board, and allows one per board', async () => {
    const board = await insertBoard();
    const first = await insertSprint(board, { state: 'active', started_at: new Date() });
    await expect(
      insertSprint(board, { state: 'active', started_at: new Date() }),
    ).rejects.toMatchObject({ code: '23505', constraint: 'sprints_one_active_idx' });
    // A planned or completed sprint beside the active one is fine, and so is another board.
    await insertSprint(board);
    await insertSprint(board, { state: 'completed', completed_at: new Date() });
    await insertSprint(await insertBoard(), { state: 'active', started_at: new Date() });
    // Completing the first frees the slot; starting a second sprint then works.
    await db.app.query(
      `update sprints set state = 'completed', completed_at = now(), version = version + 1
       where id = $1`,
      [first],
    );
    await insertSprint(board, { state: 'active', started_at: new Date() });
    // Updating a planned sprint to active collides too.
    const planned = await insertSprint(board);
    await expect(
      db.app.query(`update sprints set state = 'active', started_at = now() where id = $1`, [
        planned,
      ]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'sprints_one_active_idx' });
  });

  it('keeps numbers unique per board', async () => {
    const a = await insertBoard();
    const b = await insertBoard();
    await insertSprint(a, { number: 1 });
    await expect(insertSprint(a, { number: 1 })).rejects.toMatchObject({ code: '23505' });
    await insertSprint(b, { number: 1 });
  });

  it.each([
    ['number 0', { number: 0 }],
    ['empty name', { name: '' }],
    ['name over 100', { name: 'x'.repeat(101) }],
    ['goal over 300', { goal: 'x'.repeat(301) }],
    ['unknown state', { state: 'paused' }],
    ['end before start', { start_date: '2026-12-21', end_date: '2026-12-20' }],
    ['completed without completed_at', { state: 'completed' }],
    ['completed_at while planned', { completed_at: new Date() }],
    ['negative committed points', { committed_points: -1 }],
    ['negative committed count', { committed_item_count: -1 }],
    ['negative completed points', { completed_points: -0.5 }],
    ['negative completed count', { completed_item_count: -1 }],
    ['notes over 20000', { notes: 'x'.repeat(20001) }],
    ['negative start_no', { start_no: -1 }],
    ['version 0', { version: 0 }],
  ])('rejects %s', async (_label, over) => {
    const board = await insertBoard();
    await expect(insertSprint(board, over)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the boundary values', async () => {
    const board = await insertBoard();
    await insertSprint(board, {
      name: 'x'.repeat(100),
      goal: 'x'.repeat(300),
      notes: 'x'.repeat(20000),
      start_date: '2026-12-21',
      end_date: '2026-12-21',
      state: 'completed',
      completed_at: new Date(),
      committed_points: 0,
      committed_item_count: 0,
      completed_points: 12.5,
      completed_item_count: 4,
    });
  });

  it('rejects an unknown board', async () => {
    await expect(insertSprint(GHOST)).rejects.toMatchObject({ code: '23503' });
  });

  it('lets anson_app archive and unarchive a planned sprint, which keeps its number', async () => {
    const board = await insertBoard();
    const id = await insertSprint(board, { number: 7 });
    await db.app.query(
      'update sprints set archived_at = now(), version = version + 1 where id = $1',
      [id],
    );
    const archived = await q(db.app, 'select archived_at, number from sprints where id = $1', [id]);
    expect(archived[0]?.archived_at).toBeInstanceOf(Date);
    // The number stays taken, so it is never reused.
    await expect(insertSprint(board, { number: 7 })).rejects.toMatchObject({ code: '23505' });
    await db.app.query(
      'update sprints set archived_at = null, version = version + 1 where id = $1',
      [id],
    );
    expect((await q(db.app, 'select archived_at from sprints where id = $1', [id]))[0]).toEqual({
      archived_at: null,
    });
  });

  it('rejects archiving an active or completed sprint, on insert and on update', async () => {
    const board = await insertBoard();
    const active = await insertSprint(board, { state: 'active', started_at: new Date() });
    const completed = await insertSprint(board, { state: 'completed', completed_at: new Date() });
    for (const id of [active, completed]) {
      await expect(
        db.app.query('update sprints set archived_at = now() where id = $1', [id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'sprints_archived_planned_check' });
    }
    await expect(
      insertSprint(board, { state: 'active', archived_at: new Date() }),
    ).rejects.toMatchObject({
      code: '23514',
    });
    // A planned sprint that is archived cannot be started without un-archiving it first.
    const planned = await insertSprint(board, { archived_at: new Date() });
    await expect(
      db.app.query(`update sprints set state = 'active', started_at = now() where id = $1`, [
        planned,
      ]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'sprints_archived_planned_check' });
  });

  it('lets anson_app change the mutable columns only', async () => {
    const board = await insertBoard();
    const id = await insertSprint(board);
    await db.app.query(
      `update sprints set name = 'New', goal = 'g', state = 'active', start_date = '2026-12-22',
         end_date = '2026-12-30', started_at = now(), completed_at = null, committed_points = 8,
         committed_item_count = 3, completed_points = 5, completed_item_count = 2, notes = 'n',
         start_no = start_no + 1, version = version + 1 where id = $1`,
      [id],
    );
    const rows = await q(db.app, 'select name, start_no, version from sprints where id = $1', [id]);
    expect(rows[0]).toEqual({ name: 'New', start_no: 1, version: 2 });
    for (const column of ['id', 'board_id', 'number', 'created_at']) {
      await denied(`update sprints set ${column} = ${column} where id = $1`, [id]);
    }
  });
});

describe('items', () => {
  it('stores an item with the design defaults', async () => {
    const s = await scope();
    const id = await insertItem(s);
    const rows = await q(db.app, 'select * from items where id = $1', [id]);
    expect(rows[0]).toMatchObject({
      board_id: s.board,
      number: 1,
      key: `${s.key}-1`,
      description: '',
      criteria: [],
      points: null,
      priority: 'medium',
      assignee_id: null,
      labels: [],
      sprint_id: null,
      parent_id: null,
      blocked_reason: null,
      done_at: null,
      source_retro_id: null,
      last_anson_event_id: null,
      archived_at: null,
      version: 1,
    });
  });

  it('rejects a duplicate item number or key on a board, and allows them on another', async () => {
    const s = await scope();
    await insertItem(s, { number: 1 });
    await expect(insertItem(s, { number: 1, key: `${s.key}-1` })).rejects.toMatchObject({
      code: '23505',
      constraint: 'items_board_id_number_key',
    });
    // Same key under a different number is refused by the key/number CHECK, so force the key
    // clash through the unique index with a matching number on a second row.
    await expect(
      insertRow('items', {
        board_id: s.board,
        number: 2,
        key: `${s.key}-1`,
        type: 'story',
        title: 't',
        column_id: s.column,
        rank: 'V',
        created_by: aliceId,
      }),
    ).rejects.toMatchObject({ code: '23514' });
    const other = await scope();
    await insertItem(other, { number: 1 });
  });

  it.each([
    ['unknown type', { type: 'saga' }],
    ['empty title', { title: '' }],
    ['title over 200', { title: 'x'.repeat(201) }],
    ['description over 20000', { description: 'x'.repeat(20001) }],
    ['criteria not an array', { criteria: '{}' }],
    [
      '31 criteria',
      { criteria: JSON.stringify(Array.from({ length: 31 }, () => ({ text: 'a' }))) },
    ],
    ['points 4', { points: 4 }],
    ['points 41', { points: 41 }],
    ['negative points', { points: -1 }],
    ['unknown priority', { priority: 'urgent' }],
    ['11 labels', { labels: Array.from({ length: 11 }, (_v, i) => `l${i}`) }],
    ['empty label', { labels: [''] }],
    ['label with a space', { labels: ['a b'] }],
    ['label over 30', { labels: ['x'.repeat(31)] }],
    ['null label', { labels: ['a', null] }],
    ['label with a newline', { labels: ['a\n'] }],
    ['two-dimensional labels', { labels: '{{a,b},{c,d}}' }],
    ['empty blocked reason', { blocked_reason: '' }],
    ['whitespace blocked reason', { blocked_reason: '   ' }],
    ['untrimmed blocked reason', { blocked_reason: ' waiting' }],
    ['trailing newline blocked reason', { blocked_reason: 'waiting\n' }],
    ['blocked reason over 500', { blocked_reason: 'x'.repeat(501) }],
    ['empty rank', { rank: '' }],
    ['rank ending in 0', { rank: 'V0' }],
    ['rank with a symbol', { rank: 'V-' }],
    ['rank with a newline', { rank: 'V\n' }],
    ['version 0', { version: 0 }],
    ['number 0', { number: 0, key: 'X-0' }],
    ['lower-case key', { number: 1, key: 'abc-1' }],
    ['key without a number', { number: 1, key: 'ABC-' }],
    ['key with leading zero', { number: 1, key: 'ABC-01' }],
    ['key that does not match the number', { number: 5, key: 'ABC-6' }],
  ])('rejects %s', async (_label, over) => {
    const s = await scope();
    await expect(insertItem(s, over)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the boundary values', async () => {
    const s = await scope();
    const labels = Array.from({ length: 10 }, (_v, i) => `a_.:-${i}`.padEnd(30, 'z').slice(0, 30));
    const criteria = Array.from({ length: 30 }, (_v, i) => ({
      id: GHOST,
      text: `c${i}`,
      done: false,
    }));
    for (const points of [0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40, null]) {
      await insertItem(s, { points });
    }
    await insertItem(s, {
      title: 'x'.repeat(200),
      description: 'x'.repeat(20000),
      labels,
      criteria: JSON.stringify(criteria),
      blocked_reason: 'x'.repeat(500),
      priority: 'lowest',
      type: 'epic',
      rank: '10' + 'z'.repeat(60),
    });
    await insertItem(s, { blocked_reason: 'a b', labels: [] });
  });

  it('requires a real board, column, creator and assignee', async () => {
    const s = await scope();
    await expect(insertItem(s, { board_id: GHOST })).rejects.toMatchObject({ code: '23503' });
    await expect(insertItem(s, { column_id: GHOST })).rejects.toMatchObject({ code: '23503' });
    await expect(insertItem(s, { created_by: GHOST })).rejects.toMatchObject({ code: '23503' });
    await expect(insertItem(s, { assignee_id: GHOST })).rejects.toMatchObject({ code: '23503' });
    await insertItem(s, { assignee_id: bobId });
  });

  it('rejects references to another board through the composite foreign keys', async () => {
    const a = await scope();
    const b = await scope();
    const sprintB = await insertSprint(b.board);
    const parentB = await insertItem(b);
    await expect(insertItem(a, { column_id: b.column })).rejects.toMatchObject({ code: '23503' });
    await expect(insertItem(a, { sprint_id: sprintB })).rejects.toMatchObject({ code: '23503' });
    await expect(insertItem(a, { parent_id: parentB })).rejects.toMatchObject({ code: '23503' });
    // The same references on the item's own board are fine.
    const sprintA = await insertSprint(a.board);
    const parentA = await insertItem(a);
    await insertItem(a, { sprint_id: sprintA, parent_id: parentA });
    // An update cannot repoint an item across boards either.
    const item = await insertItem(a);
    await expect(
      db.app.query('update items set column_id = $1 where id = $2', [b.column, item]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db.app.query('update items set sprint_id = $1 where id = $2', [sprintB, item]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db.app.query('update items set parent_id = $1 where id = $2', [parentB, item]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('refuses an item that is its own parent', async () => {
    const s = await scope();
    const id = await insertItem(s);
    await expect(
      db.app.query('update items set parent_id = id where id = $1', [id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'items_parent_not_self_check' });
  });

  it('orders ranks by code point and keeps the generated search column in step', async () => {
    const s = await scope();
    for (const rank of ['a', 'B', 'Z1', '11']) await insertItem(s, { rank });
    const rows = await q<{ rank: string }>(
      db.app,
      'select rank from items where board_id = $1 order by rank',
      [s.board],
    );
    expect(rows.map((r) => r.rank)).toEqual(['11', 'B', 'Z1', 'a']);

    const id = await insertItem(s, { title: 'Quarterly invoices', description: 'export to csv' });
    const find = async (term: string): Promise<string[]> =>
      (
        await q<{ id: string }>(
          db.app,
          `select id from items where board_id = $1 and search @@ plainto_tsquery('english', $2)`,
          [s.board, term],
        )
      ).map((r) => r.id);
    expect(await find('invoice')).toEqual([id]); // stemmed
    expect(await find('csv')).toEqual([id]);
    expect(await find('payroll')).toEqual([]);
    await db.app.query(
      `update items set title = 'Payroll run', version = version + 1 where id = $1`,
      [id],
    );
    expect(await find('payroll')).toEqual([id]);
    expect(await find('invoice')).toEqual([]);
    // Writing the generated column is refused.
    await expect(
      db.app.query('update items set search = null where id = $1', [id]),
    ).rejects.toMatchObject({ code: '428C9' });
  });

  it('lets anson_app change the mutable columns', async () => {
    const s = await scope();
    const id = await insertItem(s);
    const sprint = await insertSprint(s.board);
    const parent = await insertItem(s);
    const done = await insertColumn(s.board, { name: 'Done', status_group: 'done', rank: 'W' });
    const event = (
      await insertEvent(s.board, { item_id: id, actor_type: 'anson', actor_id: ANSON_ID })
    ).id as string;
    await db.app.query(
      `update items set title = 'T', description = 'D', criteria = '[{"text":"a"}]', points = 5,
         priority = 'high', assignee_id = $2, labels = '{x}', sprint_id = $3, parent_id = $4,
         column_id = $5, rank = 'X', blocked_reason = 'why', done_at = now(),
         last_anson_event_id = $6, updated_at = now(), archived_at = now(), version = version + 1
       where id = $1`,
      [id, bobId, sprint, parent, done, event],
    );
    const rows = await q(
      db.app,
      'select title, rank, version, last_anson_event_id from items where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ title: 'T', rank: 'X', version: 2, last_anson_event_id: event });
  });

  it('updates exactly one row when only the rank changes (item.rank, rebalance)', async () => {
    const s = await scope();
    const ids: string[] = [];
    for (const rank of ['a', 'b', 'c']) ids.push(await insertItem(s, { rank }));
    const res = await db.app.query('update items set rank = $1 where id = $2', ['bb', ids[1]]);
    expect(res.rowCount).toBe(1);
    const res2 = await db.app.query(
      `update items set rank = 'r' || number::text where board_id = $1`,
      [s.board],
    );
    expect(res2.rowCount).toBe(3);
  });

  it.each([
    'id',
    'board_id',
    'number',
    'key',
    'type',
    'created_by',
    'created_at',
    'source_retro_id',
  ])('denies anson_app any UPDATE of %s', async (column) => {
    const id = await insertItem(await scope());
    await denied(`update items set ${column} = ${column} where id = $1`, [id]);
  });
});

describe('item_links', () => {
  it('links two items of a board, once while active, and allows a re-link after removal', async () => {
    const s = await scope();
    const a = await insertItem(s);
    const b = await insertItem(s);
    const link = {
      board_id: s.board,
      from_item_id: a,
      to_item_id: b,
      type: 'blocks',
      created_by: aliceId,
    };
    const first = await insertRow('item_links', link);
    expect(first).toMatchObject({ removed_at: null });
    await expect(insertRow('item_links', link)).rejects.toMatchObject({ code: '23505' });
    // A different type or direction is a different link.
    await insertRow('item_links', { ...link, type: 'relates' });
    await insertRow('item_links', { ...link, from_item_id: b, to_item_id: a });
    await db.app.query('update item_links set removed_at = now() where id = $1', [first.id]);
    await insertRow('item_links', link);
  });

  it('rejects self links, unknown types and cross-board ends', async () => {
    const a = await scope();
    const b = await scope();
    const itemA = await insertItem(a);
    const itemA2 = await insertItem(a);
    const itemB = await insertItem(b);
    const base = { board_id: a.board, created_by: aliceId, type: 'blocks' };
    await expect(
      insertRow('item_links', { ...base, from_item_id: itemA, to_item_id: itemA }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertRow('item_links', { ...base, type: 'causes', from_item_id: itemA, to_item_id: itemA2 }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertRow('item_links', { ...base, from_item_id: itemA, to_item_id: itemB }),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      insertRow('item_links', { ...base, from_item_id: itemB, to_item_id: itemA }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('lets anson_app change removed_at only', async () => {
    const s = await scope();
    const row = await insertRow('item_links', {
      board_id: s.board,
      from_item_id: await insertItem(s),
      to_item_id: await insertItem(s),
      type: 'relates',
      created_by: aliceId,
    });
    await db.app.query('update item_links set removed_at = now() where id = $1', [row.id]);
    for (const column of ['id', 'board_id', 'from_item_id', 'to_item_id', 'type', 'created_by']) {
      await denied(`update item_links set ${column} = ${column} where id = $1`, [row.id]);
    }
  });
});

describe('comments', () => {
  it('stores a comment and keeps its bounds', async () => {
    const s = await scope();
    const item = await insertItem(s);
    const add = (over: Record<string, unknown> = {}) =>
      insertRow('comments', {
        board_id: s.board,
        item_id: item,
        author_id: bobId,
        body: 'hi',
        ...over,
      });
    expect(await add()).toMatchObject({ edited_at: null, archived_at: null, version: 1 });
    await add({ body: 'x'.repeat(5000) });
    await expect(add({ body: '' })).rejects.toMatchObject({ code: '23514' });
    await expect(add({ body: 'x'.repeat(5001) })).rejects.toMatchObject({ code: '23514' });
    await expect(add({ version: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(add({ author_id: GHOST })).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects a comment on an item of another board', async () => {
    const a = await scope();
    const b = await scope();
    const itemB = await insertItem(b);
    await expect(
      insertRow('comments', { board_id: a.board, item_id: itemB, author_id: bobId, body: 'x' }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('lets anson_app edit and archive, but not move or re-author', async () => {
    const s = await scope();
    const row = await insertRow('comments', {
      board_id: s.board,
      item_id: await insertItem(s),
      author_id: bobId,
      body: 'v1',
    });
    await db.app.query(
      `update comments set body = 'v2', edited_at = now(), archived_at = now(), version = version + 1
       where id = $1`,
      [row.id],
    );
    for (const column of ['id', 'board_id', 'item_id', 'author_id', 'created_at']) {
      await denied(`update comments set ${column} = ${column} where id = $1`, [row.id]);
    }
  });
});

describe('sprint_commitments', () => {
  it('records commitments per start_no and rejects a duplicate item in one set', async () => {
    const s = await scope();
    const sprint = await insertSprint(s.board);
    const item = await insertItem(s);
    const row = { board_id: s.board, sprint_id: sprint, item_id: item, points: 3 };
    await insertRow('sprint_commitments', { ...row, start_no: 1 });
    await expect(insertRow('sprint_commitments', { ...row, start_no: 1 })).rejects.toMatchObject({
      code: '23505',
    });
    // A restart writes a new set under start_no + 1.
    await insertRow('sprint_commitments', { ...row, start_no: 2, points: null });
    const rows = await q<{ start_no: number }>(
      db.app,
      'select start_no from sprint_commitments where sprint_id = $1 order by 1',
      [sprint],
    );
    expect(rows.map((r) => r.start_no)).toEqual([1, 2]);
    await expect(
      insertRow('sprint_commitments', { ...row, start_no: 3, points: 4 }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(insertRow('sprint_commitments', { ...row, start_no: -1 })).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('rejects another board’s sprint or item', async () => {
    const a = await scope();
    const b = await scope();
    const sprintA = await insertSprint(a.board);
    const itemA = await insertItem(a);
    const sprintB = await insertSprint(b.board);
    const itemB = await insertItem(b);
    await expect(
      insertRow('sprint_commitments', {
        board_id: a.board,
        sprint_id: sprintB,
        start_no: 1,
        item_id: itemA,
      }),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      insertRow('sprint_commitments', {
        board_id: a.board,
        sprint_id: sprintA,
        start_no: 1,
        item_id: itemB,
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

describe('sprint_capacity', () => {
  it('has defaults, one row per person and sprint, and bounds', async () => {
    const s = await scope();
    const sprint = await insertSprint(s.board);
    const add = (over: Record<string, unknown> = {}) =>
      insertRow('sprint_capacity', {
        board_id: s.board,
        sprint_id: sprint,
        user_id: aliceId,
        ...over,
      });
    const row = await add();
    expect(Number(row.days_off)).toBe(0);
    expect(Number(row.focus_factor)).toBe(0.8);
    await expect(add()).rejects.toMatchObject({ code: '23505' });
    await add({ user_id: bobId, days_off: 31, focus_factor: 1 });
    const third = await insertUser('carol');
    await add({ user_id: third, days_off: 0.5, focus_factor: 0.1 });
    const bad = await insertUser('dave');
    for (const over of [
      { days_off: -0.5 },
      { days_off: 31.5 },
      { days_off: 0.3 },
      { focus_factor: 0.09 },
      { focus_factor: 1.01 },
      { focus_factor: 0 },
    ]) {
      await expect(add({ user_id: bad, ...over })).rejects.toMatchObject({ code: '23514' });
    }
    await expect(add({ user_id: GHOST })).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects another board’s sprint and lets anson_app change the values only', async () => {
    const a = await scope();
    const b = await scope();
    const sprintB = await insertSprint(b.board);
    await expect(
      insertRow('sprint_capacity', { board_id: a.board, sprint_id: sprintB, user_id: aliceId }),
    ).rejects.toMatchObject({ code: '23503' });
    const sprintA = await insertSprint(a.board);
    await insertRow('sprint_capacity', { board_id: a.board, sprint_id: sprintA, user_id: aliceId });
    await db.app.query(
      `update sprint_capacity set days_off = 2.5, focus_factor = 0.65, updated_at = now()
       where sprint_id = $1`,
      [sprintA],
    );
    for (const column of ['board_id', 'sprint_id', 'user_id', 'created_at']) {
      await denied(`update sprint_capacity set ${column} = ${column} where sprint_id = $1`, [
        sprintA,
      ]);
    }
  });
});

describe('events', () => {
  it('stores an event with an identity id, in commit order', async () => {
    const s = await scope();
    const item = await insertItem(s);
    const sprint = await insertSprint(s.board);
    // Since 0007 a run id names a run of the same board.
    const run = randomUUID();
    await db.owner.query(
      `insert into anson_runs (id, board_id, trigger_type, trigger_ref, task, tier)
       values ($1, $2, 'request', 'ref', 'chat', 'planner')`,
      [run, s.board],
    );
    const one = await insertEvent(s.board, {
      item_id: item,
      sprint_id: sprint,
      entity_id: item,
      entity_version: 1,
      trigger_type: 'request',
      trigger_ref: 'ref',
      reason: 'x'.repeat(200),
      approved_by: bobId,
      run_id: run,
    });
    const two = await insertEvent(s.board, { actor_type: 'system', actor_id: null });
    expect(Number(two.id)).toBeGreaterThan(Number(one.id));
    expect(one).toMatchObject({
      undo_of: null,
      undoable: true,
      payload: { before: {}, after: {} },
    });
    await expect(insertEvent(s.board, { id: 5 })).rejects.toMatchObject({ code: '428C9' }); // cannot insert into a GENERATED ALWAYS identity
  });

  it.each([
    ['unknown entity type', { entity_type: 'widget' }],
    ['empty type', { type: '' }],
    ['type over 64', { type: 'x'.repeat(65) }],
    ['unknown actor type', { actor_type: 'robot' }],
    ['user event without an actor', { actor_type: 'user', actor_id: null }],
    ['anson event without an actor', { actor_type: 'anson', actor_id: null }],
    ['unknown trigger type', { trigger_type: 'cron' }],
    ['reason over 200', { reason: 'x'.repeat(201) }],
    ['entity version 0', { entity_version: 0 }],
    ['payload not an object', { payload: '[]' }],
  ])('rejects %s', async (_label, over) => {
    const s = await scope();
    await expect(insertEvent(s.board, over)).rejects.toMatchObject({ code: '23514' });
  });

  it('requires a board, a command id, undoable and a payload', async () => {
    const s = await scope();
    await expect(insertEvent(GHOST)).rejects.toMatchObject({ code: '23503' });
    for (const column of [
      'command_id',
      'undoable',
      'payload',
      'type',
      'entity_type',
      'actor_type',
    ]) {
      await expect(insertEvent(s.board, { [column]: null })).rejects.toMatchObject({
        code: '23502',
      });
    }
    await expect(insertEvent(s.board, { actor_id: GHOST })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insertEvent(s.board, { approved_by: GHOST })).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('keeps item and sprint references on the event’s own board', async () => {
    const a = await scope();
    const b = await scope();
    await expect(insertEvent(a.board, { item_id: await insertItem(b) })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(
      insertEvent(a.board, { sprint_id: await insertSprint(b.board) }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('records undo_of on the same board only, and lets several events undo one', async () => {
    const a = await scope();
    const b = await scope();
    const original = await insertEvent(a.board);
    await insertEvent(a.board, { type: 'item.archived', undo_of: original.id });
    await insertEvent(a.board, { type: 'item.archived', undo_of: original.id });
    await expect(insertEvent(b.board, { undo_of: original.id })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insertEvent(a.board, { undo_of: 999999999 })).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('points items.last_anson_event_id at an event of the same board only', async () => {
    const a = await scope();
    const b = await scope();
    const eventB = (await insertEvent(b.board)).id;
    await expect(insertItem(a, { last_anson_event_id: eventB })).rejects.toMatchObject({
      code: '23503',
    });
    const eventA = (await insertEvent(a.board)).id;
    await insertItem(a, { last_anson_event_id: eventA });
  });

  it('rejects UPDATE and DELETE for the owner role and for anson_app', async () => {
    const s = await scope();
    const event = await insertEvent(s.board);
    // The trigger holds even for the table owner (restrict_violation, 23001).
    await expect(
      db.owner.query(`update events set type = 'x' where id = $1`, [event.id]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query('delete from events where id = $1', [event.id]),
    ).rejects.toMatchObject({
      code: '23001',
    });
    await denied(`update events set type = 'x' where id = $1`, [event.id]);
    await denied('delete from events where id = $1', [event.id]);
    await denied('truncate events');
    expect(await q(db.app, 'select 1 from events where id = $1', [event.id])).toHaveLength(1);
  });
});

describe('append-only commitments', () => {
  it('rejects UPDATE and DELETE for the owner role and for anson_app', async () => {
    const s = await scope();
    const sprint = await insertSprint(s.board);
    const item = await insertItem(s);
    await insertRow('sprint_commitments', {
      board_id: s.board,
      sprint_id: sprint,
      start_no: 1,
      item_id: item,
      points: 1,
    });
    await expect(
      db.owner.query('update sprint_commitments set points = 2 where sprint_id = $1', [sprint]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query('delete from sprint_commitments where sprint_id = $1', [sprint]),
    ).rejects.toMatchObject({ code: '23001' });
    await denied('update sprint_commitments set points = 2 where sprint_id = $1', [sprint]);
    await denied('delete from sprint_commitments where sprint_id = $1', [sprint]);
  });
});

describe('grants of the new tables, read from the catalog', () => {
  it('gives append-only tables SELECT and INSERT only, and every other table SELECT and INSERT plus per-column UPDATE', async () => {
    const rows = await q<{ table_name: string; privilege_type: string }>(
      db.owner,
      `select table_name, privilege_type from information_schema.table_privileges
       where grantee = 'anson_app' and table_name = any($1) order by 1, 2`,
      [NEW_TABLES],
    );
    expect(rows).toEqual(
      NEW_TABLES.slice()
        .sort()
        .flatMap((table_name) => [
          { table_name, privilege_type: 'INSERT' },
          { table_name, privilege_type: 'SELECT' },
        ]),
    );
    const updatable = await q<{ table_name: string }>(
      db.owner,
      `select distinct table_name from information_schema.column_privileges
       where grantee = 'anson_app' and privilege_type = 'UPDATE' and table_name = any($1)
       order by 1`,
      [NEW_TABLES],
    );
    expect(updatable.map((r) => r.table_name)).toEqual(
      NEW_TABLES.filter((t) => !APPEND_ONLY.includes(t)).sort(),
    );
  });

  it('carries the forbid_update_delete trigger on the append-only tables', async () => {
    const rows = await q<{ relname: string }>(
      db.owner,
      `select distinct c.relname from pg_trigger t
       join pg_proc p on p.oid = t.tgfoid join pg_class c on c.oid = t.tgrelid
       where p.proname = 'forbid_update_delete' and not t.tgisinternal and c.relname = any($1)`,
      [NEW_TABLES],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...APPEND_ONLY].sort());
  });

  it.each(NEW_TABLES)('denies anson_app DELETE, TRUNCATE and DDL on %s', async (table) => {
    await denied(`delete from ${table}`);
    await denied(`truncate ${table}`);
    await denied(`alter table ${table} add column probe int`);
    await denied(`alter table ${table} disable trigger all`);
    await denied(`drop table ${table}`);
  });
});

describe('carry-over from the P2-03 review', () => {
  it('rejects a multi-dimensional working_days array (array_ndims = 1)', async () => {
    const board = (over: Record<string, unknown>) =>
      insertRow('boards', {
        key: `W${randomBytes(2).toString('hex').toUpperCase()}`.slice(0, 6),
        name: 'W',
        timezone: 'UTC',
        working_days: [1, 2],
        sprint_length_days: 14,
        sprint_start_dow: 1,
        autonomy_mode: 'supervised',
        created_by: aliceId,
        ...over,
      });
    await expect(board({ working_days: '{{1,2},{3,4}}' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'boards_working_days_check',
    });
    await expect(board({ working_days: '{{1},{2}}' })).rejects.toMatchObject({ code: '23514' });
    await expect(board({ working_days: '{}' })).rejects.toMatchObject({ code: '23514' });
    // One-dimensional sets still pass, and the function is directly callable.
    await board({ working_days: [1, 2, 3, 4, 5, 6, 7] });
    const fn = await q<{ ok: boolean; multi: boolean; dup: boolean; nul: boolean }>(
      db.owner,
      `select is_iso_weekday_set('{1,2,3}') as ok,
              is_iso_weekday_set('{{1,2},{3,4}}') as multi,
              is_iso_weekday_set('{1,1}') as dup,
              is_iso_weekday_set(null) as nul`,
    );
    expect(fn[0]).toEqual({ ok: true, multi: false, dup: false, nul: false });
    // Updating an existing board is held to the same rule.
    const id = (await board({ working_days: [3] })).id;
    await expect(
      db.app.query(`update boards set working_days = '{{1,2},{3,4}}' where id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires an invite to carry a board and a board role together', async () => {
    const board = await insertBoard();
    const add = (boardId: string | null, role: string | null): Promise<unknown> =>
      db.app.query(
        `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
         values ($1, $2, $3, $4, now() + interval '1 day')`,
        [randomBytes(32), aliceId, boardId, role],
      );
    await add(null, null);
    await add(board, 'member');
    await expect(add(board, null)).rejects.toMatchObject({
      code: '23514',
      constraint: 'invites_board_pair_check',
    });
    // A role without a board is already refused by 0001's check.
    await expect(add(null, 'member')).rejects.toMatchObject({ code: '23514' });
  });

  it('points audit_log.board_id at a board, and still allows no board', async () => {
    const board = await insertBoard();
    const add = (boardId: string | null): Promise<unknown> =>
      db.app.query(
        `insert into audit_log (board_id, actor_id, action, target_type, details)
         values ($1, $2, 'board.created', 'board', '{}'::jsonb)`,
        [boardId, aliceId],
      );
    await add(null);
    await add(board);
    await expect(add(GHOST)).rejects.toMatchObject({
      code: '23503',
      constraint: 'audit_log_board_id_fkey',
    });
  });
});
