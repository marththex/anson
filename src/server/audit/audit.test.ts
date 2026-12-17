import { z } from 'zod';
import { AUTONOMY_ACTION_TYPES } from '../../shared/autonomy.js';
import { fakeClock } from '../../shared/clock.js';
import type { Pool } from '../db/pool.js';
import type { Tx } from '../db/tx.js';
import { AuditError, writeAudit } from './audit.js';
import {
  AUDIT_ACTIONS,
  AUDIT_DEFINITIONS,
  AUDIT_TARGET_TYPES,
  findFreeTextFields,
} from './schemas.js';
import type { AuditAction } from './schemas.js';

const U1 = '8f14e45f-ceea-4e67-9a1c-5d2d3d1f0a01';
const U2 = '0b4f6a3e-2d7c-4a58-8e3b-7c9d1e2f3a02';
const B1 = '9d1c2b3a-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
const B2 = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e';

interface Call {
  text: string;
  values: readonly unknown[];
}

/** A Tx that records statements. The database itself is covered by the integration test. */
function recordingTx(): { tx: Tx; calls: Call[] } {
  const calls: Call[] = [];
  const tx: Tx = {
    query: (text, values = []) => {
      calls.push({ text, values });
      return Promise.resolve([
        {
          id: '1',
          board_id: null,
          actor_id: U1,
          action: 'user.role_changed',
          target_type: 'user',
          target_id: U2,
          details: {},
          occurred_at: new Date('2026-01-01T00:00:00Z'),
        },
      ] as never);
    },
    tryQuery: () => Promise.reject(new Error('not used')),
  };
  return { tx, calls };
}

/** design 8.1, in table order */
const DESIGN_ACTION_TYPES = [
  'draft_story',
  'create_task',
  'edit_text',
  'edit_fields',
  'assign',
  'reassign_in_progress',
  'move_item',
  'rank_item',
  'comment',
  'link_items',
  'plan_sprint',
  'commit_sprint',
  'change_scope_active',
  'complete_sprint',
  'archive_item',
  'retro_manage',
  'update_style_guide',
  'pin_chart',
  'create_report',
  'remember',
];

describe('audit schemas', () => {
  it('has exactly one definition per action, with a known target type', () => {
    expect(Object.keys(AUDIT_DEFINITIONS).sort()).toEqual([...AUDIT_ACTIONS].sort());
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    for (const action of AUDIT_ACTIONS) {
      expect(AUDIT_TARGET_TYPES).toContain(AUDIT_DEFINITIONS[action].targetType);
    }
  });

  it.each([...AUDIT_ACTIONS])('%s has no field that could hold free text', (action) => {
    expect(findFreeTextFields(AUDIT_DEFINITIONS[action].details)).toEqual([]);
  });

  it('uses the design model tiers', () => {
    const schema = AUDIT_DEFINITIONS['tier.updated'].details;
    for (const tier of ['triage', 'writer', 'planner']) {
      expect(schema.safeParse({ tier, providerId: U1 }).success).toBe(true);
    }
    for (const tier of ['fast', 'standard', 'deep']) {
      expect(schema.safeParse({ tier, providerId: U1 }).success).toBe(false);
    }
  });

  it('uses exactly the design 8.1 autonomy action types', () => {
    expect([...AUTONOMY_ACTION_TYPES]).toEqual(DESIGN_ACTION_TYPES);
    const schema = AUDIT_DEFINITIONS['autonomy.level_set'].details;
    const base = { boardId: B1, from: 'ask', to: 'never' };
    for (const actionType of DESIGN_ACTION_TYPES) {
      expect(schema.safeParse({ ...base, actionType }).success).toBe(true);
    }
    for (const actionType of ['retro_items', 'style_update', 'propose_style_guide', 'anything']) {
      expect(schema.safeParse({ ...base, actionType }).success).toBe(false);
    }
  });

  it('names the actions later tasks need', () => {
    expect(AUDIT_ACTIONS).toEqual(
      expect.arrayContaining([
        'user.reset_link_created',
        'redact.applied',
        'anson.paused',
        'anson.resumed',
      ]),
    );
  });

  it('flags every kind of field that could carry free text', () => {
    const bad = {
      plainString: z.strictObject({ note: z.string() }),
      boundedString: z.strictObject({ note: z.string().max(10) }),
      emailString: z.strictObject({ note: z.email() }),
      float: z.strictObject({ n: z.number() }),
      record: z.strictObject({ m: z.record(z.string(), z.int()) }),
      union: z.strictObject({ u: z.union([z.int(), z.uuid()]) }),
      unknown: z.strictObject({ u: z.unknown() }),
      unboundedIds: z.strictObject({ ids: z.array(z.uuid()) }),
      looseObject: z.object({ id: z.uuid() }),
      nestedString: z.strictObject({
        a: z.strictObject({ b: z.array(z.string()).max(3).optional() }),
      }),
    };
    for (const [name, schema] of Object.entries(bad)) {
      expect({ name, found: findFreeTextFields(schema).length > 0 }).toEqual({
        name,
        found: true,
      });
    }
  });

  it('accepts ids, enums, booleans, literals and integers in nested shapes', () => {
    const good = z.strictObject({
      id: z.uuid().nullable(),
      kind: z.enum(['a', 'b']),
      flag: z.boolean(),
      fixed: z.literal('x'),
      n: z.int().min(0),
      legacy: z.number().int(),
      list: z.array(z.uuid()).max(5).optional(),
      inner: z.strictObject({ k: z.enum(['a']) }),
    });
    expect(findFreeTextFields(good)).toEqual([]);
  });

  it('every action accepts a sample built from its own schema shape', () => {
    // Guards against a schema that nothing can satisfy.
    const sample = (schema: z.ZodType): unknown => {
      const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
      switch (def.type) {
        case 'string':
          return U1;
        case 'number':
          return 1;
        case 'boolean':
          return true;
        case 'enum':
          return Object.values(def.entries as Record<string, string>)[0];
        case 'optional':
        case 'nullable':
          return sample(def.innerType as z.ZodType);
        case 'array':
          return [sample(def.element as z.ZodType)];
        default: {
          const shape = def.shape as Record<string, z.ZodType>;
          return Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, sample(v)]));
        }
      }
    };
    for (const action of AUDIT_ACTIONS as readonly AuditAction[]) {
      const schema = AUDIT_DEFINITIONS[action].details;
      expect({ action, ok: schema.safeParse(sample(schema)).success }).toEqual({
        action,
        ok: true,
      });
    }
  });
});

