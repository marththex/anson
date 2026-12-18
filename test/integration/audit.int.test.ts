import { AuditError, writeAudit } from '../../src/server/audit/audit';
import type { AuditContext } from '../../src/server/audit/audit';
import { withTx } from '../../src/server/db/tx';
import { fakeClock } from '../../src/shared/clock';
import { commandError } from '../../src/shared/errors';
import { err, ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const OTHER_ID = '3f2a9c1e-7b4d-4e8a-9c55-1d6e0a7b2c10';
const BOARD_ID = '9d1c2b3a-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

let db: TestDb;

async function auditCount(): Promise<number> {
  const res = await db.owner.query<{ n: string }>('select count(*)::text as n from audit_log');
  return Number(res.rows[0]?.n);
}

const ctx: AuditContext = { actorId: ANSON_ID, targetId: OTHER_ID };
const details = { userId: OTHER_ID, from: 'user', to: 'admin' } as const;

beforeAll(async () => {
  db = await createTestDb();
  // audit_log.board_id points at boards (migration 0003), so the board must exist.
  await db.owner.query(
    `insert into boards (id, key, name, timezone, working_days, sprint_length_days,
       sprint_start_dow, autonomy_mode, created_by)
     values ($1, 'AUD', 'Audit', 'UTC', '{1,2,3,4,5}', 14, 1, 'supervised', $2)`,
    [BOARD_ID, ANSON_ID],
  );
});

afterAll(async () => {
  await db.drop();
});

describe('writeAudit in a transaction', () => {
  it('commits the row with the successful transaction', async () => {
    const before = await auditCount();
    const clock = fakeClock('2026-05-06T07:08:09Z');
    const result = await withTx(db.app, async (tx) =>
      ok(
        await writeAudit(
          tx,
          'member.added',
          { actorId: ANSON_ID, clock },
          { boardId: BOARD_ID, userId: OTHER_ID, role: 'member' },
        ),
      ),
    );
    expect(result.ok).toBe(true);
    expect(await auditCount()).toBe(before + 1);
    const rows = await db.owner.query(
      `select board_id, actor_id, action, target_type, target_id, details, occurred_at
         from audit_log order by id desc limit 1`,
    );
    expect(rows.rows[0]).toEqual({
      board_id: BOARD_ID,
      actor_id: ANSON_ID,
      action: 'member.added',
      target_type: 'member',
      target_id: OTHER_ID,
      details: { boardId: BOARD_ID, userId: OTHER_ID, role: 'member' },
      occurred_at: new Date('2026-05-06T07:08:09Z'),
    });
  });

  it('uses the database clock when no clock is given', async () => {
    const result = await withTx(db.app, async (tx) =>
      ok(await writeAudit(tx, 'login_locked', { actorId: null }, { failureCount: 30 })),
    );
    expect(result.ok && Math.abs(Date.now() - result.value.occurredAt.getTime())).toBeLessThan(
      60_000,
    );
    expect(result.ok && result.value.details).toEqual({ failureCount: 30 });
  });

  it('rolls the row back when the transaction returns an error', async () => {
    const before = await auditCount();
    const result = await withTx(db.app, async (tx) => {
      await writeAudit(tx, 'user.role_changed', ctx, details);
      return err(commandError('last_admin', 'cannot demote the last admin'));
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'last_admin' } });
    expect(await auditCount()).toBe(before);
  });

  it('rolls the row back when the transaction throws', async () => {
    const before = await auditCount();
    await expect(
      withTx(db.app, async (tx) => {
        await writeAudit(tx, 'user.role_changed', ctx, details);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await auditCount()).toBe(before);
  });

  it('rolls back an earlier change when the audit row itself fails', async () => {
    const before = await auditCount();
    const unknownActor = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
    await expect(
      withTx(db.app, async (tx) => {
        await tx.query(
          `insert into instance_settings (key, value) values ('audit_probe', '{}'::jsonb)`,
        );
        // actor_id references users(id): the insert violates the foreign key.
        return ok(await writeAudit(tx, 'user.role_changed', { actorId: unknownActor }, details));
      }),
    ).rejects.toMatchObject({ code: '23503' });
    expect(await auditCount()).toBe(before);
    const probe = await db.owner.query(`select 1 from instance_settings where key = 'audit_probe'`);
    expect(probe.rowCount).toBe(0);
  });

  it('never reaches the database with free text or unknown keys', async () => {
    const before = await auditCount();
    const bad = [
      { ...details, note: 'free text about Ann' },
      { userId: 'Ann Smith', from: 'user', to: 'admin' },
      { userId: OTHER_ID, from: 'a long free text role', to: 'admin' },
    ];
    for (const d of bad) {
      await expect(
        withTx(db.app, async (tx) =>
          ok(await writeAudit(tx, 'user.role_changed', ctx, d as typeof details)),
        ),
      ).rejects.toBeInstanceOf(AuditError);
    }
    expect(await auditCount()).toBe(before);
  });

  it('rolls back the change it records when the audit details are invalid', async () => {
    const before = await auditCount();
    await expect(
      withTx(db.app, async (tx) => {
        await tx.query(
          `insert into instance_settings (key, value) values ('audit_probe2', '{}'::jsonb)`,
        );
        await writeAudit(tx, 'user.role_changed', ctx, { ...details, note: 'free text' } as never);
        return ok(undefined);
      }),
    ).rejects.toBeInstanceOf(AuditError);
    expect(await auditCount()).toBe(before);
    const probe = await db.owner.query(
      `select 1 from instance_settings where key = 'audit_probe2'`,
    );
    expect(probe.rowCount).toBe(0);
  });
});

describe('audit_log is append-only for the runtime role', () => {
  let rowId: string;

  beforeAll(async () => {
    const result = await withTx(db.app, async (tx) =>
      ok(await writeAudit(tx, 'board.archived', { actorId: ANSON_ID }, { boardId: BOARD_ID })),
    );
    if (!result.ok) throw new Error('setup failed');
    rowId = result.value.id;
  });

  it('can select and insert', async () => {
    const res = await db.app.query('select id from audit_log where id = $1', [rowId]);
    expect(res.rowCount).toBe(1);
  });

  it.each([
    ['UPDATE', `update audit_log set action = 'x' where id = $1`],
    ['UPDATE of details', `update audit_log set details = '{}'::jsonb where id = $1`],
    ['DELETE', 'delete from audit_log where id = $1'],
  ])('cannot %s a row (permission denied)', async (_name, sql) => {
    await expect(db.app.query(sql, [rowId])).rejects.toMatchObject({ code: '42501' });
  });

  it('cannot TRUNCATE the table', async () => {
    await expect(db.app.query('truncate audit_log')).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps the row after the attempts', async () => {
    const res = await db.owner.query<{ action: string }>(
      'select action from audit_log where id = $1',
      [rowId],
    );
    expect(res.rows).toEqual([{ action: 'board.archived' }]);
  });

  it('the trigger stops the owner role too', async () => {
    await expect(
      db.owner.query(`update audit_log set action = 'x' where id = $1`, [rowId]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.owner.query('delete from audit_log where id = $1', [rowId]),
    ).rejects.toMatchObject({ code: '23001' });
  });
});
