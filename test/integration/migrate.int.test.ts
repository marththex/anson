import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { runMigrations } from '../../src/server/db/migrate';
import type { MigrateSummary } from '../../src/server/db/migrate';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import type { Result } from '../../src/shared/result';
import { devRoot } from '../../scripts/embedded-pg';
import { appUser, TEST_APP_PASSWORD, urlForDatabase } from '../support/db';

const OWNER_URL = process.env.DATABASE_URL as string;
const ROOT = devRoot();

let admin: Pool;
let fixtureRoot: string;

function urlFor(database: string, user?: { name: string; password: string }): string {
  return urlForDatabase(OWNER_URL, database, user);
}

async function newDatabase(): Promise<string> {
  const name = `t_mig_${randomBytes(6).toString('hex')}`;
  await admin.query(`create database ${name}`);
  return name;
}

async function newDir(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(fixtureRoot, 'm-'));
  for (const [name, sql] of Object.entries(files)) await fs.writeFile(path.join(dir, name), sql);
  return dir;
}

const ITEMS =
  'create table items (id int primary key, name text not null); grant update on items to anson_app;';
const NOTES = 'create table notes (id int primary key, body text);';
const FLAG = 'alter table items add column flag boolean not null default false;';
const BASE: Record<string, string> = {
  '0001_items.sql': ITEMS,
  '0002_notes.sql': NOTES,
  '0003_x.sql': FLAG,
};

function migrate(
  database: string,
  dir: string,
  password: string = TEST_APP_PASSWORD,
): Promise<Result<MigrateSummary>> {
  return runMigrations({
    databaseUrl: urlFor(database),
    appPassword: password,
    migrationsDir: dir,
  });
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`expected ok, got: ${result.error.message}`);
  return result.value;
}

function message(result: Result<unknown>): string {
  if (result.ok) throw new Error('expected an error result');
  return result.error.message;
}

async function ownerQuery<R extends pg.QueryResultRow>(
  database: string,
  text: string,
): Promise<R[]> {
  const pool = createPool(urlFor(database), { max: 1 });
  try {
    return (await pool.query<R>(text)).rows;
  } finally {
    await pool.end();
  }
}

function appPool(database: string): Pool {
  return createPool(urlFor(database, appUser()), { max: 2 });
}

beforeAll(async () => {
  admin = createPool(OWNER_URL, { max: 2, connectionTimeoutMillis: 120_000 });
  await fs.mkdir(ROOT, { recursive: true });
  fixtureRoot = await fs.mkdtemp(path.join(ROOT, 'migrate-fixtures-'));
});

// The t_mig_* databases are dropped by the sweep in global teardown (DROP DATABASE is slow).
afterAll(async () => {
  await admin.end();
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}, 120_000);

