import type { Pool } from '../../src/server/db/pool';
import {
  insertStatement,
  mapPgError,
  quoteIdent,
  quoteLiteral,
  updateStatement,
} from '../../src/server/db/sql';
import { TX_MAX_ATTEMPTS, withTx } from '../../src/server/db/tx';
import { commandError } from '../../src/shared/errors';
import { err, ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

let db: TestDb;
let pool: Pool;

async function count(table: string): Promise<number> {
  const res = await pool.query<{ n: string }>(`select count(*)::text as n from ${table}`);
  return Number(res.rows[0]?.n);
}

beforeAll(async () => {
  db = await createTestDb();
  pool = db.owner;
  await pool.query(
    'create table tx_parent (id int primary key, name text not null unique, n int check (n >= 0))',
  );
  await pool.query(
    'create table tx_child (id int primary key, parent_id int references tx_parent(id))',
  );
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  await pool.query('truncate tx_child, tx_parent');
});

describe('withTx', () => {
  it('commits on an ok Result and returns typed rows', async () => {
    const result = await withTx(pool, async (tx) => {
      await tx.query('insert into tx_parent (id, name) values ($1, $2)', [1, 'a']);
      const rows = await tx.query<{ id: number; name: string }>('select id, name from tx_parent');
      return ok(rows);
    });
    expect(result).toEqual({ ok: true, value: [{ id: 1, name: 'a' }] });
    expect(await count('tx_parent')).toBe(1);
  });

  it('rolls back and returns the error when the callback returns an error Result', async () => {
    const failure = commandError('invalid_state', 'nope');
    const result = await withTx(pool, async (tx) => {
      await tx.query('insert into tx_parent (id, name) values (1, $1)', ['a']);
      return err(failure);
    });
    expect(result).toEqual({ ok: false, error: failure });
    expect(await count('tx_parent')).toBe(0);
  });

  it('rolls back and rethrows when the callback throws', async () => {
    await expect(
      withTx(pool, async (tx) => {
        await tx.query('insert into tx_parent (id, name) values (1, $1)', ['a']);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await count('tx_parent')).toBe(0);
  });

  it('rolls back and rethrows a raw database error from query', async () => {
    await expect(
      withTx(pool, async (tx) => {
        await tx.query('insert into tx_parent (id, name) values (1, $1)', ['a']);
        await tx.query('insert into tx_parent (id, name) values (2, $1)', ['a']);
        return ok(null);
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await count('tx_parent')).toBe(0);
  });

  it('rejects nested use on the same pool and rolls the outer transaction back', async () => {
    const outcome = withTx(pool, async (tx) => {
      await tx.query('insert into tx_parent (id, name) values (1, $1)', ['a']);
      await withTx(pool, () => Promise.resolve(ok(null)));
      return ok(null);
    });
    await expect(outcome).rejects.toThrow(/nested transaction/);
    expect(await count('tx_parent')).toBe(0);
  });

  it('releases connections: more transactions than pool slots all finish', async () => {
    for (let i = 0; i < 12; i++) {
      await withTx(pool, () => Promise.resolve(err(commandError('internal', 'x'))));
    }
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        withTx(pool, async (tx) => {
          await tx.query('insert into tx_parent (id, name) values ($1, $2)', [i, `n${i}`]);
          return ok(i);
        }),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await count('tx_parent')).toBe(8);
  });

  it('keeps uncommitted writes invisible to other connections until commit', async () => {
    await withTx(pool, async (tx) => {
      await tx.query('insert into tx_parent (id, name) values (1, $1)', ['a']);
      expect(await count('tx_parent')).toBe(0);
      return ok(null);
    });
    expect(await count('tx_parent')).toBe(1);
  });
});

describe('retry on deadlock and serialization failure', () => {
  function pgError(code: string): Error {
    return Object.assign(new Error('forced'), { code });
  }

  it('re-runs the whole callback after a real deadlock and both transactions commit', async () => {
    await pool.query("insert into tx_parent (id, name) values (1, 'a'), (2, 'b')");
    const attempts = [0, 0];
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothHoldOne = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = (index: 0 | 1, first: number, second: number, useTry: boolean) =>
      withTx(pool, async (tx) => {
        attempts[index] = (attempts[index] ?? 0) + 1;
        await tx.query('select id from tx_parent where id = $1 for update', [first]);
        // Only the first round waits for the other side, so the locks cross exactly once.
        arrived += 1;
        if (arrived >= 2) release();
        await bothHoldOne;
        const sql = 'update tx_parent set n = $2 where id = $1';
        if (useTry) {
          const res = await tx.tryQuery(sql, [second, index]);
          if (!res.ok) return res;
        } else {
          await tx.query(sql, [second, index]);
        }
        return ok(index);
      });
    const [a, b] = await Promise.all([run(0, 1, 2, false), run(1, 2, 1, true)]);
    expect(a.ok && b.ok).toBe(true);
    // Exactly one transaction was the victim and ran twice; the other ran once.
    expect([...attempts].sort()).toEqual([1, 2]);
    expect(await count('tx_parent')).toBe(2);
  });

  it('gives up after the maximum number of attempts and throws the error', async () => {
    let calls = 0;
    await expect(
      withTx(pool, async (tx) => {
        calls += 1;
        await tx.query("insert into tx_parent (id, name) values (9, 'x')");
        throw pgError('40P01');
      }),
    ).rejects.toMatchObject({ code: '40P01' });
    expect(calls).toBe(TX_MAX_ATTEMPTS);
    expect(await count('tx_parent')).toBe(0);
  });

  it('retries a serialization failure and returns the first successful result', async () => {
    let calls = 0;
    const result = await withTx(pool, async (tx) => {
      calls += 1;
      await tx.query("insert into tx_parent (id, name) values (1, 'a')");
      if (calls === 1) throw pgError('40001');
      return ok(calls);
    });
    expect(result).toEqual({ ok: true, value: 2 });
    expect(await count('tx_parent')).toBe(1);
  });

  it('does not retry other errors', async () => {
    let calls = 0;
    await expect(
      withTx(pool, () => {
        calls += 1;
        throw pgError('23505');
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(calls).toBe(1);
  });
});

describe('backend failure', () => {
  it('rejects when the backend dies mid-transaction and the pool recovers', async () => {
    const outcome = withTx(pool, async (tx) => {
      const rows = await tx.query<{ pid: number }>('select pg_backend_pid() as pid');
      await pool.query('select pg_terminate_backend($1)', [rows[0]?.pid]);
      await tx.query('select pg_sleep(5)');
      return ok(null);
    });
    await expect(outcome).rejects.toBeDefined();
    const after = await withTx(pool, async (tx) => ok(await tx.query('select 1 as one')));
    expect(after.ok).toBe(true);
    expect(pool.totalCount).toBe(pool.idleCount);
  });
});

describe('error mapping through tryQuery', () => {
  it('maps unique, foreign key and check violations, and other errors to internal to command errors', async () => {
    await pool.query("insert into tx_parent (id, name) values (1, 'a')");
    const unique = await withTx(pool, (tx) =>
      tx.tryQuery("insert into tx_parent (id, name) values (2, 'a')"),
    );
    expect(!unique.ok && unique.error.code).toBe('key_taken');

    const fk = await withTx(pool, (tx) =>
      tx.tryQuery('insert into tx_child (id, parent_id) values (1, 99)'),
    );
    expect(!fk.ok && fk.error.code).toBe('invalid_parent');

    const check = await withTx(pool, (tx) =>
      tx.tryQuery("insert into tx_parent (id, name, n) values (3, 'c', -1)"),
    );
    expect(!check.ok && check.error.code).toBe('validation_failed');

    const notNull = await withTx(pool, (tx) =>
      tx.tryQuery('insert into tx_parent (id, name) values (4, null)'),
    );
    expect(!notNull.ok && notNull.error.code).toBe('internal');

    const other = await withTx(pool, (tx) => tx.tryQuery('select * from no_such_table'));
    expect(!other.ok && other.error.code).toBe('internal');
    expect(await count('tx_parent')).toBe(1);
  });

  it('maps a real serialization failure to internal', async () => {
    await pool.query("insert into tx_parent (id, name, n) values (1, 'a', 0)");
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('begin isolation level repeatable read');
      await b.query('begin isolation level repeatable read');
      await a.query('select n from tx_parent where id = 1');
      await b.query('select n from tx_parent where id = 1');
      await a.query('update tx_parent set n = 1 where id = 1');
      const pending = b.query('update tx_parent set n = 2 where id = 1').catch((e: unknown) => e);
      await a.query('commit');
      expect(mapPgError(await pending).code).toBe('internal');
    } finally {
      await b.query('rollback');
      a.release();
      b.release();
    }
  });

  it('does not leak SQL or values in messages', () => {
    expect(mapPgError(new Error('secret=hunter2')).message).toBe('Database error');
    expect(mapPgError({ code: '23505', constraint: 'tx_parent_name_key' }).message).not.toMatch(
      /insert/i,
    );
  });
});

describe('SQL helpers', () => {
  it('quoteIdent produces identifiers the server reads back verbatim', async () => {
    for (const name of ['plain', 'we"ird', 'sp ace', 'Upper']) {
      const res = await pool.query(`select 1 as ${quoteIdent(name)}`);
      expect(res.fields[0]?.name).toBe(name);
    }
    expect(() => quoteIdent('')).toThrow();
  });

  it('quoteLiteral produces literals the server reads back verbatim', async () => {
    for (const text of ["it's", 'back\\slash', "mix\\'ed", '', 'plain', "'; drop table x; --"]) {
      const res = await pool.query<{ same: boolean }>(
        `select ${quoteLiteral(text)}::text = $1::text as same`,
        [text],
      );
      expect(res.rows[0]?.same).toBe(true);
    }
    expect(quoteLiteral(null)).toBe('NULL');
    expect(quoteLiteral(5)).toBe("'5'");
    expect(() => quoteLiteral('a\0b')).toThrow();
    expect(() => quoteLiteral(Number.NaN)).toThrow();
  });

  it('insertStatement and updateStatement keep values out of the SQL text', async () => {
    const evil = "x'); drop table tx_parent; --";
    const ins = insertStatement('tx_parent', { id: 1, name: evil, n: undefined });
    expect(ins.text).toBe('INSERT INTO "tx_parent" ("id", "name") VALUES ($1, $2) RETURNING *');
    const inserted = await withTx(pool, async (tx) =>
      ok(await tx.query<{ name: string }>(ins.text, ins.values)),
    );
    expect(inserted.ok && inserted.value[0]?.name).toBe(evil);

    const upd = updateStatement('tx_parent', { name: "o'k" }, { column: 'id', value: 1 });
    expect(upd.text).toBe('UPDATE "tx_parent" SET "name" = $1 WHERE "id" = $2 RETURNING *');
    expect(upd.values).toEqual(["o'k", 1]);
    const updated = await withTx(pool, async (tx) =>
      ok(await tx.query<{ name: string }>(upd.text, upd.values)),
    );
    expect(updated.ok && updated.value[0]?.name).toBe("o'k");
    expect(await count('tx_parent')).toBe(1);
    expect(() => insertStatement('t', {})).toThrow();
  });
});
