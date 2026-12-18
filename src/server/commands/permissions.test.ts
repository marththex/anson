import { z } from 'zod';
import { ok } from '../../shared/result.js';
import { defineCommand } from './define.js';
import { checkApprover, checkPermission, effectiveRole, roleAtLeast } from './permissions.js';
import type { Actor, BoardContext, BoardRoleName } from './types.js';

const def = (extra: Partial<Parameters<typeof defineCommand>[0]> & { minRole: BoardRoleName }) =>
  defineCommand({
    name: 'area.verb',
    input: z.strictObject({}),
    versionOf: null,
    run: () => Promise.resolve(ok({ value: null, events: [] })),
    ...extra,
  });

const board = (over: Partial<BoardContext> = {}): BoardContext => ({
  id: 'b',
  key: 'K',
  version: 1,
  archived: false,
  ansonPaused: false,
  role: 'member',
  membershipRole: 'member',
  isAdmin: false,
  ...over,
});

const user: Actor = { type: 'user', userId: 'u', instanceRole: 'user' };
const anson: Actor = {
  type: 'anson',
  runId: 'r',
  trigger: { type: 'request', ref: 'm' },
  reason: 'why',
};
const system: Actor = { type: 'system', job: 'j' };

const code = (r: ReturnType<typeof checkPermission>): string => (r.ok ? 'ok' : r.error.code);

describe('roles', () => {
  it('orders viewer < member < owner', () => {
    expect(roleAtLeast('owner', 'member')).toBe(true);
    expect(roleAtLeast('member', 'member')).toBe(true);
    expect(roleAtLeast('viewer', 'member')).toBe(false);
    expect(roleAtLeast('member', 'owner')).toBe(false);
  });

  it('makes an Admin an Owner and keeps a non-member out', () => {
    expect(effectiveRole('viewer', true)).toBe('owner');
    expect(effectiveRole(null, true)).toBe('owner');
    expect(effectiveRole('member', false)).toBe('member');
    expect(effectiveRole(null, false)).toBeNull();
  });
});

describe('checkPermission', () => {
  it('checks the minimum role', () => {
    const d = def({ minRole: 'member' });
    expect(code(checkPermission(d, user, board({ role: 'viewer' }), false))).toBe('forbidden');
    expect(code(checkPermission(d, user, board({ role: 'member' }), false))).toBe('ok');
    expect(code(checkPermission(def({ minRole: 'owner' }), user, board(), false))).toBe(
      'forbidden',
    );
  });

  it('rejects an archived board unless the command restores it and an Admin calls', () => {
    const closed = board({ archived: true, role: 'owner' });
    expect(code(checkPermission(def({ minRole: 'viewer' }), user, closed, false))).toBe(
      'invalid_state',
    );
    const restore = def({ minRole: 'owner', requiresAdmin: true, allowsArchivedBoard: true });
    expect(code(checkPermission(restore, user, closed, false))).toBe('forbidden');
    expect(code(checkPermission(restore, user, { ...closed, isAdmin: true }, false))).toBe('ok');
  });

  it('keeps system-only commands to the system and the system to allowed commands', () => {
    const only = def({ minRole: 'owner', systemMode: 'only' });
    const owner = board({ role: 'owner' });
    expect(code(checkPermission(only, user, owner, false))).toBe('forbidden');
    expect(code(checkPermission(only, system, owner, false))).toBe('ok');
    expect(code(checkPermission(def({ minRole: 'member' }), system, owner, false))).toBe(
      'forbidden',
    );
    expect(
      code(
        checkPermission(def({ minRole: 'member', systemMode: 'allowed' }), system, owner, false),
      ),
    ).toBe('ok');
    expect(
      code(checkPermission(def({ minRole: 'member', systemMode: 'allowed' }), user, owner, false)),
    ).toBe('ok');
  });

  it('lets the system run a proposable command on the approved path, and only that', () => {
    const owner = board({ role: 'owner' });
    const proposable = def({ minRole: 'owner', proposable: true });
    const plain = def({ minRole: 'owner' });
    const allowed = def({ minRole: 'owner', systemMode: 'allowed' });
    expect(code(checkPermission(proposable, system, owner, true))).toBe('ok');
    // Approved but not proposable: refused, even when the system could run it alone.
    expect(code(checkPermission(plain, system, owner, true))).toBe('forbidden');
    expect(code(checkPermission(allowed, system, owner, true))).toBe('forbidden');
    // Proposable but nobody approved: systemMode decides, so the approval cannot be skipped.
    expect(code(checkPermission(proposable, system, owner, false))).toBe('forbidden');
    expect(code(checkPermission(allowed, system, owner, false))).toBe('ok');
  });

  it('applies ansonAllowed and the pause only to Anson', () => {
    const closed = def({ minRole: 'member' });
    const open = def({ minRole: 'member', ansonAllowed: true });
    expect(code(checkPermission(closed, anson, board(), false))).toBe('forbidden');
    expect(code(checkPermission(open, anson, board(), false))).toBe('ok');
    const paused = board({ ansonPaused: true });
    expect(code(checkPermission(open, anson, paused, false))).toBe('paused');
    expect(code(checkPermission(open, anson, paused, true))).toBe('ok');
    expect(code(checkPermission(open, user, paused, false))).toBe('ok');
  });
});

describe('checkApprover', () => {
  it('needs the stored command’s role', () => {
    const owner = def({ minRole: 'owner' });
    expect(checkApprover(owner, board({ role: 'member' })).ok).toBe(false);
    expect(checkApprover(owner, board({ role: 'owner' })).ok).toBe(true);
    const admin = def({ minRole: 'owner', requiresAdmin: true });
    expect(checkApprover(admin, board({ role: 'owner' })).ok).toBe(false);
    expect(checkApprover(admin, board({ role: 'owner', isAdmin: true })).ok).toBe(true);
  });
});
