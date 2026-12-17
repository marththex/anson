import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { runMigrations } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';

const OWNER_URL = process.env.DATABASE_URL as string;
const PASSWORD = 'itest-0001-App-Pw-9k';
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');
const ARGON = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
// Only 0001 is migrated (from a copy), so later migrations never change these assertions.
let fixtureDir = '';

const MUTABLE = ['users', 'sessions', 'invites', 'password_resets', 'instance_settings'];
const APPEND_ONLY = ['audit_log'];
const ALL_TABLES = [...MUTABLE, ...APPEND_ONLY, 'schema_migrations'];

let admin: Pool;
let database: string;
let owner: Pool;
let app: pg.Client;
const created: string[] = [];

function urlFor(db: string, user?: { name: string; password: string }): string {
  const url = new URL(OWNER_URL);
  url.pathname = `/${db}`;
  if (user) {
    url.username = encodeURIComponent(user.name);
    url.password = encodeURIComponent(user.password);
  }
  return url.toString();
}

async function newDatabase(): Promise<string> {
  const name = `t_m0001_${randomBytes(6).toString('hex')}`;
  await admin.query(`create database ${name}`);
  created.push(name);
  return name;
}

async function migrateReal(db: string): Promise<{ applied: string[]; line: string }> {
  const result = await runMigrations({
    databaseUrl: urlFor(db),
    appPassword: PASSWORD,
    migrationsDir: fixtureDir,
  });
  if (!result.ok) throw new Error(`migrate failed: ${result.error.message}`);
  return result.value;
}

/** Connects as anson_app. The role is cluster-wide and other test files reset its password, so a
 * rejected login re-runs the (idempotent) migration to set it again. A connected session is not
 * affected by later password changes. */
async function connectApp(db: string): Promise<pg.Client> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({
      connectionString: urlFor(db, { name: 'anson_app', password: PASSWORD }),
    });
    try {
      await client.connect();
      return client;
    } catch (e) {
      await client.end().catch(() => undefined);
      if (attempt >= 5 || (e as { code?: string }).code !== '28P01') throw e;
      await migrateReal(db);
    }
  }
}

/** Expects the statement to fail as anson_app with a Postgres error code. */
async function expectDenied(sql: string, params: unknown[] = []): Promise<void> {
  await expect(app.query(sql, params)).rejects.toMatchObject({ code: '42501' });
}

async function ownerRows<R extends pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<R[]> {
  return (await owner.query<R>(text, params)).rows;
}

function hash(): Buffer {
  return randomBytes(32);
}

const HOUR = '2026-12-16T10:00:00Z';
const LATER = '2026-12-17T10:00:00Z';