describe('runMigrations', () => {
  it('applies files in order, records checksums, and is a no-op on the second run', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    const first = unwrap(await migrate(db, dir));
    expect(first.applied).toEqual(['0001_items.sql', '0002_notes.sql', '0003_x.sql']);
    expect(first.line).toBe('3 applied, 0 already applied');

    const rows = await ownerQuery<{ version: number; name: string; checksum: string }>(
      db,
      'select version, name, checksum from schema_migrations order by version',
    );
    expect(rows.map((r) => [r.version, r.name])).toEqual([
      [1, 'items'],
      [2, 'notes'],
      [3, 'x'],
    ]);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(true);
    const cols = await ownerQuery<{ column_name: string }>(
      db,
      `select column_name from information_schema.columns where table_name = 'items'`,
    );
    expect(cols.map((c) => c.column_name)).toContain('flag');

    const second = unwrap(await migrate(db, dir));
    expect(second.applied).toEqual([]);
    expect(second.line).toBe('0 applied, 3 already applied');
  });

  it('applies only new files on a later run', async () => {
    const db = await newDatabase();
    const dir = await newDir({ '0001_items.sql': ITEMS });
    expect(unwrap(await migrate(db, dir)).line).toBe('1 applied, 0 already applied');
    await fs.writeFile(path.join(dir, '0002_notes.sql'), NOTES);
    expect(unwrap(await migrate(db, dir)).line).toBe('1 applied, 1 already applied');
  });

  it('treats CRLF and LF copies of a file as the same checksum', async () => {
    const db = await newDatabase();
    const dir = await newDir({ '0001_items.sql': 'create table a (id int);\nselect 1;\n' });
    unwrap(await migrate(db, dir));
    await fs.writeFile(
      path.join(dir, '0001_items.sql'),
      'create table a (id int);\r\nselect 1;\r\n',
    );
    expect(unwrap(await migrate(db, dir)).line).toBe('0 applied, 1 already applied');
  });

  it('refuses when an applied file was modified, naming it, and applies nothing', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    unwrap(await migrate(db, dir));
    await fs.writeFile(path.join(dir, '0003_x.sql'), `${FLAG}\n-- edited`);
    await fs.writeFile(path.join(dir, '0004_new.sql'), 'create table later (id int);');
    const result = await migrate(db, dir);
    expect(message(result)).toBe('migration 0003_x.sql was modified after it was applied');
    const tables = await ownerQuery<{ n: string }>(
      db,
      `select count(*)::text as n from information_schema.tables where table_name = 'later'`,
    );
    expect(tables[0]?.n).toBe('0');
  });

  it('refuses when an applied file is missing', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    unwrap(await migrate(db, dir));
    await fs.rm(path.join(dir, '0002_notes.sql'));
    expect(message(await migrate(db, dir))).toBe(
      'migration 0002_notes.sql was applied but its file is missing',
    );
  });

  it('rejects a gap in the numbering and applies nothing', async () => {
    const db = await newDatabase();
    const dir = await newDir({ '0001_items.sql': ITEMS, '0003_x.sql': FLAG });
    const text = message(await migrate(db, dir));
    expect(text).toContain('gap');
    expect(text).toContain('0003_x.sql');
    expect(await ownerQuery(db, 'select 1 from schema_migrations')).toHaveLength(0);
  });

  it('rejects a new file after a gap on a later run', async () => {
    const db = await newDatabase();
    const dir = await newDir({ '0001_items.sql': ITEMS });
    unwrap(await migrate(db, dir));
    await fs.writeFile(path.join(dir, '0003_x.sql'), FLAG);
    expect(message(await migrate(db, dir))).toContain('gap');
  });

  it('rejects an unapplied file numbered below the highest applied one', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    unwrap(await migrate(db, dir));
    await ownerQuery(db, 'delete from schema_migrations where version = 2');
    const text = message(await migrate(db, dir));
    expect(text).toContain('0002_notes.sql');
    expect(text).toContain('out of order');
  });

  it('rejects duplicate numbers, badly named files and a missing directory', async () => {
    const db = await newDatabase();
    const dup = await newDir({ '0001_a.sql': 'select 1;', '0001_b.sql': 'select 1;' });
    expect(message(await migrate(db, dup))).toContain('same number');
    const bad = await newDir({ '0001_Bad-Name.sql': 'select 1;' });
    expect(message(await migrate(db, bad))).toContain('0001_Bad-Name.sql');
    const missing = path.join(fixtureRoot, 'does-not-exist');
    expect(message(await migrate(db, missing))).toContain('migrations directory');
  });

  it('rolls a failing file back, names it, and leaves earlier files applied', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_items.sql': ITEMS,
      '0002_broken.sql': 'create table half (id int); select * from no_such_table;',
      '0003_x.sql': 'create table never (id int);',
    });
    const result = await migrate(db, dir);
    expect(message(result)).toContain('migration 0002_broken.sql failed');
    const versions = await ownerQuery<{ version: number }>(
      db,
      'select version from schema_migrations',
    );
    expect(versions.map((v) => v.version)).toEqual([1]);
    const tables = await ownerQuery<{ table_name: string }>(
      db,
      `select table_name from information_schema.tables where table_schema = 'public'`,
    );
    expect(tables.map((t) => t.table_name).sort()).toEqual(['items', 'schema_migrations']);
    // The broken file was never applied, so correcting it is allowed.
    await fs.writeFile(path.join(dir, '0002_broken.sql'), 'create table half (id int);');
    expect(unwrap(await migrate(db, dir)).line).toBe('2 applied, 1 already applied');
  });

  it('never puts the password in an error message', async () => {
    const db = await newDatabase();
    const sql = `do $$ begin raise exception 'leak %', '${TEST_APP_PASSWORD.replace(/'/g, "''")}'; end $$;`;
    const dir = await newDir({ '0001_boom.sql': sql });
    const text = message(await migrate(db, dir));
    expect(text).toContain('migration 0001_boom.sql failed');
    expect(text).not.toContain(TEST_APP_PASSWORD);
  });

  it('reports connection failures without the URL or password', async () => {
    const url = new URL(OWNER_URL);
    url.password = 'wrong-owner-password-xyz';
    const result = await runMigrations({
      databaseUrl: url.toString(),
      appPassword: TEST_APP_PASSWORD,
      migrationsDir: fixtureRoot,
    });
    const text = message(result);
    expect(text).not.toContain('wrong-owner-password-xyz');
    expect(text).not.toContain(url.toString());
  });

  it('refuses an empty password', async () => {
    const db = await newDatabase();
    const dir = await newDir({});
    expect(message(await migrate(db, dir, ''))).toContain('password');
  });

  it('refuses a database that is not UTF-8', async () => {
    const name = `t_mig_${randomBytes(6).toString('hex')}`;
    await admin.query(
      `create database ${name} encoding 'SQL_ASCII' template template0 lc_collate 'C' lc_ctype 'C'`,
    );
    const text = message(await migrate(name, await newDir(BASE)));
    expect(text).toContain('SQL_ASCII');
    expect(text).toContain('UTF8');
    expect(await ownerQuery(name, 'select 1 from pg_tables where tablename = $$items$$')).toEqual(
      [],
    );
  });

  it('stores and reads back emoji and CJK text as anson_app', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_texts.sql': 'create table texts (id int primary key, body text not null);',
    });
    unwrap(await migrate(db, dir));
    const sample = 'Story 🚀 完成する 用户故事 ✅ Ünïcode';
    const app = appPool(db);
    try {
      await app.query('insert into texts (id, body) values ($1, $2)', [1, sample]);
      const res = await app.query<{ body: string; n: number; bytes: number }>(
        'select body, char_length(body) as n, octet_length(body) as bytes from texts',
      );
      expect(res.rows[0]?.body).toBe(sample);
      expect(res.rows[0]?.n).toBe([...sample].length);
      expect(res.rows[0]?.bytes).toBe(Buffer.byteLength(sample, 'utf8'));
    } finally {
      await app.end();
    }
  });
});

