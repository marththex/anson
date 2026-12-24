// Tests migrations/0005_providers.sql (model_providers, model_tiers; plan task P3-04).
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { encrypt } from '../../src/server/security/crypto';
import { runMigrations } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import type { PoolClient } from 'pg';
import { devRoot } from '../../scripts/embedded-pg';
import type { TestDb } from '../support/db';
import { createTestDb, TEST_APP_PASSWORD, urlForDatabase } from '../support/db';

const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');
const FILE = '0005_providers.sql';
const TABLES = ['model_providers', 'model_tiers'];

let db: TestDb;

const q = <R extends object = Record<string, unknown>>(
  pool: Pool,
  text: string,
  params: unknown[] = [],
): Promise<R[]> => pool.query(text, params).then((r) => r.rows as R[]);

const denied = (sql: string): Promise<void> =>
  expect(db.app.query(sql)).rejects.toMatchObject({ code: '42501' });

const failsWith = (code: string, sql: string, params: unknown[] = []): Promise<void> =>
  expect(db.app.query(sql, params)).rejects.toMatchObject({ code });

let seq = 0;
/** Inserts a provider as anson_app from the SQL column names; the unlisted ones take defaults. */
async function insertProvider(
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  seq += 1;
  const values: Record<string, unknown> = {
    name: `provider ${seq}`,
    kind: 'llm',
    api_format: 'chat_completions',
    base_url: 'http://localhost:11434/v1',
    path: '/chat/completions',
    ...over,
  };
  const cols = Object.keys(values);
  const rows = await q(
    db.app,
    `insert into model_providers (${cols.join(', ')})
     values (${cols.map((_c, i) => `$${i + 1}`).join(', ')}) returning *`,
    Object.values(values),
  );
  return rows[0] as Record<string, unknown>;
}

async function insertTier(
  tier: string,
  providerId: string,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const values: Record<string, unknown> = {
    tier,
    provider_id: providerId,
    model: 'qwen3:14b',
    reasoning_effort: 'none',
    max_output_tokens: 4096,
    ...over,
  };
  const cols = Object.keys(values);
  const rows = await q(
    db.app,
    `insert into model_tiers (${cols.join(', ')})
     values (${cols.map((_c, i) => `$${i + 1}`).join(', ')}) returning *`,
    Object.values(values),
  );
  return rows[0] as Record<string, unknown>;
}

/** Tier rows survive across tests, so each test that needs one clears it as the owner. */
async function resetTiers(): Promise<void> {
  await db.owner.query('delete from model_tiers');
}