async function insertUser(
  username: string,
  extra: { email?: string | null; kind?: string; role?: string; password?: string | null } = {},
): Promise<string> {
  const res = await app.query<{ id: string }>(
    `insert into users (kind, username, email, display_name, password_hash, role)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [
      extra.kind ?? 'human',
      username,
      extra.email ?? null,
      `Name of ${username}`,
      extra.password === undefined ? ARGON : extra.password,
      extra.role ?? 'user',
    ],
  );
  return (res.rows[0] as { id: string }).id;
}

beforeAll(async () => {
  admin = createPool(OWNER_URL, { max: 2, connectionTimeoutMillis: 120_000 });
  const root = path.join(process.cwd(), '.anson-dev');
  await fs.mkdir(root, { recursive: true });
  fixtureDir = await fs.mkdtemp(path.join(root, 'm0001-fixtures-'));
  await fs.copyFile(
    path.join(MIGRATIONS_DIR, '0001_init.sql'),
    path.join(fixtureDir, '0001_init.sql'),
  );
  database = await newDatabase();
  await migrateReal(database);
  owner = createPool(urlFor(database), { max: 2 });
  app = await connectApp(database);
}, 120_000);

afterAll(async () => {
  await app?.end().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await Promise.all(
    created.map((name) => admin.query(`drop database if exists ${name} with (force)`)),
  );
  await admin.end();
  if (fixtureDir !== '') await fs.rm(fixtureDir, { recursive: true, force: true });
}, 120_000);

describe('migration 0001 on a fresh database', () => {
  it('applies once and is a no-op on a second run, without duplicating the Anson row', async () => {
    const db = await newDatabase();
    const first = await migrateReal(db);
    expect(first.applied).toContain('0001_init.sql');
    const second = await migrateReal(db);
    expect(second.applied).toEqual([]);
    expect(second.line).toMatch(/^0 applied, \d+ already applied$/);
    const pool = createPool(urlFor(db), { max: 1 });
    try {
      const rows = await pool.query(`select id from users where kind = 'anson'`);
      expect(rows.rows).toHaveLength(1);
      const migrations = await pool.query('select version, name from schema_migrations');
      expect(migrations.rows[0]).toEqual({ version: 1, name: 'init' });
    } finally {
      await pool.end();
    }
  });

  it('creates exactly the Phase 1 tables plus schema_migrations, and does not define the latter', async () => {
    const rows = await ownerRows<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([...ALL_TABLES].sort());
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
    expect(sql).not.toMatch(/create\s+table[^;]*schema_migrations/i);
    expect(sql).not.toMatch(/\bcreate\s+extension\b/i);
    expect(sql).not.toMatch(/\bcitext\b/i);
    const extensions = await ownerRows<{ extname: string }>('select extname from pg_extension');
    expect(extensions.map((e) => e.extname)).toEqual(['plpgsql']);
  });

  it('stores no IP address or user agent column anywhere (REQ-ACC-08)', async () => {
    const rows = await ownerRows<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns where table_schema = 'public'`,
    );
    const bad = rows.filter((r) =>
      /(^|_)(ip|ips|ip_address|user_agent|useragent|ua|remote_addr|inet)(_|$)/i.test(r.column_name),
    );
    expect(bad).toEqual([]);
    const types = await ownerRows<{ column_name: string }>(
      `select column_name from information_schema.columns
       where table_schema = 'public' and data_type in ('inet', 'cidr', 'macaddr')`,
    );
    expect(types).toEqual([]);
  });

  it('contains no DELETE or TRUNCATE statements', async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
    expect(sql).not.toMatch(/\bdelete\s+from\b/i);
    expect(sql).not.toMatch(/\btruncate\s+(table\s+)?["\w]/i);
  });
});