describe('concurrency', () => {
  it('a runner waits on the advisory lock and then finds everything applied', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    const holder = new pg.Client({ connectionString: urlFor(db) });
    await holder.connect();
    await holder.query('select pg_advisory_lock(727274)');
    let settled = false;
    const run = migrate(db, dir).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
    await holder.query('select pg_advisory_unlock(727274)');
    await holder.end();
    expect(unwrap(await run).line).toBe('3 applied, 0 already applied');
  });

  it('two runners started together apply each file once', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_slow.sql': 'select pg_sleep(1); create table slow (id int);',
      '0002_notes.sql': NOTES,
    });
    const [a, b] = await Promise.all([migrate(db, dir), migrate(db, dir)]);
    const lines = [unwrap(a).line, unwrap(b).line].sort();
    expect(lines).toEqual(['0 applied, 2 already applied', '2 applied, 0 already applied']);
    expect(await ownerQuery(db, 'select 1 from schema_migrations')).toHaveLength(2);
  });

  it('migrates 8 databases of one cluster in parallel without role races', async () => {
    const dir = await newDir(BASE);
    const dbs = await Promise.all(Array.from({ length: 8 }, () => newDatabase()));
    const results = await Promise.all(dbs.map((db) => migrate(db, dir)));
    for (const r of results) expect(unwrap(r).line).toBe('3 applied, 0 already applied');
  });
});