describe('writeAudit validation', () => {
  it('inserts the parsed details with the action target type and context ids', async () => {
    const { tx, calls } = recordingTx();
    const clock = fakeClock('2026-03-04T05:06:07Z');
    const row = await writeAudit(
      tx,
      'user.role_changed',
      { actorId: U1, targetId: U2, clock },
      { userId: U2, from: 'user', to: 'admin' },
    );
    expect(row.id).toBe('1');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.text).toMatch(/^\s*INSERT INTO audit_log/);
    expect(call?.values).toEqual([
      null,
      U1,
      'user.role_changed',
      'user',
      U2,
      JSON.stringify({ userId: U2, from: 'user', to: 'admin' }),
      '2026-03-04T05:06:07.000Z',
    ]);
  });

  it('takes board and target ids from the details when ctx omits them', async () => {
    const { tx, calls } = recordingTx();
    await writeAudit(tx, 'member.removed', { actorId: U1 }, { boardId: B1, userId: U2 });
    expect(calls[0]?.values.slice(0, 5)).toEqual([B1, U1, 'member.removed', 'member', U2]);
  });

  it('throws on free text, unknown keys, wrong types and missing keys before any query', async () => {
    const { tx, calls } = recordingTx();
    const attempts: unknown[] = [
      { userId: U2, from: 'user', to: 'admin', note: 'Ann asked for it' },
      { userId: 'Ann Smith', from: 'user', to: 'admin' },
      { userId: U2, from: 'a free text role', to: 'admin' },
      { userId: U2, from: 'user' },
      { userId: U2, from: 'user', to: 'admin', extra: 1 },
      null,
      'free text',
      [],
    ];
    for (const details of attempts) {
      await expect(
        writeAudit(tx, 'user.role_changed', { actorId: U1 }, details as never),
      ).rejects.toBeInstanceOf(AuditError);
    }
    expect(calls).toEqual([]);
  });

  it('does not echo the rejected text in the error', async () => {
    const { tx } = recordingTx();
    const secret = 'hunter2-free-text';
    const thrown = await writeAudit(tx, 'user.role_changed', { actorId: U1 }, {
      userId: secret,
      from: secret,
      to: 'admin',
      [secret]: secret,
    } as never).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(AuditError);
    expect((thrown as Error).message).not.toContain('hunter2');
  });

  it('throws on an unknown action', async () => {
    const { tx, calls } = recordingTx();
    // @ts-expect-error 'no.such_action' has no schema
    await expect(writeAudit(tx, 'no.such_action', { actorId: U1 }, {})).rejects.toThrow(
      /unknown action/,
    );
    expect(calls).toEqual([]);
  });

  it('throws on an actor, board or target that is not an id', async () => {
    const { tx, calls } = recordingTx();
    const details = { userId: U2 };
    for (const ctx of [
      { actorId: 'Ann' },
      { actorId: U1, boardId: 'main board' },
      { actorId: U1, targetId: 'some text' },
    ]) {
      await expect(writeAudit(tx, 'user.display_name_changed', ctx, details)).rejects.toThrow(
        AuditError,
      );
    }
    expect(calls).toEqual([]);
  });

  it('throws when ctx ids disagree with the ids in the details', async () => {
    const { tx, calls } = recordingTx();
    const member = { boardId: B1, userId: U2, role: 'member' } as const;
    await expect(
      writeAudit(tx, 'member.added', { actorId: U1, boardId: B2 }, member),
    ).rejects.toThrow(/boardId does not match/);
    await expect(
      writeAudit(tx, 'member.added', { actorId: U1, targetId: U1 }, member),
    ).rejects.toThrow(/targetId does not match/);
    // A board id on an action whose details name no board is a mismatch too.
    await expect(
      writeAudit(tx, 'user.display_name_changed', { actorId: U1, boardId: B1 }, { userId: U2 }),
    ).rejects.toThrow(/boardId does not match/);
    expect(calls).toEqual([]);
  });

  it('applies the actor rule of each action', async () => {
    const { tx, calls } = recordingTx();
    const roleChange = { userId: U2, from: 'user', to: 'admin' } as const;
    await expect(
      writeAudit(tx, 'user.role_changed', { actorId: null }, roleChange),
    ).rejects.toThrow(/actor is required/);
    // A lockout has no actor.
    await expect(
      writeAudit(tx, 'login_locked', { actorId: U1 }, { failureCount: 30 }),
    ).rejects.toThrow(/no actor/);
    // System actor: a null actor must be marked bySystem, and bySystem needs a null actor.
    const guide = { boardId: B1, styleGuideId: U2, versionNo: 3 };
    await expect(
      writeAudit(tx, 'style_guide.activated', { actorId: null }, { ...guide, bySystem: false }),
    ).rejects.toThrow(/bySystem/);
    await expect(
      writeAudit(tx, 'style_guide.activated', { actorId: U1 }, { ...guide, bySystem: true }),
    ).rejects.toThrow(/bySystem/);
    expect(calls).toEqual([]);
    await writeAudit(tx, 'style_guide.activated', { actorId: null }, { ...guide, bySystem: true });
    await writeAudit(tx, 'style_guide.activated', { actorId: U1 }, { ...guide, bySystem: false });
    await writeAudit(tx, 'login_locked', { actorId: null }, { failureCount: 30 });
    expect(calls).toHaveLength(3);
  });

  it('a lockout row holds only a count when the username is unknown', async () => {
    const { tx, calls } = recordingTx();
    await writeAudit(tx, 'login_locked', { actorId: null }, { failureCount: 30 });
    expect(calls[0]?.values[5]).toBe('{"failureCount":30}');
    expect(calls[0]?.values[6]).toBeNull();
  });

  it('rejects an autonomy level the design forbids and repeated settings keys', async () => {
    const { tx, calls } = recordingTx();
    const level = { boardId: B1, from: 'ask', to: 'auto' } as const;
    await expect(
      writeAudit(tx, 'autonomy.level_set', { actorId: U1 }, { ...level, actionType: 'remember' }),
    ).rejects.toThrow(AuditError);
    await expect(
      writeAudit(tx, 'settings.updated', { actorId: U1 }, { keys: ['voice', 'voice'] }),
    ).rejects.toThrow(AuditError);
    expect(calls).toEqual([]);
    await writeAudit(
      tx,
      'autonomy.level_set',
      { actorId: U1 },
      { ...level, actionType: 'draft_story' },
    );
    await writeAudit(
      tx,
      'autonomy.level_set',
      { actorId: U1 },
      { ...level, to: 'never', actionType: 'remember' },
    );
    await writeAudit(tx, 'settings.updated', { actorId: U1 }, { keys: ['voice', 'retention'] });
    expect(calls).toHaveLength(3);
  });

  it('cannot be called with a Pool: it needs a transaction handle', () => {
    function typeOnly(pool: Pool): Promise<unknown> {
      // @ts-expect-error a Pool is not a Tx (no tryQuery), so writeAudit needs withTx
      return writeAudit(pool, 'board.archived', { actorId: U1 }, { boardId: B1 });
    }
    expect(typeof typeOnly).toBe('function');
  });
});