describe('the Anson user', () => {
  it('exists with the fixed id, kind anson and no password', async () => {
    const rows = await ownerRows<{
      id: string;
      kind: string;
      username: string;
      password_hash: string | null;
      role: string;
      is_active: boolean;
      display_name: string;
    }>(`select * from users where id = $1`, [ANSON_ID]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'anson',
      username: 'anson',
      password_hash: null,
      role: 'user',
      is_active: true,
      display_name: 'Anson',
    });
  });

  it('is the only Anson, cannot have a password or the admin role, and reserves the username', async () => {
    await expect(
      app.query(
        `insert into users (kind, username, display_name) values ('anson', 'anson2', 'Another')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      app.query(
        `insert into users (kind, username, display_name, password_hash) values ('human', 'ANSON', 'Impostor', '$argon2id$x')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    // An Anson insert with a password or the admin role fails the CHECKs.
    await expect(
      app.query(
        `insert into users (kind, username, display_name, password_hash)
         values ('anson', 'anson3', 'Third', $1)`,
        [ARGON],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query(
        `insert into users (kind, username, display_name, role)
         values ('anson', 'anson4', 'Fourth', 'admin')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it.each([
    ['its role', "role = 'admin'"],
    ['its password hash', "password_hash = '$argon2id$x'"],
    ['its kind', "kind = 'human'"],
    ['its id', 'id = gen_random_uuid()'],
  ])('cannot change %s as anson_app', async (_label, assignment) => {
    await expect(
      app.query(`update users set ${assignment} where id = $1`, [ANSON_ID]),
    ).rejects.toMatchObject({ code: '23001' });
    const row = await ownerRows<{ kind: string; role: string; password_hash: string | null }>(
      'select kind, role, password_hash from users where id = $1',
      [ANSON_ID],
    );
    expect(row).toEqual([{ kind: 'anson', role: 'user', password_hash: null }]);
  });

  it('cannot turn a human into Anson, nor create a second Anson by any route', async () => {
    const uid = await insertUser('wannabe');
    await expect(
      app.query(`update users set kind = 'anson', password_hash = null where id = $1`, [uid]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      app.query(`insert into users (kind, username, display_name) values ('anson', 'a2', 'A2')`),
    ).rejects.toMatchObject({ code: '23505' });
    // Ordinary updates of other fields on the Anson row still work.
    await app.query(`update users set last_seen_at = $2, updated_at = $2 where id = $1`, [
      ANSON_ID,
      HOUR,
    ]);
  });

  it('has no session or password reset for the Anson user', async () => {
    const uid = await insertUser('anson-bystander');
    await expect(
      app.query(
        `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
         values ($1, 'csrf', $2, $3, $4, $3)`,
        [hash(), ANSON_ID, HOUR, LATER],
      ),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      app.query(
        `insert into password_resets (token_hash, user_id, created_by, expires_at)
         values ($1, $2, $3, $4)`,
        [hash(), ANSON_ID, uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23001' });
  });
});

describe('constraints', () => {
  it('enforces case-insensitive uniqueness of username and email with lower() indexes', async () => {
    await insertUser('Casey', { email: 'Casey@Example.com' });
    await expect(insertUser('CASEY')).rejects.toMatchObject({ code: '23505' });
    await expect(insertUser('casey2', { email: 'casey@example.COM' })).rejects.toMatchObject({
      code: '23505',
    });
    // Several users without an email are fine.
    await insertUser('noemail1');
    await insertUser('noemail2');
  });

  it('enforces the enumerations', async () => {
    await expect(insertUser('badrole', { role: 'owner' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertUser('badkind', { kind: 'robot' })).rejects.toMatchObject({
      code: '23514',
    });
    const uid = await insertUser('enumuser');
    await expect(
      app.query(
        `insert into invites (token_hash, created_by, instance_role, expires_at)
         values ($1, $2, 'root', $3)`,
        [hash(), uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query(
        `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
         values ($1, $2, gen_random_uuid(), 'god', $3)`,
        [hash(), uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('enforces unique token hashes on sessions, invites and password resets', async () => {
    const uid = await insertUser('tokenuser');
    const token = hash();
    await app.query(
      `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
       values ($1, 'csrf', $2, $3, $4, $3)`,
      [token, uid, HOUR, LATER],
    );
    await expect(
      app.query(
        `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
         values ($1, 'csrf2', $2, $3, $4, $3)`,
        [token, uid, HOUR, LATER],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await app.query(
      `insert into invites (token_hash, created_by, expires_at) values ($1, $2, $3)`,
      [token, uid, LATER],
    );
    await expect(
      app.query(`insert into invites (token_hash, created_by, expires_at) values ($1, $2, $3)`, [
        token,
        uid,
        LATER,
      ]),
    ).rejects.toMatchObject({ code: '23505' });
    await app.query(
      `insert into password_resets (token_hash, user_id, created_by, expires_at) values ($1, $2, $2, $3)`,
      [token, uid, LATER],
    );
    await expect(
      app.query(
        `insert into password_resets (token_hash, user_id, created_by, expires_at) values ($1, $2, $2, $3)`,
        [token, uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('keeps invites.board_id a plain uuid with no foreign key, and rejects dangling user references', async () => {
    const fks = await ownerRows<{ column_name: string }>(
      `select a.attname as column_name
       from pg_constraint c
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
       where c.contype = 'f' and c.conrelid = 'invites'::regclass`,
    );
    expect(fks.map((f) => f.column_name).sort()).toEqual(['created_by', 'used_by']);
    const uid = await insertUser('inviter');
    await app.query(
      `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
       values ($1, $2, gen_random_uuid(), 'member', $3)`,
      [hash(), uid, LATER],
    );
    await expect(
      app.query(
        `insert into invites (token_hash, created_by, expires_at) values ($1, gen_random_uuid(), $2)`,
        [hash(), LATER],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects password hashes that are not Argon2id, and hashes that are not 32 bytes', async () => {
    await expect(insertUser('plain', { password: 'hunter2' })).rejects.toMatchObject({
      code: '23514',
    });
    const uid = await insertUser('hashcheck');
    const short = randomBytes(16);
    await expect(
      app.query(
        `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
         values ($1, 'c', $2, $3, $4, $3)`,
        [short, uid, HOUR, LATER],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query(`insert into invites (token_hash, created_by, expires_at) values ($1, $2, $3)`, [
        short,
        uid,
        LATER,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query(
        `insert into password_resets (token_hash, user_id, created_by, expires_at) values ($1, $2, $2, $3)`,
        [short, uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects an invite board_role without a board_id, and an unknown board_role', async () => {
    const uid = await insertUser('roleless');
    await expect(
      app.query(
        `insert into invites (token_hash, created_by, board_role, expires_at) values ($1, $2, 'member', $3)`,
        [hash(), uid, LATER],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await app.query(
      `insert into invites (token_hash, created_by, board_id, board_role, expires_at)
       values ($1, $2, gen_random_uuid(), 'viewer', $3)`,
      [hash(), uid, LATER],
    );
  });

  it('requires audit details to be a JSON object', async () => {
    await expect(
      app.query(
        `insert into audit_log (action, target_type, details) values ('x.y', 'user', '[1]'::jsonb)`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('indexes', () => {
  it('has the indexes the design names', async () => {
    const rows = await ownerRows<{ tablename: string; indexname: string; indexdef: string }>(
      `select tablename, indexname, indexdef from pg_indexes where schemaname = 'public'`,
    );
    const defs = (table: string): string[] =>
      rows.filter((r) => r.tablename === table).map((r) => r.indexdef.replace(/\s+/g, ' '));
    const has = (table: string, fragment: string): boolean =>
      defs(table).some((d) => d.includes(fragment));

    expect(
      has(
        'users',
        'CREATE UNIQUE INDEX users_username_lower_key ON public.users USING btree (lower(username))',
      ),
    ).toBe(true);
    expect(has('users', 'UNIQUE INDEX users_email_lower_key')).toBe(true);
    expect(has('users', '(lower(email)) WHERE (email IS NOT NULL)')).toBe(true);
    expect(
      has(
        'sessions',
        'UNIQUE INDEX sessions_token_hash_key ON public.sessions USING btree (token_hash)',
      ),
    ).toBe(true);
    expect(has('sessions', 'sessions_user_id_idx ON public.sessions USING btree (user_id)')).toBe(
      true,
    );
    expect(
      has(
        'invites',
        'UNIQUE INDEX invites_token_hash_key ON public.invites USING btree (token_hash)',
      ),
    ).toBe(true);
    expect(has('invites', 'invites_board_id_idx ON public.invites USING btree (board_id)')).toBe(
      true,
    );
    expect(
      has(
        'password_resets',
        'UNIQUE INDEX password_resets_token_hash_key ON public.password_resets USING btree (token_hash)',
      ),
    ).toBe(true);
    expect(
      has('audit_log', 'audit_log_board_id_idx ON public.audit_log USING btree (board_id, id)'),
    ).toBe(true);
    expect(
      has('audit_log', 'audit_log_action_idx ON public.audit_log USING btree (action, id)'),
    ).toBe(true);
    expect(has('instance_settings', 'instance_settings_pkey')).toBe(true);
  });
});

describe('privileges of anson_app', () => {
  it('can SELECT, INSERT and UPDATE on every mutable table', async () => {
    const uid = await insertUser('mutable-user');
    await app.query(`update users set display_name = 'Renamed', last_seen_at = $2 where id = $1`, [
      uid,
      HOUR,
    ]);
    const user = await app.query<{ display_name: string }>(
      'select display_name from users where id = $1',
      [uid],
    );
    expect(user.rows[0]?.display_name).toBe('Renamed');

    const session = await app.query<{ id: string }>(
      `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
       values ($1, 'csrf', $2, $3, $4, $3) returning id`,
      [hash(), uid, HOUR, LATER],
    );
    const sessionUpdate = await app.query(
      `update sessions set idle_expires_at = $2, revoked_at = $3 where id = $1`,
      [session.rows[0]?.id, LATER, HOUR],
    );
    expect(sessionUpdate.rowCount).toBe(1);

    const invite = await app.query<{ id: string }>(
      `insert into invites (token_hash, created_by, expires_at) values ($1, $2, $3) returning id`,
      [hash(), uid, LATER],
    );
    expect(
      (
        await app.query(`update invites set used_at = $2, used_by = $3 where id = $1`, [
          invite.rows[0]?.id,
          HOUR,
          uid,
        ])
      ).rowCount,
    ).toBe(1);

    const reset = await app.query<{ id: string }>(
      `insert into password_resets (token_hash, user_id, created_by, expires_at)
       values ($1, $2, $2, $3) returning id`,
      [hash(), uid, LATER],
    );
    expect(
      (
        await app.query(`update password_resets set used_at = $2 where id = $1`, [
          reset.rows[0]?.id,
          HOUR,
        ])
      ).rowCount,
    ).toBe(1);

    await app.query(`insert into instance_settings (key, value) values ('wizard', '{"step":1}')`);
    await app.query(
      `update instance_settings set value = '{"step":2}', updated_by = $1, updated_at = now() where key = 'wizard'`,
      [uid],
    );
    const setting = await app.query<{ value: { step: number } }>(
      `select value from instance_settings where key = 'wizard'`,
    );
    expect(setting.rows[0]?.value).toEqual({ step: 2 });
  });

  it('can SELECT and INSERT but not UPDATE on audit_log, and the trigger blocks the owner too', async () => {
    const uid = await insertUser('auditor');
    const res = await app.query<{ id: string }>(
      `insert into audit_log (actor_id, action, target_type, target_id, details)
       values ($1::uuid, 'user.create', 'user', $1::text, '{"count":1}') returning id`,
      [uid],
    );
    const id = res.rows[0]?.id;
    const read = await app.query('select action, details from audit_log where id = $1', [id]);
    expect(read.rows[0]).toEqual({ action: 'user.create', details: { count: 1 } });
    await expectDenied(`update audit_log set action = 'x' where id = $1`, [id]);

    // Backstop: the owner role (which has UPDATE and DELETE) is stopped by the trigger.
    await expect(
      owner.query(`update audit_log set action = 'x' where id = $1`, [id]),
    ).rejects.toMatchObject({
      code: '23001',
    });
    await expect(owner.query(`delete from audit_log where id = $1`, [id])).rejects.toMatchObject({
      code: '23001',
    });
  });

  it('can read schema_migrations but not write it', async () => {
    const rows = await app.query('select version from schema_migrations');
    expect(rows.rows.length).toBeGreaterThanOrEqual(1);
    await expectDenied(
      `insert into schema_migrations (version, name, checksum) values (99, 'x', 'y')`,
    );
    await expectDenied(`update schema_migrations set name = 'x'`);
  });

  it.each(ALL_TABLES)('cannot DELETE or TRUNCATE %s', async (table) => {
    await expectDenied(`delete from ${table}`);
    await expectDenied(`truncate ${table}`);
  });

  it('holds exactly SELECT, INSERT (and UPDATE only on mutable tables) in the catalog', async () => {
    const rows = await ownerRows<{ table_name: string; privilege_type: string }>(
      `select table_name, privilege_type from information_schema.role_table_grants
       where grantee = 'anson_app' and table_schema = 'public'`,
    );
    const grants = (table: string): string[] =>
      rows
        .filter((r) => r.table_name === table)
        .map((r) => r.privilege_type)
        .sort();
    for (const table of MUTABLE) expect(grants(table)).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    for (const table of APPEND_ONLY) expect(grants(table)).toEqual(['INSERT', 'SELECT']);
    expect(grants('schema_migrations')).toEqual(['SELECT']);
    expect(rows.filter((r) => ['DELETE', 'TRUNCATE'].includes(r.privilege_type))).toEqual([]);
  });
});
