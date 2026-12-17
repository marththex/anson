// Reads the catalog, so it covers every table later migrations add without edits (design 3.1, 3.5).
// "Every table" means every ordinary or partitioned table in any non-system schema.
import type { TestDb } from '../support/db';
import { createTestDb } from '../support/db';

interface Rel {
  schema: string;
  name: string;
  /** Quoted, schema-qualified name for SQL text. */
  sql: string;
  /** `schema.name`, for messages. */
  label: string;
}

let db: TestDb;
let tables: Rel[];
let appendOnly: Rel[];
let schemas: string[];

const FORBIDDEN_FOR_APP = ['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES'];
/** Tables design 3.5 makes append-only: if one exists it must carry the guard trigger. */
const APPEND_ONLY_BY_DESIGN = [
  'events',
  'audit_log',
  'model_calls',
  'anson_messages',
  'sprint_commitments',
  'report_files',
];

const quote = (id: string): string => `"${id.replace(/"/g, '""')}"`;

function rel(schema: string, name: string): Rel {
  return {
    schema,
    name,
    sql: `${quote(schema)}.${quote(name)}`,
    label: `${schema}.${name}`,
  };
}

async function appHas(table: Rel, privilege: string): Promise<boolean> {
  const res = await db.owner.query<{ has: boolean }>(
    `select has_table_privilege('anson_app', $1::text, $2) as has`,
    [table.sql, privilege],
  );
  return res.rows[0]?.has === true;
}

/** True when anson_app holds `privilege` on any single column (column grants do not show up in
 * has_table_privilege). */
async function appHasOnAnyColumn(table: Rel, privilege: string): Promise<boolean> {
  const res = await db.owner.query<{ has: boolean }>(
    `select coalesce(bool_or(has_column_privilege('anson_app', c.oid, a.attnum, $2)), false) as has
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where n.nspname = $1 and c.relname = $3`,
    [table.schema, privilege, table.name],
  );
  return res.rows[0]?.has === true;
}

beforeAll(async () => {
  db = await createTestDb({ max: 2 });
  const rows = await db.owner.query<{ nspname: string; relname: string }>(
    `select n.nspname, c.relname
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_toast%'
     order by n.nspname, c.relname`,
  );
  tables = rows.rows.map((r) => rel(r.nspname, r.relname));
  // Append-only tables carry the forbid_update_delete() trigger (design 3.2).
  const guarded = await db.owner.query<{ nspname: string; relname: string }>(
    `select distinct n.nspname, c.relname
     from pg_trigger t
     join pg_proc p on p.oid = t.tgfoid
     join pg_class c on c.oid = t.tgrelid
     join pg_namespace n on n.oid = c.relnamespace
     where p.proname = 'forbid_update_delete' and not t.tgisinternal
     order by n.nspname, c.relname`,
  );
  appendOnly = guarded.rows.map((r) => rel(r.nspname, r.relname));
  schemas = [...new Set([...tables.map((t) => t.schema), 'public'])];
});

// DROP DATABASE is slow, so global teardown drops the clone; this only closes the pools.
afterAll(async () => {
  await db.drop();
});

const has = (list: Rel[], name: string): boolean => list.some((t) => t.name === name);

