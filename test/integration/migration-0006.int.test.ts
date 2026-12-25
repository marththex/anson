// Tests migrations/0006_anson.sql (autonomy, proposals, runs, model calls, conversations, messages,
// memory; plan task P3-12, design 3.2 and 3.5).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runMigrations } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import { devRoot } from '../../scripts/embedded-pg';
import type { TestDb } from '../support/db';
import { createTestDb, TEST_APP_PASSWORD, urlForDatabase } from '../support/db';

const ARGON = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');
const FILE = '0006_anson.sql';
const NEW_TABLES = [
  'autonomy_settings',
  'autonomy_suggestions',
  'anson_conversations',
  'anson_runs',
  'proposals',
  'model_calls',
  'anson_messages',
  'anson_memory',
];
const APPEND_ONLY = ['model_calls', 'anson_messages'];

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

/** Runs an insert from a column map (the SQL column names), as anson_app unless told otherwise. */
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

const check = (constraint: string) => ({ code: '23514', constraint });
const fk = (table: string, name: string) => ({ code: '23503', constraint: `${table}_${name}` });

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
    key: `N${boardSeq.toString().padStart(3, '0')}`,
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

/** A board with one column, one item, one event and a conversation with one run. */
interface Scope {
  board: string;
  key: string;
  item: string;
  event: number;
  conversation: string;
  run: string;
}

async function scope(): Promise<Scope> {
  const board = await insertBoard();
  const key = (await q<{ key: string }>(db.app, 'select key from boards where id = $1', [board]))[0]
    ?.key as string;
  const column = (
    await insertRow('columns', { board_id: board, name: 'To Do', status_group: 'todo', rank: 'V' })
  ).id as string;
  const item = (
    await insertRow('items', {
      board_id: board,
      number: 1,
      key: `${key}-1`,
      type: 'story',
      title: 'An item',
      column_id: column,
      rank: 'V',
      created_by: aliceId,
    })
  ).id as string;
  const event = (
    await insertRow('events', {
      board_id: board,
      entity_type: 'item',
      entity_id: item,
      item_id: item,
      type: 'item.created',
      actor_type: 'user',
      actor_id: aliceId,
      command_id: randomUUID(),
      undoable: true,
      payload: '{}',
    })
  ).id as number;
  const conversation = (await insertConversation(board)).id as string;
  const run = (await insertRun(board, { conversation_id: conversation })).id as string;
  return { board, key, item, event: Number(event), conversation, run };
}