beforeAll(async () => {
  db = await createTestDb({ max: 3 });
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('migration 0005 on top of 0004', () => {
  let fixtureDir = '';
  let admin: Pool;

  beforeAll(async () => {
    admin = createPool(db.ownerUrl, { max: 1 });
    const root = devRoot();
    await fs.mkdir(root, { recursive: true });
    fixtureDir = await fs.mkdtemp(path.join(root, 'm0005-fixtures-'));
  });

  afterAll(async () => {
    await admin?.end();
    if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it('applies after 0004, records its checksum, and is a no-op twice', async () => {
    const name = `t_m0005_${randomBytes(6).toString('hex')}`;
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
    expect(earlier).toHaveLength(4);
    expect(earlier[3]).toBe('0004_events_actor_indexes.sql');
    for (const file of earlier) {
      await fs.copyFile(path.join(MIGRATIONS_DIR, file), path.join(fixtureDir, file));
    }
    expect((await run()).applied).toEqual(earlier);
    await fs.copyFile(path.join(MIGRATIONS_DIR, FILE), path.join(fixtureDir, FILE));
    const second = await run();
    expect(second.applied).toEqual([FILE]);
    expect(second.line).toBe('1 applied, 4 already applied');
    expect((await run()).applied).toEqual([]);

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
      expect(rows).toHaveLength(5);
      expect(rows[4]).toEqual({ version: 5, name: 'providers', checksum });
      // No seed rows: the setup flow creates providers and tiers.
      expect(await q(pool, 'select 1 from model_providers')).toEqual([]);
      expect(await q(pool, 'select 1 from model_tiers')).toEqual([]);
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('issues no DELETE or TRUNCATE and leaves 0004 as shipped', async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, FILE), 'utf8');
    expect(sql).not.toMatch(/\bdelete\s+from\b/i);
    expect(sql).not.toMatch(/\btruncate\s+(table\s+)?["\w]/i);
    const old = await fs.readFile(
      path.join(MIGRATIONS_DIR, '0004_events_actor_indexes.sql'),
      'utf8',
    );
    expect(old).toContain('events_board_actor_idx');
  });
});

describe('schema of model_providers and model_tiers', () => {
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

  it('has the columns of design 3.2 for model_providers', async () => {
    expect(await columnsOf('model_providers')).toEqual({
      id: 'uuid = gen_random_uuid()',
      name: 'text',
      kind: 'text',
      api_format: 'text',
      base_url: 'text',
      path: 'text',
      auth_header: "text = 'Authorization'::text",
      auth_scheme: "text = 'Bearer'::text",
      secret_enc: 'bytea?',
      extra_headers_enc: 'bytea?',
      extra_body: "jsonb = '{}'::jsonb",
      omit_fields: "ARRAY = '{}'::text[]",
      stream_format: "text = 'auto'::text",
      timeout_ms: 'integer = 120000',
      max_retries: 'integer = 2',
      reasoning_passback_field: 'text?',
      capabilities: "jsonb = '{}'::jsonb",
      created_at: 'timestamp with time zone = now()',
      updated_at: 'timestamp with time zone = now()',
      archived_at: 'timestamp with time zone?',
    });
  });

  it('has the columns of design 3.2 for model_tiers, with reasoning_effort_supported', async () => {
    expect(await columnsOf('model_tiers')).toEqual({
      tier: 'text',
      provider_id: 'uuid',
      model: 'text',
      reasoning_effort: 'text',
      max_output_tokens: 'integer',
      context_window: 'integer = 32768',
      json_schema_mode: 'text?',
      detected_context: 'integer?',
      reasoning_effort_supported: 'boolean?',
      created_at: 'timestamp with time zone = now()',
      updated_at: 'timestamp with time zone = now()',
    });
  });

  it('keys tiers by name and points them at a provider that cannot be deleted', async () => {
    const pk = await q<{ column_name: string }>(
      db.owner,
      `select a.attname as column_name from pg_index i
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = 'model_tiers'::regclass and i.indisprimary`,
    );
    expect(pk).toEqual([{ column_name: 'tier' }]);
    const fk = await q<{ confdeltype: string; confrelid: string }>(
      db.owner,
      `select confdeltype, confrelid::regclass::text as confrelid from pg_constraint
       where conrelid = 'model_tiers'::regclass and contype = 'f'`,
    );
    expect(fk).toEqual([{ confdeltype: 'r', confrelid: 'model_providers' }]);
  });
});

describe('secrets are stored as bytea only', () => {
  // Columns whose name suggests a secret and that are not bytea, each with the reason they are fine.
  const ALLOWED_NON_BYTEA = new Map<string, string>([
    ['users.password_hash', 'argon2id hash, not the password'],
    ['sessions.csrf_token', 'per-session CSRF value, sent to the page by design'],
    ['instance_settings.key', 'a settings key name'],
    ['boards.key', 'the board key prefix such as DEMO'],
    ['items.key', 'the item key such as DEMO-12'],
    ['model_providers.auth_header', 'the name of the auth header, not a value'],
    ['model_providers.auth_scheme', 'the scheme word such as Bearer, not a value'],
  ]);
  // Name-based, so it only catches columns that are named like a secret. The free-form jsonb
  // columns (extra_body, capabilities, instance_settings.value) are covered by the app's validation
  // (P3-11), not by this test. 'pass(?!back)' skips reasoning_passback_field.
  const SUSPECT =
    /secret|key|token|password|passwd|pass(?!back)|pwd|credential|header|auth_|bearer|cookie|private|signature/i;
  // Numbers cannot hold a secret (token budgets, max_output_tokens), so only text-like types count.
  const NUMERIC = /^(integer|bigint|smallint|numeric|real|double precision|boolean)$/;

  it('has no plaintext secret column anywhere in the schema', async () => {
    const rows = await q<{ table_name: string; column_name: string; data_type: string }>(
      db.owner,
      `select table_name, column_name, data_type from information_schema.columns
       where table_schema = 'public' order by 1, 2`,
    );
    const offenders = rows
      .filter(
        (r) => SUSPECT.test(r.column_name) && r.data_type !== 'bytea' && !NUMERIC.test(r.data_type),
      )
      .map((r) => `${r.table_name}.${r.column_name}`)
      .filter((name) => !ALLOWED_NON_BYTEA.has(name));
    expect(offenders).toEqual([]);
    // Every allow-list entry still exists, so the list cannot go stale.
    const names = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
    expect([...ALLOWED_NON_BYTEA.keys()].filter((n) => !names.has(n))).toEqual([]);
  });

  it('makes secret_enc and extra_headers_enc nullable bytea', async () => {
    const rows = await q<{ column_name: string; data_type: string; is_nullable: string }>(
      db.owner,
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_name = 'model_providers' and column_name like '%\\_enc' order by 1`,
    );
    expect(rows).toEqual([
      { column_name: 'extra_headers_enc', data_type: 'bytea', is_nullable: 'YES' },
      { column_name: 'secret_enc', data_type: 'bytea', is_nullable: 'YES' },
    ]);
  });

  it('stores values in the v1 envelope of design 9.6, as written by encrypt()', async () => {
    const sealed = (text: string): Buffer => {
      const out = encrypt(text, Buffer.alloc(32, 7));
      if (!out.ok) throw new Error('encrypt failed');
      return Buffer.from(out.value, 'latin1');
    };
    const secret = sealed('sk-live-0123456789');
    const headers = sealed('{"api-key":"k"}');
    const row = await insertProvider({ secret_enc: secret, extra_headers_enc: headers });
    expect((row.secret_enc as Buffer).equals(secret)).toBe(true);
    expect((row.extra_headers_enc as Buffer).equals(headers)).toBe(true);
    // The shortest possible value: 12-byte IV (16 chars), 1-byte ciphertext (4), 16-byte tag (24).
    const shortest = sealed('x');
    expect(shortest.length).toBe(49);
    await insertProvider({ secret_enc: shortest });
  });

  it('rejects a plaintext key, an empty blob, a wrong prefix and a short or huge value (23514)', async () => {
    const row = await insertProvider();
    const sealed = (encrypt('x', Buffer.alloc(32, 7)) as { value: string }).value;
    const bad = [
      Buffer.from('sk-plaintext-key'),
      Buffer.from('sk-' + 'a'.repeat(60)),
      Buffer.alloc(0),
      Buffer.from(sealed.replace(/^v1:/, 'v2:'), 'latin1'),
      Buffer.from(sealed.slice(0, 48), 'latin1'),
      Buffer.from('v1:' + 'A'.repeat(70_000), 'latin1'),
      randomBytes(60),
    ];
    for (const value of bad) {
      for (const column of ['secret_enc', 'extra_headers_enc']) {
        await failsWith('23514', `update model_providers set ${column} = $1 where id = $2`, [
          value,
          row.id,
        ]);
      }
    }
  });
});

describe('model_providers', () => {
  it('stores a provider with the design defaults', async () => {
    const row = await insertProvider();
    expect(row).toMatchObject({
      kind: 'llm',
      api_format: 'chat_completions',
      auth_header: 'Authorization',
      auth_scheme: 'Bearer',
      secret_enc: null,
      extra_headers_enc: null,
      extra_body: {},
      omit_fields: [],
      stream_format: 'auto',
      timeout_ms: 120000,
      max_retries: 2,
      reasoning_passback_field: null,
      capabilities: {},
      archived_at: null,
    });
    expect(row.updated_at).toBeInstanceOf(Date);
  });

  it('keeps names unique', async () => {
    await insertProvider({ name: 'dup' });
    await expect(insertProvider({ name: 'dup' })).rejects.toMatchObject({ code: '23505' });
  });

  it('accepts the boundary values and the other format, kind and stream choices', async () => {
    await insertProvider({
      name: 'x'.repeat(100),
      kind: 'transcription',
      api_format: 'responses',
      base_url: 'https://api.example.com',
      path: '',
      auth_header: 'api-key',
      auth_scheme: '',
      stream_format: 'ndjson',
      timeout_ms: 1000,
      max_retries: 0,
      extra_body: { a: 1 },
      omit_fields: ['store', 'user'],
      reasoning_passback_field: 'reasoning',
      capabilities: { toolCallsReliable: true, jsonSchemaMode: 'native', streaming: 'sse' },
    });
    await insertProvider({ stream_format: 'sse', timeout_ms: 3_600_000, max_retries: 10 });
    await insertProvider({ stream_format: 'off', reasoning_passback_field: '' });
  });

  it.each([
    ['name', ''],
    ['name', 'x'.repeat(101)],
    ['kind', 'embedding'],
    ['api_format', 'completions'],
    ['base_url', 'localhost:11434'],
    ['base_url', 'ftp://host/v1'],
    ['base_url', 'http://has space'],
    ['base_url', 'https://user:key@api.example.com/v1'],
    ['base_url', 'https://key@api.example.com'],
    ['base_url', 'https://api.example.com/v1?key=abc'],
    ['base_url', 'https://api.example.com/v1#frag'],
    ['path', 'chat/completions'],
    ['path', '/a b'],
    ['path', '/chat/completions#frag'],
    ['path', '/chat/completions?api-version=1#frag'],
    ['path', '/chat/completions?key=abc'],
    ['path', '/chat/completions?api-key=abc'],
    ['path', '/chat/completions?api_key=abc'],
    ['path', '/chat/completions?api-version=1&token=abc'],
    ['path', '/chat/completions?Signature=abc'],
    ['path', '/chat/completions?KEY=abc'],
    ['path', '/chat/completions?API-KEY=abc'],
    ['path', '/chat/completions?API_KEY=abc'],
    ['path', '/chat/completions?x=1&TOKEN=abc'],
    ['path', '/chat/completions?SIGNATURE=abc'],
    ['path', '/chat/completions?sig=abc'],
    ['path', '/chat/completions?x-api-key=abc'],
    ['path', '/chat/completions?access_token=abc'],
    ['path', '/chat/completions?client_secret=abc'],
    ['path', '/chat/completions?password=abc'],
    ['path', '/chat/completions?authorization=abc'],
    ['path', '/chat/completions?code=abc'],
    ['auth_header', ''],
    ['auth_header', 'X Key'],
    ['auth_header', 'X:Key'],
    ['auth_scheme', 'Bearer token'],
    ['stream_format', 'websocket'],
    ['timeout_ms', 999],
    ['timeout_ms', 3_600_001],
    ['max_retries', -1],
    ['max_retries', 11],
    ['extra_body', '[]'],
    ['extra_body', '"text"'],
    ['capabilities', '[]'],
    ['extra_body', { a: 'x'.repeat(70_000) }],
    ['capabilities', { a: 'x'.repeat(70_000) }],
    ['omit_fields', Array.from({ length: 101 }, (_v, i) => `f${i}`)],
    ['reasoning_passback_field', 'x'.repeat(101)],
  ])('rejects %s = %j (23514)', async (column, value) => {
    await expect(insertProvider({ [column]: value })).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects null in required columns and in omit_fields', async () => {
    for (const column of ['kind', 'api_format', 'base_url', 'path', 'auth_header', 'extra_body']) {
      await expect(insertProvider({ [column]: null })).rejects.toMatchObject({ code: '23502' });
    }
    await failsWith(
      '23514',
      `insert into model_providers (name, kind, api_format, base_url, path, omit_fields)
       values ('has null field', 'llm', 'responses', 'http://h', '/r', array['a', null])`,
    );
  });

  it('lets anson_app archive and edit a provider', async () => {
    const row = await insertProvider();
    const res = await db.app.query(
      `update model_providers set archived_at = now(), updated_at = now(),
         capabilities = '{"streaming":"sse"}'::jsonb, name = 'renamed ' || id::text where id = $1`,
      [row.id],
    );
    expect(res.rowCount).toBe(1);
  });
});

describe('model_tiers', () => {
  beforeEach(resetTiers);

  it('stores the three tiers with the design defaults', async () => {
    const p = (await insertProvider()).id as string;
    const first = await insertTier('triage', p);
    expect(first).toMatchObject({
      context_window: 32768,
      json_schema_mode: null,
      detected_context: null,
      reasoning_effort_supported: null,
    });
    await insertTier('writer', p, { reasoning_effort: 'low' });
    await insertTier('planner', p, { reasoning_effort: 'medium' });
    const rows = await q(db.app, 'select tier from model_tiers order by tier');
    expect(rows).toEqual([{ tier: 'planner' }, { tier: 'triage' }, { tier: 'writer' }]);
  });

  it('allows one row per tier and only the three tier names', async () => {
    const p = (await insertProvider()).id as string;
    await insertTier('triage', p);
    await expect(insertTier('triage', p)).rejects.toMatchObject({ code: '23505' });
    await expect(insertTier('fast', p)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the boundary values', async () => {
    const p = (await insertProvider()).id as string;
    await insertTier('triage', p, {
      reasoning_effort: 'high',
      max_output_tokens: 1,
      context_window: 1024,
      json_schema_mode: 'native',
      detected_context: 1,
      reasoning_effort_supported: false,
      model: 'm'.repeat(200),
    });
    await insertTier('writer', p, {
      max_output_tokens: 1_000_000,
      context_window: 10_000_000,
      json_schema_mode: 'prompt_only',
      detected_context: 10_000_000,
      reasoning_effort_supported: true,
    });
  });

  it.each([
    ['model', ''],
    ['model', 'm'.repeat(201)],
    ['reasoning_effort', 'extreme'],
    ['max_output_tokens', 0],
    ['max_output_tokens', 1_000_001],
    ['context_window', 1023],
    ['context_window', 10_000_001],
    ['json_schema_mode', 'strict'],
    ['detected_context', 0],
  ])('rejects %s = %j (23514)', async (column, value) => {
    const p = (await insertProvider()).id as string;
    await expect(insertTier('triage', p, { [column]: value })).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('requires a provider, a model, an effort and an output limit', async () => {
    const p = (await insertProvider()).id as string;
    for (const column of ['provider_id', 'model', 'reasoning_effort', 'max_output_tokens']) {
      await expect(insertTier('triage', p, { [column]: null })).rejects.toMatchObject({
        code: '23502',
      });
    }
    await expect(
      insertTier('triage', '11111111-1111-4111-8111-111111111111'),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('refuses to delete a provider that a tier uses, even for the owner role', async () => {
    const p = (await insertProvider()).id as string;
    await insertTier('triage', p);
    await expect(
      db.owner.query('delete from model_providers where id = $1', [p]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('accepts a path with a version query, as Azure OpenAI deployments need', async () => {
    await insertProvider({ path: '/chat/completions?api-version=2024-02-01' });
    await insertProvider({
      path: '/openai/deployments/x/chat/completions?api-version=2024-10-21',
    });
    await insertProvider({ path: '/v1/chat/completions?api-version=2024-10-21&deployment=gpt' });
  });

  it('accepts a base_url with a port, an IPv6 host or a path, and an at sign after the host', async () => {
    await insertProvider({ base_url: 'http://[::1]:11434/v1' });
    await insertProvider({ base_url: 'https://api.example.com/v1/@scope' });
  });

  it('only maps a tier to an llm provider, on insert and on update', async () => {
    const voice = (await insertProvider({ kind: 'transcription' })).id as string;
    const llm = (await insertProvider()).id as string;
    await expect(insertTier('triage', voice)).rejects.toMatchObject({ code: '23514' });
    await insertTier('triage', llm);
    await failsWith('23514', 'update model_tiers set provider_id = $1 where tier = $2', [
      voice,
      'triage',
    ]);
    // A provider a tier uses cannot be turned into a transcription provider either.
    await failsWith('23514', `update model_providers set kind = 'transcription' where id = $1`, [
      llm,
    ]);
    // An unused one can.
    const spare = (await insertProvider()).id as string;
    const res = await db.app.query(
      `update model_providers set kind = 'transcription' where id = $1`,
      [spare],
    );
    expect(res.rowCount).toBe(1);
  });

  it('refuses an archived provider for a tier, and archiving a provider that a tier uses', async () => {
    const archived = (await insertProvider({ archived_at: new Date() })).id as string;
    await expect(insertTier('triage', archived)).rejects.toMatchObject({ code: '23514' });
    const used = (await insertProvider()).id as string;
    await insertTier('writer', used);
    await failsWith('23514', 'update model_providers set archived_at = now() where id = $1', [
      used,
    ]);
    await failsWith('23514', "update model_tiers set provider_id = $1 where tier = 'writer'", [
      archived,
    ]);
    // Moving the tier away frees the old provider, and an unused one archives and unarchives.
    const other = (await insertProvider()).id as string;
    await db.app.query("update model_tiers set provider_id = $1 where tier = 'writer'", [other]);
    await db.app.query('update model_providers set archived_at = now() where id = $1', [used]);
    await db.app.query('update model_providers set archived_at = null where id = $1', [used]);
  });

  it('lets anson_app overwrite a tier mapping and record probe results', async () => {
    const a = (await insertProvider()).id as string;
    const b = (await insertProvider()).id as string;
    await insertTier('planner', a);
    const res = await db.app.query(
      `update model_tiers set provider_id = $1, model = 'other', reasoning_effort = 'medium',
         detected_context = 12000, reasoning_effort_supported = false, json_schema_mode = 'prompt_only',
         updated_at = now() where tier = 'planner'`,
      [b],
    );
    expect(res.rowCount).toBe(1);
  });
});

describe('concurrent tier mapping and provider changes', () => {
  beforeEach(resetTiers);

  type Step = (provider: string, client: PoolClient) => Promise<unknown>;
  const mapTier: Step = (provider, client) =>
    client.query(
      `insert into model_tiers (tier, provider_id, model, reasoning_effort, max_output_tokens)
       values ('triage', $1, 'm', 'none', 100)`,
      [provider],
    );
  const makeTranscription: Step = (provider, client) =>
    client.query(`update model_providers set kind = 'transcription' where id = $1`, [provider]);
  const archive: Step = (provider, client) =>
    client.query(`update model_providers set archived_at = now() where id = $1`, [provider]);

  /** Resolves once the backend `pid` waits for a lock another transaction holds. */
  async function waitUntilBlocked(pid: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await q(
        db.owner,
        'select 1 from pg_locks where pid = $1 and not granted limit 1',
        [pid],
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the second transaction never blocked');
  }

  /** Transaction 1 runs `first` and stays open; transaction 2 runs `second`, which must block until
   * transaction 1 commits and then fail with check_violation on the committed state. */
  async function race(first: Step, second: Step): Promise<string> {
    const provider = (await insertProvider()).id as string;
    const c1 = await db.owner.connect();
    const c2 = await db.owner.connect();
    try {
      const pid2 = Number(
        ((await c2.query('select pg_backend_pid() as pid')).rows[0] as { pid: number }).pid,
      );
      await c1.query('begin');
      await c2.query('begin');
      await first(provider, c1);
      const outcome = second(provider, c2).then(
        () => ({ code: 'ok' }),
        (e: { code?: string }) => ({ code: e.code ?? 'unknown' }),
      );
      await waitUntilBlocked(pid2);
      await c1.query('commit');
      expect(await outcome).toEqual({ code: '23514' });
      await c2.query('rollback');
      return provider;
    } finally {
      await c1.query('rollback').catch(() => undefined);
      await c2.query('rollback').catch(() => undefined);
      c1.release();
      c2.release();
    }
  }

  const providerRow = async (id: string) =>
    (
      await q(
        db.owner,
        'select kind, archived_at is not null as archived from model_providers where id = $1',
        [id],
      )
    )[0];
  const tierCount = async (id: string) =>
    (await q(db.owner, 'select 1 from model_tiers where provider_id = $1', [id])).length;

  it('tier insert first, then a kind change: the change waits, then fails', async () => {
    const id = await race(mapTier, makeTranscription);
    expect(await providerRow(id)).toEqual({ kind: 'llm', archived: false });
    expect(await tierCount(id)).toBe(1);
  });

  it('kind change first, then a tier insert: the insert waits, then fails', async () => {
    const id = await race(makeTranscription, mapTier);
    expect(await providerRow(id)).toEqual({ kind: 'transcription', archived: false });
    expect(await tierCount(id)).toBe(0);
  });

  it('tier insert first, then archiving: the archive waits, then fails', async () => {
    const id = await race(mapTier, archive);
    expect(await providerRow(id)).toEqual({ kind: 'llm', archived: false });
    expect(await tierCount(id)).toBe(1);
  });

  it('archiving first, then a tier insert: the insert waits, then fails', async () => {
    const id = await race(archive, mapTier);
    expect(await providerRow(id)).toEqual({ kind: 'llm', archived: true });
    expect(await tierCount(id)).toBe(0);
  });
});

describe('grants of the new tables, read from the catalog', () => {
  it('gives anson_app SELECT, INSERT and UPDATE, and nothing else', async () => {
    const rows = await q<{ table_name: string; privilege_type: string }>(
      db.owner,
      `select table_name, privilege_type from information_schema.table_privileges
       where grantee = 'anson_app' and table_name = any($1) order by 1, 2`,
      [TABLES],
    );
    expect(rows).toEqual(
      TABLES.slice()
        .sort()
        .flatMap((table_name) =>
          ['INSERT', 'SELECT', 'UPDATE'].map((privilege_type) => ({ table_name, privilege_type })),
        ),
    );
  });

  it.each(TABLES)('denies anson_app DELETE, TRUNCATE and DDL on %s', async (table) => {
    await denied(`delete from ${table}`);
    await denied(`truncate ${table}`);
    await denied(`alter table ${table} add column probe int`);
    await denied(`alter table ${table} disable trigger all`);
    await denied(`drop table ${table}`);
  });
});