describe('grants of anson_app (read from the schema)', () => {
  it('finds the tables the harness expects', () => {
    expect(tables.map((t) => t.label)).toEqual(
      expect.arrayContaining(['public.audit_log', 'public.schema_migrations', 'public.users']),
    );
    expect(has(appendOnly, 'audit_log')).toBe(true);
    expect(has(appendOnly, 'users')).toBe(false);
  });

  it('guards every append-only table that the design names', () => {
    const unguarded = tables
      .filter((t) => APPEND_ONLY_BY_DESIGN.includes(t.name) && !has(appendOnly, t.name))
      .map((t) => t.label);
    expect(unguarded).toEqual([]);
  });

  it('has no DELETE, TRUNCATE, TRIGGER or REFERENCES privilege on any table', async () => {
    const offenders: string[] = [];
    for (const table of tables) {
      for (const privilege of FORBIDDEN_FOR_APP) {
        if (await appHas(table, privilege)) offenders.push(`${table.label}:${privilege}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('lacks UPDATE on every append-only table and on schema_migrations, also per column', async () => {
    const offenders: string[] = [];
    const strict = [...appendOnly, ...tables.filter((t) => t.name === 'schema_migrations')];
    for (const table of strict) {
      if (await appHas(table, 'UPDATE')) offenders.push(`${table.label}:UPDATE`);
      if (await appHasOnAnyColumn(table, 'UPDATE')) offenders.push(`${table.label}:UPDATE(column)`);
      if (table.name === 'schema_migrations' && (await appHas(table, 'INSERT'))) {
        offenders.push(`${table.label}:INSERT`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('can still SELECT every table and INSERT into every table but schema_migrations', async () => {
    for (const table of tables) {
      expect(await appHas(table, 'SELECT')).toBe(true);
      expect(await appHas(table, 'INSERT')).toBe(table.name !== 'schema_migrations');
    }
  });

  it('is denied (42501) when it runs DELETE or TRUNCATE on any table', async () => {
    for (const table of tables) {
      await expect(db.app.query(`delete from ${table.sql}`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(db.app.query(`truncate ${table.sql}`)).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('is denied (42501) when it runs UPDATE on append-only tables', async () => {
    for (const table of appendOnly) {
      // Any ordinary (not generated, not identity) column will do: the privilege check comes first.
      const col = await db.owner.query<{ column_name: string }>(
        `select column_name from information_schema.columns
         where table_schema = $1 and table_name = $2
           and is_generated = 'NEVER' and identity_generation is null
         order by ordinal_position limit 1`,
        [table.schema, table.name],
      );
      const column = col.rows[0]?.column_name;
      expect(column).toBeDefined();
      await expect(
        db.app.query(`update ${table.sql} set ${quote(column ?? '')} = ${quote(column ?? '')}`),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('is a plain login role: no superuser, no create, no bypass, no replication', async () => {
    const res = await db.owner.query<Record<string, boolean>>(
      `select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
       from pg_roles where rolname = 'anson_app'`,
    );
    expect(res.rows[0]).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      rolcanlogin: true,
    });
  });
});

describe('anson_app cannot change the schema (no DDL)', () => {
  it('has no CREATE on the database or on any schema', async () => {
    const dbRes = await db.owner.query<{ has: boolean }>(
      `select has_database_privilege('anson_app', current_database(), 'CREATE') as has`,
    );
    expect(dbRes.rows[0]?.has).toBe(false);
    const offenders: string[] = [];
    for (const schema of schemas) {
      const res = await db.owner.query<{ has: boolean }>(
        `select has_schema_privilege('anson_app', $1::text, 'CREATE') as has`,
        [schema],
      );
      if (res.rows[0]?.has) offenders.push(schema);
    }
    expect(offenders).toEqual([]);
  });

  it('owns no relation, so it cannot alter or drop one', async () => {
    const owned = await db.owner.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_roles r on r.oid = c.relowner
       where r.rolname = 'anson_app' and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')`,
    );
    expect(owned.rows).toEqual([]);
  });

  it('is denied (42501) on CREATE TABLE, SCHEMA, FUNCTION, VIEW and INDEX', async () => {
    const first = tables[0] as Rel;
    const statements = [
      'create table anson_app_ddl_probe (id int)',
      'create schema anson_app_ddl_probe',
      `create function public.anson_app_ddl_probe() returns int language sql as 'select 1'`,
      'create view public.anson_app_ddl_probe as select 1 as one',
      `create index anson_app_ddl_probe on ${first.sql} ((1))`,
    ];
    for (const statement of statements) {
      await expect(db.app.query(statement)).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('is denied (42501) on ALTER, DROP, CREATE TRIGGER and DISABLE TRIGGER for every table', async () => {
    for (const table of tables) {
      const statements = [
        `alter table ${table.sql} add column anson_app_ddl_probe int`,
        `alter table ${table.sql} disable trigger all`,
        `create trigger anson_app_ddl_probe before insert on ${table.sql}
           for each row execute function forbid_update_delete()`,
        `drop table ${table.sql}`,
      ];
      for (const statement of statements) {
        await expect(db.app.query(statement)).rejects.toMatchObject({ code: '42501' });
      }
    }
  });
});
