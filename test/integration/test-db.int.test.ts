import { createTestDb, TEMPLATE_DB } from '../support/db';
import type { TestDb } from '../support/db';

describe('createTestDb', () => {
  let a: TestDb;
  let b: TestDb;

  beforeAll(async () => {
    // One after the other, so a failure of the second still leaves `a` for afterAll to close.
    a = await createTestDb();
    b = await createTestDb();
  });

  afterAll(async () => {
    await a?.drop();
    await b?.drop();
  });

  it('clones the migrated template into distinct databases', async () => {
    expect(a.name).toMatch(/^t_[0-9a-f]{12}$/);
    expect(a.name).not.toBe(b.name);
    const res = await a.owner.query<{ n: string }>('select count(*)::text as n from users');
    expect(Number(res.rows[0]?.n)).toBe(1); // the Anson row only
    const versions = await a.owner.query('select version from schema_migrations');
    expect(versions.rows.length).toBeGreaterThanOrEqual(1);
  });

  it('connects the app pool as anson_app and the owner pool as the owner', async () => {
    const app = await a.app.query<{ u: string; d: string }>(
      'select current_user as u, current_database() as d',
    );
    expect(app.rows[0]).toEqual({ u: 'anson_app', d: a.name });
    const owner = await a.owner.query<{ u: string }>('select current_user as u');
    expect(owner.rows[0]?.u).not.toBe('anson_app');
  });

  it('keeps writes inside one database and leaves the template untouched', async () => {
    await a.owner.query('create table scratch (id int)');
    const other = await b.owner.query(`select to_regclass('scratch') as t`);
    expect(other.rows[0]).toEqual({ t: null });
    await a.app.query(
      `insert into users (kind, username, display_name) values ('human', 'only-in-a', 'A')`,
    );
    const inB = await b.owner.query(`select 1 from users where username = 'only-in-a'`);
    expect(inB.rows).toEqual([]);
    const tpl = await a.owner.query<{ n: string }>(
      'select count(*)::text as n from pg_database where datname = $1',
      [TEMPLATE_DB],
    );
    expect(tpl.rows[0]?.n).toBe('1');
  });

  it('drop() closes both pools, can be called twice, and leaves the database to the sweep', async () => {
    const c = await createTestDb();
    await c.drop();
    await c.drop();
    await expect(c.app.query('select 1')).rejects.toThrow();
    const res = await a.owner.query('select 1 from pg_database where datname = $1', [c.name]);
    expect(res.rows).toHaveLength(1);
    await c.dropNow();
  });

  it('dropNow() removes the database and can be called twice', async () => {
    const c = await createTestDb();
    await c.dropNow();
    await c.dropNow();
    const res = await a.owner.query('select 1 from pg_database where datname = $1', [c.name]);
    expect(res.rows).toEqual([]);
  });
});