const insertConversation = (
  board: string,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
  insertRow('anson_conversations', { board_id: board, user_id: aliceId, kind: 'chat', ...over });

const insertRun = (
  board: string,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
  insertRow('anson_runs', {
    board_id: board,
    trigger_type: 'request',
    trigger_ref: 'conv-1',
    task: 'chat',
    tier: 'writer',
    ...over,
  });

const proposalValues = (s: Scope, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  board_id: s.board,
  proposed_by: 'anson',
  command_name: 'item.create',
  input: { title: 'x' },
  action_types: ['draft_story'],
  deciding_action_type: 'draft_story',
  summary: 'Create a story',
  reason: 'Asked for it',
  preview: JSON.stringify([{ field: 'title', from: null, to: 'x' }]),
  trigger_type: 'request',
  trigger_ref: 'conv-1',
  ...over,
});

const insertProposal = (
  s: Scope,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> => insertRow('proposals', proposalValues(s, over));

let providerId: string;
const insertCall = (
  s: Scope,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
  insertRow('model_calls', {
    board_id: s.board,
    run_id: s.run,
    tier: 'writer',
    provider_id: providerId,
    model: 'qwen3:14b',
    tokens_in: 100,
    tokens_out: 20,
    tokens_cached: 0,
    latency_ms: 850,
    status: 'ok',
    ...over,
  });

const insertMessage = (
  s: Scope,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
  insertRow('anson_messages', {
    board_id: s.board,
    conversation_id: s.conversation,
    seq: 1,
    role: 'user',
    source: 'text',
    content: JSON.stringify([{ type: 'text', text: 'hello' }]),
    ...over,
  });

const insertMemory = (
  s: Scope,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
  insertRow('anson_memory', {
    board_id: s.board,
    kind: 'fact',
    text: 'We demo on Fridays',
    source: 'human',
    ...over,
  });

beforeAll(async () => {
  db = await createTestDb({ max: 3 });
  aliceId = await insertUser('alice6');
  bobId = await insertUser('bob6');
  providerId = (
    await insertRow('model_providers', {
      name: 'p6',
      kind: 'llm',
      api_format: 'chat_completions',
      base_url: 'http://localhost:11434/v1',
      path: '/chat/completions',
    })
  ).id as string;
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('migration 0006 on top of 0005', () => {
  let fixtureDir = '';
  let admin: Pool;

  beforeAll(async () => {
    admin = createPool(db.ownerUrl, { max: 1 });
    const root = devRoot();
    await fs.mkdir(root, { recursive: true });
    fixtureDir = await fs.mkdtemp(path.join(root, 'm0006-fixtures-'));
  });

  afterAll(async () => {
    await admin?.end();
    if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it('applies after 0005, records its checksum, seeds nothing and is a no-op twice', async () => {
    const name = `t_m0006_${randomBytes(6).toString('hex')}`;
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
    const earlier = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f < FILE).sort();
    expect(earlier).toHaveLength(5);
    expect(earlier[4]).toBe('0005_providers.sql');
    for (const file of earlier) {
      await fs.copyFile(path.join(MIGRATIONS_DIR, file), path.join(fixtureDir, file));
    }
    expect((await run()).applied).toEqual(earlier);
    await fs.copyFile(path.join(MIGRATIONS_DIR, FILE), path.join(fixtureDir, FILE));
    const second = await run();
    expect(second.applied).toEqual([FILE]);
    expect(second.line).toBe('1 applied, 5 already applied');
    const third = await run();
    expect(third.applied).toEqual([]);
    expect(third.line).toBe('0 applied, 6 already applied');

    const bytes = await fs.readFile(path.join(MIGRATIONS_DIR, FILE));
    const checksum = createHash('sha256')
      .update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
      .digest('hex');
    const pool = createPool(url, { max: 1 });
    try {
      const rows = await q(
        pool,
        'select version, name, checksum from schema_migrations order by 1',
      );
      expect(rows).toHaveLength(6);
      expect(rows[5]).toEqual({ version: 6, name: 'anson', checksum });
      // Seeds nothing: autonomy rows come from board.create, everything else from the app.
      for (const table of NEW_TABLES) {
        expect(await q(pool, `select 1 from ${table}`)).toEqual([]);
      }
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('is recorded in the template database that the tests run on', async () => {
    const rows = await q<{ version: number; name: string }>(
      db.owner,
      'select version, name from schema_migrations where version = 6',
    );
    expect(rows).toEqual([{ version: 6, name: 'anson' }]);
  });

  it('issues no DELETE or TRUNCATE and does not alter an earlier table', async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, FILE), 'utf8');
    const code = sql
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    expect(code).not.toMatch(/\bdelete\s+from\b/i);
    expect(code).not.toMatch(/\btruncate\s+(table\s+)?["\w]/i);
    expect(code).not.toMatch(/\balter\s+table\b/i);
    expect(code).not.toMatch(/\binsert\s+into\b/i);
  });
});

describe('schema of the Anson tables', () => {
  async function columnsOf(table: string): Promise<Record<string, string>> {
    const rows = await q<{
      column_name: string;
      is_nullable: string;
      data_type: string;
      column_default: string | null;
    }>(
      db.owner,
      `select column_name, is_nullable, data_type, column_default from information_schema.columns
       where table_schema = 'public' and table_name = $1`,
      [table],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        `${r.data_type}${r.is_nullable === 'YES' ? '?' : ''}${r.column_default === null ? '' : ` = ${r.column_default}`}`,
      ]),
    );
  }
  const TS = 'timestamp with time zone';
  const NOW = `${TS} = now()`;
  const ID = 'uuid = gen_random_uuid()';

  it('has the columns of design 3.2', async () => {
    expect(await columnsOf('autonomy_settings')).toEqual({
      board_id: 'uuid',
      action_type: 'text',
      level: 'text',
      updated_by: 'uuid?',
      created_at: NOW,
      updated_at: NOW,
    });
    expect(await columnsOf('autonomy_suggestions')).toEqual({
      id: ID,
      board_id: 'uuid',
      action_type: 'text',
      to_level: 'text',
      stats: 'jsonb',
      status: "text = 'open'::text",
      decided_by: 'uuid?',
      decided_at: `${TS}?`,
      snooze_until: `${TS}?`,
      created_at: NOW,
    });
    expect(await columnsOf('anson_conversations')).toEqual({
      id: ID,
      board_id: 'uuid',
      user_id: 'uuid?',
      title: "text = ''::text",
      kind: 'text',
      touched_retro: 'boolean = false',
      created_at: NOW,
      archived_at: `${TS}?`,
    });
    expect(await columnsOf('anson_runs')).toEqual({
      id: ID,
      board_id: 'uuid',
      conversation_id: 'uuid?',
      trigger_type: 'text',
      trigger_ref: 'text',
      task: 'text',
      tier: 'text',
      status: "text = 'running'::text",
      started_at: NOW,
      finished_at: `${TS}?`,
      tokens_in: 'integer = 0',
      tokens_out: 'integer = 0',
      tokens_cached: 'integer = 0',
      steps: 'integer = 0',
      writes: 'integer = 0',
      touched_retro: 'boolean = false',
      error_code: 'text?',
      number_check: 'text?',
    });
    expect(await columnsOf('proposals')).toEqual({
      id: ID,
      board_id: 'uuid',
      proposed_by: 'text',
      command_name: 'text',
      input: 'jsonb',
      action_types: 'ARRAY',
      deciding_action_type: 'text',
      item_id: 'uuid?',
      base_version: 'integer?',
      base_event_id: 'bigint?',
      status: "text = 'pending'::text",
      summary: 'text',
      reason: 'text',
      preview: 'jsonb',
      trigger_type: 'text',
      trigger_ref: 'text',
      run_id: 'uuid?',
      batch_id: 'uuid?',
      decided_by: 'uuid?',
      decided_at: `${TS}?`,
      decision: 'jsonb?',
      final_input: 'jsonb?',
      result_event_ids: "ARRAY = '{}'::bigint[]",
      created_at: NOW,
      updated_at: NOW,
    });
    expect(await columnsOf('model_calls')).toEqual({
      id: 'bigint',
      board_id: 'uuid',
      run_id: 'uuid',
      tier: 'text',
      provider_id: 'uuid',
      model: 'text',
      tokens_in: 'integer = 0',
      tokens_out: 'integer = 0',
      tokens_cached: 'integer = 0',
      latency_ms: 'integer = 0',
      usage_estimated: 'boolean = false',
      status: 'text',
      error_code: 'text?',
      occurred_at: NOW,
    });
    expect(await columnsOf('anson_messages')).toEqual({
      id: ID,
      board_id: 'uuid',
      conversation_id: 'uuid',
      seq: 'integer',
      role: 'text',
      source: 'text',
      content: 'jsonb',
      run_id: 'uuid?',
      number_check: 'jsonb?',
      created_at: NOW,
    });
    expect(await columnsOf('anson_memory')).toEqual({
      id: ID,
      board_id: 'uuid',
      kind: 'text',
      text: 'text',
      source: 'text',
      approved_by: 'uuid?',
      source_run_id: 'uuid?',
      created_at: NOW,
      archived_at: `${TS}?`,
      version: 'integer = 1',
    });
  });

  it('keeps the primary keys of design 3.2', async () => {
    const rows = await q<{ table_name: string; cols: string[] }>(
      db.owner,
      `select c.conrelid::regclass::text as table_name,
         array(select a.attname::text from unnest(c.conkey) with ordinality k(n, o)
               join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.o) as cols
       from pg_constraint c
       where c.contype = 'p' and c.conrelid::regclass::text = any($1)`,
      [NEW_TABLES],
    );
    const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
    expect(byTable).toEqual({
      autonomy_settings: ['board_id', 'action_type'],
      autonomy_suggestions: ['id'],
      anson_conversations: ['id'],
      anson_runs: ['id'],
      proposals: ['id'],
      model_calls: ['id'],
      anson_messages: ['id'],
      anson_memory: ['id'],
    });
  });
});

describe('allowed values of the enum-style CHECKs (pinned exactly)', () => {
  // Read from pg_get_constraintdef, so adding or removing a value in the migration fails here.
  const EXPECTED: Record<string, string[]> = {
    anson_conversations_kind_check: ['board', 'chat', 'wizard'],
    anson_memory_kind_check: ['fact', 'preference', 'working_agreement'],
    anson_memory_source_check: ['anson', 'human'],
    anson_messages_role_check: ['assistant', 'notice', 'tool', 'user'],
    anson_messages_source_check: ['cmdk', 'system', 'text', 'voice'],
    anson_runs_number_check_check: ['flagged', 'pass', 'regenerated'],
    anson_runs_status_check: [
      'budget_exceeded',
      'cancelled',
      'failed',
      'paused',
      'running',
      'succeeded',
    ],
    anson_runs_tier_check: ['planner', 'triage', 'writer'],
    anson_runs_trigger_type_check: ['event', 'manual', 'request', 'schedule'],
    autonomy_settings_level_check: ['ask', 'auto', 'never'],
    autonomy_suggestions_status_check: ['accepted', 'dismissed', 'open'],
    // 0007 added 'cancelled' (a call the person cancelled is not an error).
    model_calls_status_check: ['cancelled', 'error', 'ok'],
    model_calls_tier_check: ['planner', 'triage', 'writer'],
    proposals_proposed_by_check: ['anson', 'system'],
    proposals_status_check: ['accepted', 'expired', 'pending', 'rejected', 'superseded'],
    proposals_trigger_type_check: ['event', 'manual', 'request', 'schedule'],
  };

  it('has exactly these value sets, and no other IN-list check in the new tables', async () => {
    const rows = await q<{ conname: string; def: string }>(
      db.owner,
      `select conname, pg_get_constraintdef(oid) as def from pg_constraint
       where contype = 'c' and conrelid::regclass::text = any($1)
         and pg_get_constraintdef(oid) ~ '= ANY \\(ARRAY\\[''' order by 1`,
      [NEW_TABLES],
    );
    const found: Record<string, string[]> = {};
    // These two use an array list for other reasons (jsonb types, the decided-state rule).
    for (const r of rows.filter(
      (x) => !['anson_messages_content_check', 'proposals_decided_check'].includes(x.conname),
    )) {
      // Only the ARRAY[...] list: `ARRAY['a'::text, 'b'::text]`.
      const list = /ARRAY\[(.*?)\]/.exec(r.def)?.[1] ?? '';
      found[r.conname] = [...list.matchAll(/'([^']*)'::text/g)].map((m) => m[1] as string).sort();
    }
    expect(found).toEqual(EXPECTED);
  });

  it('pins the single-value checks too', async () => {
    const rows = await q<{ conname: string; def: string }>(
      db.owner,
      `select conname, pg_get_constraintdef(oid) as def from pg_constraint
       where conname in ('autonomy_suggestions_to_level_check') and conrelid = 'autonomy_suggestions'::regclass`,
    );
    expect(rows).toEqual([
      { conname: 'autonomy_suggestions_to_level_check', def: "CHECK ((to_level = 'auto'::text))" },
    ]);
  });

  it('accepts every value on a real row, and refuses a value outside the set', async () => {
    const s = await scope();
    for (const status of EXPECTED.proposals_status_check as string[]) {
      const decided =
        status === 'pending' || status === 'superseded' || status === 'expired'
          ? {}
          : { decided_at: new Date(), decided_by: aliceId };
      await insertProposal(s, { status, ...decided });
    }
    for (const trigger_type of EXPECTED.proposals_trigger_type_check as string[]) {
      await insertProposal(s, { trigger_type });
      await insertRun(s.board, { trigger_type });
    }
    for (const proposed_by of EXPECTED.proposals_proposed_by_check as string[]) {
      await insertProposal(s, { proposed_by });
    }
    for (const status of EXPECTED.anson_runs_status_check as string[]) {
      await insertRun(s.board, status === 'running' ? {} : { status, finished_at: new Date() });
    }
    for (const level of EXPECTED.autonomy_settings_level_check as string[]) {
      await insertRow('autonomy_settings', {
        board_id: s.board,
        action_type: `t_${level}`,
        level,
      });
    }
    for (const status of EXPECTED.model_calls_status_check as string[]) {
      await insertCall(s, { status });
    }
    await expect(
      insertProposal(s, { status: 'failed', decided_at: new Date() }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertRun(s.board, { status: 'queued', finished_at: new Date() }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'anson_runs_status_check' });
  });
});

describe('board scoping (read from the catalog)', () => {
  interface Fk {
    child: string;
    parent: string;
    child_cols: string[];
    parent_cols: string[];
  }
  let fks: Fk[];

  beforeAll(async () => {
    fks = await q<Fk>(
      db.owner,
      `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
         array(select a.attname::text from unnest(c.conkey) with ordinality k(n, o)
               join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.o) as child_cols,
         array(select a.attname::text from unnest(c.confkey) with ordinality k(n, o)
               join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.o) as parent_cols
       from pg_constraint c
       where c.contype = 'f' and c.connamespace = 'public'::regnamespace
         and c.conrelid::regclass::text = any($1)`,
      [NEW_TABLES],
    );
  });

  it('gives every table a non-null board_id under a foreign key to boards', async () => {
    const cols = await q<{ table_name: string; is_nullable: string }>(
      db.owner,
      `select table_name, is_nullable from information_schema.columns
       where table_schema = 'public' and column_name = 'board_id' and table_name = any($1)`,
      [NEW_TABLES],
    );
    expect(cols.map((c) => c.table_name).sort()).toEqual([...NEW_TABLES].sort());
    expect(cols.filter((c) => c.is_nullable !== 'NO')).toEqual([]);
    for (const table of NEW_TABLES) {
      expect(
        fks.some(
          (f) => f.child === table && f.parent === 'boards' && f.child_cols[0] === 'board_id',
        ),
      ).toBe(true);
    }
  });

  it('makes every reference to another board table composite on (board_id, id)', () => {
    const instance = ['boards', 'users', 'model_providers'];
    const problems: string[] = [];
    for (const f of fks.filter((x) => !instance.includes(x.parent))) {
      if (
        f.child_cols[0] !== 'board_id' ||
        f.parent_cols[0] !== 'board_id' ||
        f.child_cols.length !== 2
      ) {
        problems.push(`${f.child} -> ${f.parent}: (${f.child_cols.join(', ')})`);
      }
    }
    expect(problems).toEqual([]);
    // And the references that remain are exactly the instance ones, never a board table.
    expect(
      fks
        .filter((x) => instance.includes(x.parent) && x.parent !== 'boards')
        .map((x) => `${x.child}.${x.child_cols.join(',')} -> ${x.parent}`)
        .sort(),
    ).toEqual([
      'anson_conversations.user_id -> users',
      'anson_memory.approved_by -> users',
      'autonomy_settings.updated_by -> users',
      'autonomy_suggestions.decided_by -> users',
      'model_calls.provider_id -> model_providers',
      'proposals.decided_by -> users',
    ]);
  });

  it('rejects a cross-board reference in every composite foreign key (23503)', async () => {
    const a = await scope();
    const b = await scope();
    // The same-board reference works, the other board's id does not.
    await insertRun(a.board, { conversation_id: a.conversation });
    await expect(insertRun(a.board, { conversation_id: b.conversation })).rejects.toMatchObject(
      fk('anson_runs', 'conversation_fkey'),
    );
    await expect(
      insertMessage(a, { seq: 10, conversation_id: b.conversation }),
    ).rejects.toMatchObject(fk('anson_messages', 'conversation_fkey'));
    await expect(insertMessage(a, { seq: 11, run_id: b.run })).rejects.toMatchObject(
      fk('anson_messages', 'run_fkey'),
    );
    await expect(insertCall(a, { run_id: b.run })).rejects.toMatchObject(
      fk('model_calls', 'run_fkey'),
    );
    await insertProposal(a, { item_id: a.item, run_id: a.run, base_event_id: a.event });
    await expect(insertProposal(a, { item_id: b.item })).rejects.toMatchObject(
      fk('proposals', 'item_fkey'),
    );
    await expect(insertProposal(a, { run_id: b.run })).rejects.toMatchObject(
      fk('proposals', 'run_fkey'),
    );
    await expect(insertProposal(a, { base_event_id: b.event })).rejects.toMatchObject(
      fk('proposals', 'base_event_fkey'),
    );
    await insertMemory(a, { source_run_id: a.run });
    await expect(insertMemory(a, { source_run_id: b.run })).rejects.toMatchObject(
      fk('anson_memory', 'run_fkey'),
    );
    // board_id itself must be a real board.
    await expect(
      insertRow('autonomy_settings', {
        board_id: '11111111-1111-4111-8111-111111111111',
        action_type: 'move_item',
        level: 'auto',
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('links items.last_anson_event_id to an event of the same board (added in 0003)', async () => {
    const a = await scope();
    const b = await scope();
    await q(db.app, 'update items set last_anson_event_id = $1 where id = $2', [a.event, a.item]);
    await expect(
      db.app.query('update items set last_anson_event_id = $1 where id = $2', [b.event, a.item]),
    ).rejects.toMatchObject({ code: '23503', constraint: 'items_last_anson_event_fkey' });
  });

  it('never shows one board the rows of another (REQ-BRD-07)', async () => {
    const a = await scope();
    const b = await scope();
    await insertRow('autonomy_settings', {
      board_id: a.board,
      action_type: 'move_item',
      level: 'never',
      updated_by: aliceId,
    });
    await insertRow('autonomy_settings', {
      board_id: b.board,
      action_type: 'move_item',
      level: 'auto',
    });
    await insertMemory(a, { text: 'only on board A' });
    const levels = await q<{ board_id: string; level: string }>(
      db.app,
      `select board_id, level from autonomy_settings where board_id = any($1) order by level`,
      [[a.board, b.board]],
    );
    expect(levels).toEqual([
      { board_id: b.board, level: 'auto' },
      { board_id: a.board, level: 'never' },
    ]);
    expect(await q(db.app, 'select 1 from anson_memory where board_id = $1', [b.board])).toEqual(
      [],
    );
    expect(
      await q(db.app, 'select 1 from anson_memory where board_id = $1', [a.board]),
    ).toHaveLength(1);
  });
});

describe('autonomy_settings and autonomy_suggestions', () => {
  it('keys a setting by (board, action type) and limits the level', async () => {
    const s = await scope();
    const row = { board_id: s.board, action_type: 'commit_sprint', level: 'ask' };
    const first = await insertRow('autonomy_settings', row);
    expect(first.updated_by).toBeNull();
    await expect(insertRow('autonomy_settings', row)).rejects.toMatchObject({
      code: '23505',
      constraint: 'autonomy_settings_pkey',
    });
    for (const level of ['auto', 'ask', 'never']) {
      await q(db.app, 'update autonomy_settings set level = $1 where board_id = $2', [
        level,
        s.board,
      ]);
    }
    await expect(
      db.app.query('update autonomy_settings set level = $1 where board_id = $2', [
        'always',
        s.board,
      ]),
    ).rejects.toMatchObject(check('autonomy_settings_level_check'));
    for (const action_type of ['', 'Move', 'move item', '1move', 'x'.repeat(65), 'move-item']) {
      await expect(
        insertRow('autonomy_settings', { board_id: s.board, action_type, level: 'ask' }),
      ).rejects.toMatchObject({ code: '23514', constraint: 'autonomy_settings_action_type_check' });
    }
    await expect(
      insertRow('autonomy_settings', {
        board_id: s.board,
        action_type: 'edit_text',
        level: 'ask',
        updated_by: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('never lets `remember` be auto (8.1), while ask and never are fine', async () => {
    const s = await scope();
    const remember = { board_id: s.board, action_type: 'remember' };
    await expect(
      insertRow('autonomy_settings', { ...remember, level: 'auto' }),
    ).rejects.toMatchObject(check('autonomy_settings_remember_check'));
    await insertRow('autonomy_settings', { ...remember, level: 'ask' });
    await q(db.app, `update autonomy_settings set level = 'never' where board_id = $1`, [s.board]);
    await expect(
      db.app.query(`update autonomy_settings set level = 'auto' where board_id = $1`, [s.board]),
    ).rejects.toMatchObject(check('autonomy_settings_remember_check'));
    await insertRow('autonomy_settings', {
      board_id: s.board,
      action_type: 'move_item',
      level: 'auto',
    });
  });

  it('checks suggestions: to_level, stats object, status and when it was decided', async () => {
    const s = await scope();
    const base = {
      board_id: s.board,
      action_type: 'edit_text',
      to_level: 'auto',
      stats: { window: 20, approved: 19, rate: 0.95 },
    };
    const row = await insertRow('autonomy_suggestions', base);
    expect(row.status).toBe('open');
    const bad = (over: Record<string, unknown>, constraint: string) =>
      expect(insertRow('autonomy_suggestions', { ...base, ...over })).rejects.toMatchObject({
        code: '23514',
        constraint: `autonomy_suggestions_${constraint}`,
      });
    await bad({ to_level: 'never' }, 'to_level_check');
    await bad({ to_level: 'ask' }, 'to_level_check');
    await bad({ stats: '[]' }, 'stats_check');
    await bad({ status: 'maybe', decided_at: new Date() }, 'status_check');
    await bad({ status: 'accepted' }, 'decided_check');
    await bad({ decided_at: new Date(), status: 'open' }, 'decided_check');
    await bad({ action_type: 'Edit' }, 'action_type_check');
    // A decision sets status and time together.
    await q(
      db.app,
      `update autonomy_suggestions set status = 'accepted', decided_by = $2, decided_at = now()
       where id = $1`,
      [row.id, aliceId],
    );
    await expect(
      db.app.query(`update autonomy_suggestions set status = 'open' where id = $1`, [row.id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'autonomy_suggestions_decided_check' });
    await denied('update autonomy_suggestions set action_type = $1 where id = $2', ['x', row.id]);
    // One open suggestion per action type (8.5); a decided one frees the slot, others are separate.
    await expect(insertRow('autonomy_suggestions', base)).resolves.toBeDefined();
    await expect(insertRow('autonomy_suggestions', base)).rejects.toMatchObject({
      code: '23505',
      constraint: 'autonomy_suggestions_open_key',
    });
    await insertRow('autonomy_suggestions', { ...base, action_type: 'edit_fields' });
    await insertRow('autonomy_suggestions', {
      ...base,
      status: 'dismissed',
      decided_at: new Date(),
      decided_by: aliceId,
      snooze_until: new Date(Date.now() + 30 * 86_400_000),
    });
    const defs = await q<{ indexname: string; indexdef: string }>(
      db.owner,
      `select indexname, indexdef from pg_indexes where tablename = 'autonomy_suggestions'`,
    );
    const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));
    expect(byName.autonomy_suggestions_board_status_idx).toContain('(board_id, status)');
    expect(byName.autonomy_suggestions_open_key).toContain('UNIQUE');
    expect(byName.autonomy_suggestions_open_key).toContain('(board_id, action_type)');
    expect(byName.autonomy_suggestions_open_key).toMatch(/WHERE \(status = 'open'/);
  });
});

describe('anson_conversations, anson_runs and anson_messages', () => {
  it('ties the board channel to a null user and gives a board one live channel', async () => {
    const s = await scope();
    await insertConversation(s.board, { kind: 'board', user_id: null, title: 'Board channel' });
    await expect(
      insertConversation(s.board, { kind: 'board', user_id: null }),
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'anson_conversations_board_channel_key',
    });
    await expect(
      insertConversation(s.board, { kind: 'board', user_id: aliceId }),
    ).rejects.toMatchObject(check('anson_conversations_owner_check'));
    await expect(
      insertConversation(s.board, { kind: 'chat', user_id: null }),
    ).rejects.toMatchObject(check('anson_conversations_owner_check'));
    for (const kind of ['chat', 'wizard'])
      await insertConversation(s.board, { kind, user_id: bobId });
    await expect(insertConversation(s.board, { kind: 'thread' })).rejects.toMatchObject(
      check('anson_conversations_kind_check'),
    );
    await expect(insertConversation(s.board, { title: 'x'.repeat(201) })).rejects.toMatchObject(
      check('anson_conversations_title_check'),
    );
    // Archiving the channel frees the slot; touched_retro can be set (sticky by the command).
    await q(
      db.app,
      `update anson_conversations set archived_at = now() where board_id = $1 and kind = 'board'`,
      [s.board],
    );
    await insertConversation(s.board, { kind: 'board', user_id: null });
    await q(db.app, 'update anson_conversations set touched_retro = true where id = $1', [
      s.conversation,
    ]);
    await denied('update anson_conversations set kind = $1 where id = $2', [
      'wizard',
      s.conversation,
    ]);
    await denied('update anson_conversations set user_id = null where id = $1', [s.conversation]);
  });

  it('checks the run: enums, counters, trigger ref and finished_at with status', async () => {
    const s = await scope();
    const bad = (over: Record<string, unknown>, constraint: string) =>
      expect(insertRun(s.board, over)).rejects.toMatchObject({
        code: '23514',
        constraint: `anson_runs_${constraint}`,
      });
    const run = await insertRun(s.board);
    expect(run).toMatchObject({
      status: 'running',
      tokens_in: 0,
      tokens_out: 0,
      tokens_cached: 0,
      steps: 0,
      writes: 0,
      touched_retro: false,
      finished_at: null,
      conversation_id: null,
    });
    await bad({ trigger_type: 'cron' }, 'trigger_type_check');
    await bad({ trigger_ref: '' }, 'trigger_ref_check');
    await bad({ trigger_ref: 'x'.repeat(201) }, 'trigger_ref_check');
    await bad({ task: '' }, 'task_check');
    await bad({ tier: 'mini' }, 'tier_check');
    await bad({ status: 'done', finished_at: new Date() }, 'status_check');
    await bad({ tokens_in: -1 }, 'tokens_in_check');
    await bad({ tokens_out: -1 }, 'tokens_out_check');
    await bad({ tokens_cached: -1 }, 'tokens_cached_check');
    await bad({ steps: -1 }, 'steps_check');
    await bad({ writes: -1 }, 'writes_check');
    await bad({ number_check: 'maybe' }, 'number_check_check');
    // Every accepted value of the enums is accepted.
    for (const tier of ['triage', 'writer', 'planner']) await insertRun(s.board, { tier });
    for (const number_check of ['pass', 'regenerated', 'flagged']) {
      await insertRun(s.board, { number_check });
    }
    const idx = await q<{ indexname: string; indexdef: string }>(
      db.owner,
      `select indexname, indexdef from pg_indexes where tablename = 'anson_runs'`,
    );
    const byName = Object.fromEntries(idx.map((d) => [d.indexname, d.indexdef]));
    expect(byName.anson_runs_board_started_idx).toContain('(board_id, started_at)');
    expect(byName.anson_runs_conversation_idx).toContain('(conversation_id)');
    await bad({ error_code: 'Bad Code' }, 'error_code_check');
    // finished_at appears together with a final status.
    await bad({ finished_at: new Date() }, 'finished_check');
    await bad({ status: 'failed' }, 'finished_check');
    for (const status of ['succeeded', 'failed', 'cancelled', 'budget_exceeded', 'paused']) {
      await insertRun(s.board, { status, finished_at: new Date() });
    }
    await q(
      db.app,
      `update anson_runs set status = 'succeeded', finished_at = now(), tokens_in = 5, steps = 2,
         number_check = 'pass' where id = $1`,
      [run.id],
    );
    await denied('update anson_runs set board_id = board_id where id = $1', [run.id]);
    await denied('update anson_runs set task = $1 where id = $2', ['x', run.id]);
  });

  it('orders messages by seq, once per conversation (unique conversation_id, seq)', async () => {
    const s = await scope();
    const other = (await insertConversation(s.board)).id as string;
    await insertMessage(s, { seq: 1 });
    await expect(insertMessage(s, { seq: 1, role: 'assistant' })).rejects.toMatchObject({
      code: '23505',
      constraint: 'anson_messages_conversation_seq_key',
    });
    // The same seq in another conversation is a different thread.
    await insertMessage(s, { seq: 1, conversation_id: other });
    await insertMessage(s, {
      seq: 2,
      role: 'assistant',
      run_id: s.run,
      number_check: '{"ok":true}',
    });
    const rows = await q<{ seq: number }>(
      db.app,
      'select seq from anson_messages where conversation_id = $1 order by seq',
      [s.conversation],
    );
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
    const index = await q<{ indexdef: string }>(
      db.owner,
      `select indexdef from pg_indexes where indexname = 'anson_messages_conversation_seq_key'`,
    );
    expect(index[0]?.indexdef).toContain('UNIQUE');
    expect(index[0]?.indexdef).toContain('(conversation_id, seq)');
  });

  it('checks role, source, content shape and seq', async () => {
    const s = await scope();
    const bad = (over: Record<string, unknown>, constraint: string) =>
      expect(insertMessage(s, over)).rejects.toMatchObject({
        code: '23514',
        constraint: `anson_messages_${constraint}`,
      });
    await bad({ seq: -1 }, 'seq_check');
    await bad({ role: 'system' }, 'role_check');
    await bad({ source: 'email' }, 'source_check');
    await bad({ content: '"just text"' }, 'content_check');
    await bad({ content: '7' }, 'content_check');
    await bad({ number_check: '[]' }, 'number_check_check');
    for (const [seq, role, source] of [
      [0, 'user', 'voice'],
      [1, 'assistant', 'text'],
      [2, 'tool', 'system'],
      [3, 'notice', 'system'],
      [4, 'user', 'cmdk'],
    ] as const) {
      await insertMessage(s, { seq, role, source, content: '{"type":"text","text":"x"}' });
    }
  });
});

describe('proposals', () => {
  it('stores the columns of design 8.3 with their defaults', async () => {
    const s = await scope();
    const row = await insertProposal(s, {
      item_id: s.item,
      base_version: 3,
      base_event_id: s.event,
      run_id: s.run,
      batch_id: randomUUID(),
      action_types: ['edit_text', 'edit_fields'],
      deciding_action_type: 'edit_fields',
    });
    expect(row).toMatchObject({
      status: 'pending',
      base_version: 3,
      base_event_id: String(s.event),
      deciding_action_type: 'edit_fields',
      action_types: ['edit_text', 'edit_fields'],
      result_event_ids: [],
      decided_by: null,
      decided_at: null,
      decision: null,
      final_input: null,
    });
    expect(row.preview).toEqual([{ field: 'title', from: null, to: 'x' }]);
    // A create has no base version, event or item.
    const create = await insertProposal(s);
    expect(create).toMatchObject({ item_id: null, base_version: null, base_event_id: null });
  });

  it('checks every enum, shape and bound', async () => {
    const s = await scope();
    const bad = (over: Record<string, unknown>, constraint: string) =>
      expect(insertProposal(s, over)).rejects.toMatchObject({
        code: '23514',
        constraint: `proposals_${constraint}`,
      });
    await bad({ proposed_by: 'user' }, 'proposed_by_check');
    await bad({ command_name: '' }, 'command_name_check');
    await bad({ command_name: 'item create' }, 'command_name_check');
    await bad({ input: '[]' }, 'input_check');
    await bad({ action_types: '{}' }, 'action_types_check');
    await bad({ action_types: '{a,NULL}' }, 'action_types_check');
    await bad(
      { action_types: `{${Array.from({ length: 21 }, (_v, i) => `a${i}`).join(',')}}` },
      'action_types_check',
    );
    await bad({ deciding_action_type: 'Draft' }, 'deciding_action_type_check');
    await bad({ base_version: 0 }, 'base_version_check');
    // An unknown status trips the status check and the decided check; either way it is refused.
    await expect(insertProposal(s, { status: 'open' })).rejects.toMatchObject({ code: '23514' });
    await bad({ summary: '' }, 'summary_check');
    await bad({ summary: 'x'.repeat(1001) }, 'summary_check');
    await bad({ reason: 'x'.repeat(2001) }, 'reason_check');
    await bad({ preview: '{}' }, 'preview_check');
    await bad({ trigger_type: 'cron' }, 'trigger_type_check');
    await bad({ trigger_ref: '' }, 'trigger_ref_check');
    await bad({ decision: '[]' }, 'decision_check');
    await bad(
      { final_input: '[]', status: 'accepted', decided_at: new Date() },
      'final_input_check',
    );
    await bad({ result_event_ids: '{1,NULL}' }, 'result_event_ids_check');
    // Accepted or rejected rows say when; a pending one has no decision.
    await bad({ status: 'accepted' }, 'decided_check');
    await bad({ status: 'rejected' }, 'decided_check');
    await bad({ status: 'pending', decided_at: new Date() }, 'decided_check');
    await bad({ status: 'pending', decided_by: aliceId }, 'decided_check');
    await bad({ status: 'pending', final_input: '{}' }, 'decided_check');
    await insertProposal(s, { reason: '' });
    for (const status of ['superseded', 'expired']) await insertProposal(s, { status });
    for (const status of ['accepted', 'rejected']) {
      await insertProposal(s, { status, decided_at: new Date(), decided_by: aliceId });
    }
  });

  it('lets anson_app record a decision and nothing else', async () => {
    const s = await scope();
    const p = await insertProposal(s);
    await q(
      db.app,
      `update proposals set status = 'accepted', decided_by = $2, decided_at = now(),
         decision = '{"fields":["title"]}', final_input = '{"title":"y"}', result_event_ids = $3,
         updated_at = now() where id = $1`,
      [p.id, aliceId, [s.event]],
    );
    const row = (await q(db.app, 'select * from proposals where id = $1', [p.id]))[0] as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({ status: 'accepted', result_event_ids: [String(s.event)] });
    for (const column of ['input', 'preview', 'summary', 'command_name', 'board_id', 'item_id']) {
      await denied(`update proposals set ${column} = ${column} where id = $1`, [p.id]);
    }
  });

  it('has the three partial and plain indexes of design 3.2', async () => {
    const defs = await q<{ indexname: string; indexdef: string }>(
      db.owner,
      `select indexname, indexdef from pg_indexes where tablename = 'proposals'`,
    );
    const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));
    expect(byName.proposals_board_status_idx).toContain('(board_id, status, created_at)');
    expect(byName.proposals_board_item_pending_idx).toContain('(board_id, item_id)');
    expect(byName.proposals_board_item_pending_idx).toMatch(/WHERE \(status = 'pending'/);
    expect(byName.proposals_board_deciding_idx).toContain(
      '(board_id, deciding_action_type, decided_at DESC)',
    );
    expect(byName.proposals_board_deciding_idx).toMatch(/WHERE \(status = ANY|WHERE \(\(status = /);
  });
});

describe('model_calls', () => {
  it('records a call, checks its bounds and indexes it for the daily budget sum', async () => {
    const s = await scope();
    const ok = await insertCall(s);
    expect(ok).toMatchObject({ tokens_in: 100, status: 'ok', error_code: null });
    expect(typeof ok.occurred_at === 'object').toBe(true);
    await insertCall(s, {
      status: 'error',
      error_code: 'provider_timeout',
      tokens_in: 0,
      tokens_out: 0,
    });
    const bad = (over: Record<string, unknown>, constraint: string) =>
      expect(insertCall(s, over)).rejects.toMatchObject({
        code: '23514',
        constraint: `model_calls_${constraint}`,
      });
    await bad({ tier: 'mini' }, 'tier_check');
    for (const tier of ['triage', 'writer', 'planner']) await insertCall(s, { tier });
    // Estimated usage is flagged (7.7); the flag defaults to false and is a real boolean.
    expect(ok.usage_estimated).toBe(false);
    expect((await insertCall(s, { usage_estimated: true })).usage_estimated).toBe(true);
    await bad({ model: '' }, 'model_check');
    await bad({ model: 'm'.repeat(201) }, 'model_check');
    await bad({ tokens_in: -1 }, 'tokens_in_check');
    await bad({ tokens_out: -1 }, 'tokens_out_check');
    await bad({ tokens_cached: -1 }, 'tokens_cached_check');
    await bad({ latency_ms: -1 }, 'latency_ms_check');
    await bad({ status: 'timeout' }, 'status_check');
    await bad({ status: 'ok', error_code: 'provider_timeout' }, 'error_code_check');
    await bad({ status: 'error', error_code: 'Not A Code' }, 'error_code_check');
    await expect(
      insertCall(s, { provider_id: '11111111-1111-4111-8111-111111111111' }),
    ).rejects.toMatchObject({ code: '23503' });
    const idx = await q<{ indexdef: string }>(
      db.owner,
      `select indexdef from pg_indexes where indexname = 'model_calls_board_occurred_idx'`,
    );
    expect(idx[0]?.indexdef).toContain('(board_id, occurred_at)');
  });

  it('keeps a provider that a call used (no delete, even for the owner)', async () => {
    const s = await scope();
    const provider = (
      await insertRow('model_providers', {
        name: 'p6-used',
        kind: 'llm',
        api_format: 'responses',
        base_url: 'http://localhost:11434/v1',
        path: '/responses',
      })
    ).id as string;
    await insertCall(s, { provider_id: provider });
    await expect(
      db.owner.query('delete from model_providers where id = $1', [provider]),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

describe('anson_memory', () => {
  it('limits the text to 500 characters and refuses an empty text (23514)', async () => {
    const s = await scope();
    await insertMemory(s, { text: 'x'.repeat(500) });
    await insertMemory(s, { text: 'é'.repeat(500) });
    for (const text of ['x'.repeat(501), '', ' \t\n', '\r\n  ']) {
      await expect(insertMemory(s, { text })).rejects.toMatchObject({
        code: '23514',
        constraint: 'anson_memory_text_check',
      });
    }
    // Also on update (the text itself never changes through anson_app, but the owner could).
    const row = await insertMemory(s);
    await expect(
      db.owner.query('update anson_memory set text = $1 where id = $2', ['y'.repeat(501), row.id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'anson_memory_text_check' });
  });

  it('checks kind, source, approval and version', async () => {
    const s = await scope();
    const row = await insertMemory(s);
    expect(row).toMatchObject({ version: 1, archived_at: null, approved_by: null });
    for (const kind of ['fact', 'preference', 'working_agreement']) await insertMemory(s, { kind });
    await expect(insertMemory(s, { kind: 'rule' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'anson_memory_kind_check',
    });
    await expect(insertMemory(s, { source: 'model', approved_by: bobId })).rejects.toMatchObject({
      code: '23514',
      constraint: 'anson_memory_source_check',
    });
    // An entry that came from Anson was approved by a person.
    await expect(insertMemory(s, { source: 'anson' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'anson_memory_approved_check',
    });
    await insertMemory(s, { source: 'anson', approved_by: bobId, source_run_id: s.run });
    await expect(insertMemory(s, { version: 0 })).rejects.toMatchObject({
      code: '23514',
      constraint: 'anson_memory_version_check',
    });
    // Forgetting archives and bumps the version; the text stays as it was.
    await q(
      db.app,
      'update anson_memory set archived_at = now(), version = version + 1 where id = $1',
      [row.id],
    );
    await denied('update anson_memory set text = $1 where id = $2', ['new', row.id]);
    await denied('update anson_memory set approved_by = null where id = $1', [row.id]);
  });

  it('has a partial index on the active rows of a board and the planner can use it', async () => {
    const idx = await q<{ indexdef: string; indpred: string | null }>(
      db.owner,
      `select i.indexdef, pg_get_expr(x.indpred, x.indrelid) as indpred
       from pg_indexes i
       join pg_class c on c.relname = i.indexname
       join pg_index x on x.indexrelid = c.oid
       where i.indexname = 'anson_memory_board_active_idx'`,
    );
    expect(idx).toHaveLength(1);
    expect(idx[0]?.indpred).toBe('(archived_at IS NULL)');
    expect(idx[0]?.indexdef).toContain('(board_id)');
    const s = await scope();
    for (let i = 0; i < 3; i++) await insertMemory(s, { text: `entry ${i}` });
    const client = await db.owner.connect();
    try {
      await client.query('begin');
      await client.query('set local enable_seqscan = off');
      const plan = await client.query(
        'explain select id from anson_memory where board_id = $1 and archived_at is null',
        [s.board],
      );
      await client.query('rollback');
      expect(
        plan.rows.map((r: Record<string, string>) => Object.values(r)[0]).join('\n'),
      ).toContain('anson_memory_board_active_idx');
    } finally {
      client.release();
    }
  });
});

describe('append-only tables', () => {
  it('rejects UPDATE and DELETE for the owner role (trigger, 23001) and anson_app (42501)', async () => {
    const s = await scope();
    const call = await insertCall(s);
    const msg = await insertMessage(s);
    await expect(
      db.owner.query('update model_calls set latency_ms = 1 where id = $1', [call.id]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query('delete from model_calls where id = $1', [call.id]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query(`update anson_messages set role = 'assistant' where id = $1`, [msg.id]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query('delete from anson_messages where id = $1', [msg.id]),
    ).rejects.toMatchObject({ code: '23001' });
    await denied('update model_calls set latency_ms = 1 where id = $1', [call.id]);
    await denied('delete from model_calls where id = $1', [call.id]);
    await denied(`update anson_messages set role = 'assistant' where id = $1`, [msg.id]);
    await denied('delete from anson_messages where id = $1', [msg.id]);
    await denied('truncate model_calls');
    await denied('truncate anson_messages');
    expect(await q(db.app, 'select 1 from model_calls where id = $1', [call.id])).toHaveLength(1);
    expect(await q(db.app, 'select 1 from anson_messages where id = $1', [msg.id])).toHaveLength(1);
  });

  it('carries the forbid_update_delete trigger on exactly those two tables', async () => {
    const rows = await q<{ relname: string }>(
      db.owner,
      `select distinct c.relname from pg_trigger t
       join pg_proc p on p.oid = t.tgfoid join pg_class c on c.oid = t.tgrelid
       where p.proname = 'forbid_update_delete' and not t.tgisinternal and c.relname = any($1)`,
      [NEW_TABLES],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...APPEND_ONLY].sort());
  });
});

describe('grants of the new tables, read from the catalog', () => {
  it('gives anson_app SELECT and INSERT on every table, and never DELETE, TRUNCATE or more', async () => {
    const rows = await q<{ table_name: string; privilege_type: string }>(
      db.owner,
      `select table_name, privilege_type from information_schema.table_privileges
       where grantee = 'anson_app' and table_name = any($1) order by 1, 2`,
      [NEW_TABLES],
    );
    expect(rows).toEqual(
      [...NEW_TABLES].sort().flatMap((table_name) => [
        { table_name, privilege_type: 'INSERT' },
        { table_name, privilege_type: 'SELECT' },
      ]),
    );
  });

  it('grants column UPDATE on every table except the append-only ones, with the intended columns', async () => {
    const rows = await q<{ table_name: string; column_name: string }>(
      db.owner,
      `select table_name, column_name from information_schema.column_privileges
       where grantee = 'anson_app' and privilege_type = 'UPDATE' and table_name = any($1)
       order by 1, 2`,
      [NEW_TABLES],
    );
    const byTable: Record<string, string[]> = {};
    for (const r of rows) (byTable[r.table_name] ??= []).push(r.column_name);
    expect(Object.keys(byTable).sort()).toEqual(
      NEW_TABLES.filter((t) => !APPEND_ONLY.includes(t)).sort(),
    );
    expect(byTable).toEqual({
      anson_conversations: ['archived_at', 'title', 'touched_retro'],
      anson_memory: ['archived_at', 'version'],
      anson_runs: [
        'error_code',
        'finished_at',
        'number_check',
        'status',
        'steps',
        'tokens_cached',
        'tokens_in',
        'tokens_out',
        'touched_retro',
        'writes',
      ],
      autonomy_settings: ['level', 'updated_at', 'updated_by'],
      autonomy_suggestions: ['decided_at', 'decided_by', 'snooze_until', 'status'],
      proposals: [
        'decided_at',
        'decided_by',
        'decision',
        'final_input',
        'result_event_ids',
        'status',
        'updated_at',
      ],
    });
    // Identity columns and board_id never change on any table.
    for (const table of NEW_TABLES) {
      expect(
        rows.filter((r) => r.table_name === table && ['id', 'board_id'].includes(r.column_name)),
      ).toEqual([]);
    }
  });

  it.each(NEW_TABLES)('denies anson_app DELETE, TRUNCATE and DDL on %s', async (table) => {
    await denied(`delete from ${table}`);
    await denied(`truncate ${table}`);
    await denied(`alter table ${table} add column probe int`);
    await denied(`alter table ${table} disable trigger all`);
    await denied(`drop table ${table}`);
  });

  it('lets anson_app SELECT and INSERT where intended', async () => {
    const s = await scope();
    await insertRow('autonomy_settings', {
      board_id: s.board,
      action_type: 'rank_item',
      level: 'auto',
    });
    await insertRow('autonomy_suggestions', {
      board_id: s.board,
      action_type: 'rank_item',
      to_level: 'auto',
      stats: { window: 10, approved: 10, rate: 1 },
    });
    await insertProposal(s);
    await insertMemory(s);
    await insertCall(s);
    await insertMessage(s);
    for (const table of NEW_TABLES) {
      const rows = await q(db.app, `select 1 from ${table} where board_id = $1`, [s.board]);
      expect(rows.length).toBeGreaterThan(0);
    }
    expect(bobId).not.toBe(aliceId);
  });

  it('keeps every earlier migration as shipped (names and checksums of 0001 to 0005)', async () => {
    const rows = await q<{ version: number; name: string; checksum: string }>(
      db.owner,
      'select version, name, checksum from schema_migrations where version <= 5 order by 1',
    );
    // Pinned: an applied migration never changes (a fix is a new file).
    expect(rows.map((r) => [r.version, r.name, r.checksum])).toEqual([
      [1, 'init', '3fb6c9b942b54645ab9b124300d7f22ffb9e88ce13f63728ff72023443c0cc41'],
      [2, 'boards', 'f9f024bcd3c9c078789a344df23b5a1749602552d8cd7d81c567836a3218133d'],
      [
        3,
        'items_sprints_events',
        'ee78a103c4ce23fbc8d0b4e2140699c6ba588dccb2b5397e91bebaa7e57c6e33',
      ],
      [
        4,
        'events_actor_indexes',
        '8f84ca5ef5d0768e9e85290ea041265b784e38fc9ee550e9fe6f910293d2f93a',
      ],
      [5, 'providers', '9b6c864fb5d7753f7306459c47217fd943fcb3d7680f09e0f908397ec76262db'],
    ]);
    // And the files on disk still hash to what was applied.
    for (const r of rows) {
      const file = `${String(r.version).padStart(4, '0')}_${r.name}.sql`;
      const bytes = await fs.readFile(path.join(MIGRATIONS_DIR, file));
      const sum = createHash('sha256')
        .update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
        .digest('hex');
      expect([file, sum]).toEqual([file, r.checksum]);
    }
  });
});