describe('anson_app role', () => {
  async function expectDeleteDenied(pool: Pool, table: string): Promise<void> {
    await pool.query(`insert into ${table} (id) values (1)`);
    await pool.query(`select * from ${table}`);
    await pool.query(`update ${table} set id = 2 where id = 1`);
    await expect(pool.query(`delete from ${table}`)).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query(`truncate ${table}`)).rejects.toMatchObject({ code: '42501' });
    expect((await pool.query(`select id from ${table}`)).rows).toEqual([{ id: 2 }]);
  }

  it('can select, insert and update but not delete, including on a later migration table', async () => {
    const db = await newDatabase();
    const dir = await newDir(BASE);
    unwrap(await migrate(db, dir));
    // A table added by a later run has no explicit GRANT: the default privileges apply.
    await fs.writeFile(
      path.join(dir, '0004_later.sql'),
      'create table later (id int primary key, note text); grant update on later to anson_app;',
    );
    unwrap(await migrate(db, dir));

    const app = appPool(db);
    try {
      await app.query(`insert into items (id, name) values (1, 'a')`);
      await app.query(`update items set name = 'b' where id = 1`);
      expect((await app.query('select name from items')).rows).toEqual([{ name: 'b' }]);
      await expect(app.query('delete from items')).rejects.toThrow(/permission denied/);
      await expectDeleteDenied(app, 'later');
      await expect(app.query('create table nope (id int)')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await app.end();
    }
  });

  it('strips DELETE even when a migration grants it, and schema_migrations is read-only', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_greedy.sql':
        'create table greedy (id int primary key); grant all on greedy to anson_app;',
    });
    unwrap(await migrate(db, dir));
    const app = appPool(db);
    try {
      await expectDeleteDenied(app, 'greedy');
      expect((await app.query('select version from schema_migrations')).rows).toEqual([
        { version: 1 },
      ]);
      await expect(
        app.query(`insert into schema_migrations (version, name, checksum) values (9, 'x', 'y')`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query(`update schema_migrations set name = 'z'`)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await app.end();
    }
  });

  it('gives a new table SELECT and INSERT only, and UPDATE only when the migration grants it', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_tables.sql': `create table plain_t (id int primary key);
        create table mutable_t (id int primary key, n int);
        grant update on mutable_t to anson_app;`,
    });
    unwrap(await migrate(db, dir));
    const app = appPool(db);
    try {
      await app.query('insert into plain_t (id) values (1)');
      await app.query('select * from plain_t');
      await expect(app.query('update plain_t set id = 2')).rejects.toMatchObject({
        code: '42501',
      });
      await app.query('insert into mutable_t (id, n) values (1, 1)');
      await app.query('update mutable_t set n = 2');
    } finally {
      await app.end();
    }
  });

  it('keeps anson_app unable to delete or write schema_migrations after a failed run', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_g.sql': 'create table g (id int primary key); grant all on g to anson_app;',
      '0002_broken.sql': 'select 1/0;',
    });
    expect(message(await migrate(db, dir))).toContain('0002_broken.sql');
    const app = appPool(db);
    try {
      await app.query('insert into g (id) values (1)');
      await expect(app.query('delete from g')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('truncate g')).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(`insert into schema_migrations (version, name, checksum) values (9, 'x', 'y')`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query(`update schema_migrations set name = 'z'`)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await app.end();
    }

    // The first file failing leaves schema_migrations locked down too.
    const db2 = await newDatabase();
    const dir2 = await newDir({ '0001_broken.sql': 'select 1/0;' });
    expect(message(await migrate(db2, dir2))).toContain('0001_broken.sql');
    const app2 = appPool(db2);
    try {
      await expect(
        app2.query(`insert into schema_migrations (version, name, checksum) values (9, 'x', 'y')`),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app2.end();
    }
  });

  it('removes DELETE and TRUNCATE granted to PUBLIC', async () => {
    const db = await newDatabase();
    const dir = await newDir({
      '0001_open.sql':
        'create table open_t (id int primary key); grant all on open_t to public; grant all on open_t to anson_app;',
    });
    unwrap(await migrate(db, dir));
    const rows = await ownerQuery(
      db,
      `select has_table_privilege('anson_app', 'open_t', 'DELETE') as d,
              has_table_privilege('anson_app', 'open_t', 'TRUNCATE') as t,
              has_table_privilege('anson_app', 'open_t', 'TRIGGER') as trig`,
    );
    expect(rows).toEqual([{ d: false, t: false, trig: false }]);
    const app = appPool(db);
    try {
      await expectDeleteDenied(app, 'open_t');
    } finally {
      await app.end();
    }
  });

  it('stores a SCRAM verifier, never the plaintext password', async () => {
    const db = await newDatabase();
    unwrap(await migrate(db, await newDir({})));
    const rows = await ownerQuery<{ rolpassword: string }>(
      db,
      `select rolpassword from pg_authid where rolname = 'anson_app'`,
    );
    expect(rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256[$]4096:/);
    expect(rows[0]?.rolpassword).not.toContain(TEST_APP_PASSWORD);
  });
});

// These tests change the cluster-wide anson_app password and attributes, so they run on a private
// cluster and never touch the shared role that the other integration files rely on.
describe('anson_app password changes (private cluster)', () => {
  let child: ChildProcess | undefined;
  let stopped: Promise<void> | undefined;
  let cluster: { ownerUrl: string };
  let dir: string;

  const privateUrl = (database: string, user?: { name: string; password: string }): string =>
    urlForDatabase(cluster.ownerUrl, database, user);

  /** Starts scripts/scratch-pg.ts and resolves with its owner URL once it prints READY. */
  function startCluster(): Promise<{ ownerUrl: string }> {
    const scratchDir = path.join(ROOT, `pg-itest-${process.pid}`);
    const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/scratch-pg.ts', scratchDir], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;
    stopped = new Promise((resolve) => proc.once('close', () => resolve()));
    return new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      proc.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match = /^READY (.+)$/m.exec(out);
        if (match?.[1]) resolve({ ownerUrl: match[1].trim() });
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        err += chunk.toString();
      });
      proc.once('close', () => reject(new Error(`scratch Postgres exited early: ${err}`)));
    });
  }

  async function privateDatabase(): Promise<string> {
    const name = `t_pw_${randomBytes(6).toString('hex')}`;
    const pool = createPool(cluster.ownerUrl, { max: 1 });
    try {
      await pool.query(`create database ${name}`);
    } finally {
      await pool.end();
    }
    return name;
  }

  const run = (database: string, password: string): Promise<Result<MigrateSummary>> =>
    runMigrations({
      databaseUrl: privateUrl(database),
      appPassword: password,
      migrationsDir: dir,
    });

  async function connectAs(database: string, password: string): Promise<void> {
    const client = new pg.Client({
      connectionString: privateUrl(database, { name: 'anson_app', password }),
    });
    await client.connect();
    await client.end();
  }

  beforeAll(async () => {
    cluster = await startCluster();
    dir = await newDir(BASE);
  }, 120_000);

  afterAll(async () => {
    child?.stdin?.end();
    // Stdin closing stops Postgres; kill the child if it does not exit in time.
    const timer = setTimeout(() => child?.kill(), 60_000);
    try {
      await stopped;
    } finally {
      clearTimeout(timer);
    }
  }, 120_000);

  it('resets the role attributes on every run, even on a pre-existing powerful role', async () => {
    const db = await privateDatabase();
    const attrs = `select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit,
      rolreplication, rolbypassrls from pg_roles where rolname = 'anson_app'`;
    const plain = {
      rolcanlogin: true,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolinherit: false,
      rolreplication: false,
      rolbypassrls: false,
    };
    const pool = createPool(cluster.ownerUrl, { max: 1 });
    try {
      unwrap(await run(db, TEST_APP_PASSWORD));
      expect((await pool.query(attrs)).rows).toEqual([plain]);

      await pool.query(
        'alter role anson_app superuser createdb createrole replication bypassrls inherit',
      );
      unwrap(await run(db, TEST_APP_PASSWORD));
      expect((await pool.query(attrs)).rows).toEqual([plain]);
    } finally {
      await pool.end();
    }
  });

  it('accepts a password with non-ASCII characters', async () => {
    const db = await privateDatabase();
    const odd = 'pässwörd-密码-🔑-itest';
    unwrap(await run(db, odd));
    await connectAs(db, odd);
    expect(unwrap(await run(db, odd)).line).toBe('0 applied, 3 already applied');
  });

  it('resets the password to the secrets-file value after a restore', async () => {
    const db = await privateDatabase();
    unwrap(await run(db, TEST_APP_PASSWORD));
    await connectAs(db, TEST_APP_PASSWORD);

    // A restored database carries the role with whatever password the old instance had.
    const pool = createPool(cluster.ownerUrl, { max: 1 });
    try {
      await pool.query(`alter role anson_app password 'password-from-old-instance'`);
    } finally {
      await pool.end();
    }
    await expect(connectAs(db, TEST_APP_PASSWORD)).rejects.toThrow();

    expect(unwrap(await run(db, TEST_APP_PASSWORD)).line).toBe('0 applied, 3 already applied');
    await connectAs(db, TEST_APP_PASSWORD);
    await expect(connectAs(db, 'password-from-old-instance')).rejects.toThrow();
  });
});
