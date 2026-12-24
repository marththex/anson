import { z } from 'zod';
import { AUTONOMY_ACTION_TYPES, AUTONOMY_LEVELS, AUTONOMY_MODES } from '../../shared/autonomy.js';

/**
 * Audit `details` schemas (design 3.2, REQ-SEC-06). Every action has one strict schema that holds
 * ids, enums, booleans and counts only. A schema never accepts an arbitrary string, so a caller
 * cannot put names, titles, comments or other free text into the append-only table.
 */

const id = z.uuid();
const count = z.int().min(0);
const role = z.enum(['admin', 'user']);
const boardRole = z.enum(['owner', 'member', 'viewer']);
const autonomyMode = z.enum(AUTONOMY_MODES);
const autonomyLevel = z.enum(AUTONOMY_LEVELS);
const scheduleKind = z.enum([
  'standup',
  'risk_check',
  'sprint_end',
  'grooming',
  'style_update',
  'daily_summary',
  'report',
]);
const actionType = z.enum(AUTONOMY_ACTION_TYPES);
/** Instance settings that can be changed (names only, never values; design 3.2, 5.2). */
const settingKey = z.enum(['voice', 'retention']);
/** Model tiers (design 3.2 `model_tiers`). */
const tierName = z.enum(['triage', 'writer', 'planner']);
const providerKind = z.enum(['llm', 'transcription']);
/** Why a tier row changed (optional detail of `tier.updated`). */
const tierChange = z.enum(['mapped', 'tested', 'effort_unsupported', 'schema_prompt_only']);
/** What `scripts/redact.ts` can overwrite (plan P8-05). */
const redactTarget = z.enum(['item_description', 'comment', 'event_field', 'message']);

export const AUDIT_TARGET_TYPES = [
  'user',
  'invite',
  'instance',
  'settings',
  'board',
  'member',
  'autonomy',
  'budget',
  'schedule',
  'suggestion',
  'provider',
  'tier',
  'style_guide',
] as const;

export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

/**
 * Who may be recorded as the actor. `required`: a signed-in user. `none`: no actor at all (a
 * locked-out login, the owner-run redact script), so `actor_id` must be null. `system_ok`: a
 * user, or the system actor (design 4.2) stored as a null `actor_id`; the details then carry
 * `bySystem: true` so a null actor is never ambiguous.
 */
export type AuditActorRule = 'required' | 'none' | 'system_ok';

export interface AuditDefinition {
  targetType: AuditTargetType;
  actor: AuditActorRule;
  details: z.ZodObject;
}

function def<T extends z.ZodObject>(
  targetType: AuditTargetType,
  details: T,
  actor: AuditActorRule = 'required',
): { targetType: AuditTargetType; actor: AuditActorRule; details: T } {
  return { targetType, actor, details };
}

/** The details key that holds the id of the row an action's target type points at. */
export const AUDIT_TARGET_ID_KEYS: Partial<Record<AuditTargetType, string>> = {
  user: 'userId',
  invite: 'inviteId',
  board: 'boardId',
  member: 'userId',
  suggestion: 'suggestionId',
  provider: 'providerId',
  style_guide: 'styleGuideId',
};

export const AUDIT_ACTIONS = [
  'setup.admin_created',
  'user.created',
  'user.role_changed',
  'user.display_name_changed',
  'user.login_changed',
  'user.active_changed',
  'user.password_changed',
  'user.password_reset',
  'user.sessions_revoked',
  'user.reset_link_created',
  'invite.created',
  'invite.accepted',
  'invite.revoked',
  'login_locked',
  'redact.applied',
  'settings.updated',
  'board.created',
  'board.updated',
  'board.archived',
  'board.restored',
  'member.added',
  'member.role_set',
  'member.removed',
  'autonomy.mode_set',
  'autonomy.level_set',
  'budget.set',
  'schedule.updated',
  'anson.paused',
  'anson.resumed',
  'suggestion.decided',
  'provider.created',
  'provider.updated',
  'provider.secret_set',
  'provider.deactivated',
  'tier.updated',
  'style_guide.activated',
  'style_guide.rejected',
  'style_guide.rolled_back',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * `AUDIT_DEFINITIONS` is typed as a total record over `AuditAction`, so adding an action to
 * `AUDIT_ACTIONS` without a schema here does not compile.
 */
const definitions = {
  'setup.admin_created': def('user', z.strictObject({ userId: id })),
  'user.created': def('user', z.strictObject({ userId: id, role, viaInvite: z.boolean() })),
  // Link counts are present when the change consumed the user's links (a demotion from admin).
  'user.role_changed': def(
    'user',
    z.strictObject({
      userId: id,
      from: role,
      to: role,
      invitesRevoked: count.optional(),
      resetLinksConsumed: count.optional(),
    }),
  ),
  'user.display_name_changed': def('user', z.strictObject({ userId: id })),
  // Own username or email changed; which ones, never the values.
  'user.login_changed': def(
    'user',
    z.strictObject({ userId: id, usernameChanged: z.boolean(), emailChanged: z.boolean() }),
  ),
  // Link counts are present when the change consumed the user's links (a deactivation).
  'user.active_changed': def(
    'user',
    z.strictObject({
      userId: id,
      isActive: z.boolean(),
      invitesRevoked: count.optional(),
      resetLinksConsumed: count.optional(),
    }),
  ),
  'user.password_changed': def('user', z.strictObject({ userId: id, otherSessionsRevoked: count })),
  'user.password_reset': def('user', z.strictObject({ userId: id, sessionsRevoked: count })),
  'user.sessions_revoked': def('user', z.strictObject({ userId: id, sessionsRevoked: count })),
  'user.reset_link_created': def('user', z.strictObject({ userId: id })),
  'invite.created': def(
    'invite',
    z.strictObject({
      inviteId: id,
      role,
      boardId: id.nullable(),
      boardRole: boardRole.nullable(),
    }),
  ),
  'invite.accepted': def('invite', z.strictObject({ inviteId: id, userId: id })),
  // boardId is present when the revoked invite was a board invite.
  'invite.revoked': def('invite', z.strictObject({ inviteId: id, boardId: id.optional() })),
  // userId is set only when the typed username exists; otherwise only a count is kept, so
  // attacker-typed text never reaches the table.
  login_locked: def('user', z.strictObject({ userId: id.optional(), failureCount: count }), 'none'),
  // Break-glass script run with the owner role: no signed-in actor.
  'redact.applied': def(
    'instance',
    z.strictObject({ targetKind: redactTarget, entityId: id, fieldCount: count }),
    'none',
  ),
  'settings.updated': def(
    'settings',
    z.strictObject({
      keys: z
        .array(settingKey)
        .min(1)
        .max(settingKey.options.length)
        .refine((keys) => new Set(keys).size === keys.length, 'duplicate setting key'),
    }),
  ),
  'board.created': def('board', z.strictObject({ boardId: id, columnCount: count })),
  'board.updated': def('board', z.strictObject({ boardId: id, fieldCount: count })),
  'board.archived': def('board', z.strictObject({ boardId: id })),
  'board.restored': def('board', z.strictObject({ boardId: id })),
  'member.added': def('member', z.strictObject({ boardId: id, userId: id, role: boardRole })),
  'member.role_set': def(
    'member',
    z.strictObject({ boardId: id, userId: id, from: boardRole, to: boardRole }),
  ),
  'member.removed': def('member', z.strictObject({ boardId: id, userId: id })),
  'autonomy.mode_set': def(
    'autonomy',
    z.strictObject({ boardId: id, from: autonomyMode, to: autonomyMode }),
  ),
  'autonomy.level_set': def(
    'autonomy',
    z
      .strictObject({
        boardId: id,
        actionType,
        from: autonomyLevel,
        to: autonomyLevel,
        viaSuggestionId: id.optional(),
      })
      // `remember` accepts only ask or never (design 8.1).
      .refine((d) => d.actionType !== 'remember' || d.to !== 'auto', 'remember cannot be auto'),
  ),
  'budget.set': def('budget', z.strictObject({ boardId: id, runTokens: count, dayTokens: count })),
  'schedule.updated': def(
    'schedule',
    z.strictObject({ boardId: id, kind: scheduleKind, enabled: z.boolean() }),
  ),
  'anson.paused': def('board', z.strictObject({ boardId: id })),
  'anson.resumed': def('board', z.strictObject({ boardId: id })),
  'suggestion.decided': def(
    'suggestion',
    z.strictObject({ boardId: id, suggestionId: id, accepted: z.boolean() }),
  ),
  'provider.created': def('provider', z.strictObject({ providerId: id, kind: providerKind })),
  'provider.updated': def('provider', z.strictObject({ providerId: id, fieldCount: count })),
  'provider.secret_set': def('provider', z.strictObject({ providerId: id })),
  'provider.deactivated': def('provider', z.strictObject({ providerId: id })),
  // The runtime flags a tier as the system actor when a provider rejects a field it was sent
  // (D4-L2 and the schema fallback, design 9.7); `bySystem` is then true and there is no actor.
  'tier.updated': def(
    'tier',
    z.strictObject({
      tier: tierName,
      providerId: id.nullable(),
      reason: tierChange.optional(),
      bySystem: z.boolean().optional(),
    }),
    'system_ok',
  ),
  // The `style_update` job activates as the system actor when the level is `auto` (design 4.2).
  'style_guide.activated': def(
    'style_guide',
    z.strictObject({ boardId: id, styleGuideId: id, versionNo: count, bySystem: z.boolean() }),
    'system_ok',
  ),
  'style_guide.rejected': def('style_guide', z.strictObject({ boardId: id, styleGuideId: id })),
  'style_guide.rolled_back': def(
    'style_guide',
    z.strictObject({ boardId: id, styleGuideId: id, versionNo: count }),
  ),
} as const satisfies Record<AuditAction, AuditDefinition>;

export const AUDIT_DEFINITIONS: { readonly [A in AuditAction]: (typeof definitions)[A] } =
  definitions;

export type AuditDetails<A extends AuditAction> = z.input<(typeof definitions)[A]['details']>;

/** One audit entry, with each action paired to its own details (for a command's `audit?` result). */
export type NewAudit = {
  [A in AuditAction]: { action: A; details: AuditDetails<A> };
}[AuditAction];

// ---------------------------------------------------------------------------------------------
// Free-text capacity check (used by the unit test and available to any future guard).
// ---------------------------------------------------------------------------------------------

interface ZodNode {
  _zod: { def: Record<string, unknown> & { type: string } };
}

const INT_FORMATS = new Set(['safeint', 'int32', 'uint32']);

function isNode(value: unknown): value is ZodNode {
  return typeof value === 'object' && value !== null && '_zod' in value;
}

function node(value: unknown, path: string): ZodNode {
  if (!isNode(value)) throw new Error(`audit schema at ${path || '<root>'} is not a Zod schema`);
  return value;
}

/**
 * Walks a schema and returns the paths of fields that could hold free text: any string that is
 * not a uuid, any number that is not an integer, and any shape that cannot be checked (records,
 * unions, unknown, any, ...). Objects must be strict. Enums, literals, booleans and integers pass.
 */
export function findFreeTextFields(schema: unknown, path = ''): string[] {
  const { def } = node(schema, path)._zod;
  const at = path === '' ? '<root>' : path;
  switch (def.type) {
    case 'enum':
    case 'literal':
    case 'boolean':
      return [];
    case 'string':
      return def.format === 'uuid' ? [] : [`${at}: string`];
    case 'number': {
      const checks = Array.isArray(def.checks) ? (def.checks as unknown[]) : [];
      const formats = checks.map((c) => (isNode(c) ? c._zod.def.format : undefined));
      const isInt =
        (typeof def.format === 'string' && INT_FORMATS.has(def.format)) ||
        formats.some((f) => typeof f === 'string' && INT_FORMATS.has(f));
      return isInt ? [] : [`${at}: number is not an integer`];
    }
    case 'optional':
    case 'nullable':
    case 'readonly':
    case 'default':
      return findFreeTextFields(def.innerType, path);
    case 'array': {
      const checks = Array.isArray(def.checks) ? (def.checks as unknown[]) : [];
      const bounded = checks.some((c) => isNode(c) && c._zod.def.check === 'max_length');
      const found = bounded ? [] : [`${at}: array has no max length`];
      return [...found, ...findFreeTextFields(def.element, `${path}[]`)];
    }
    case 'object': {
      const catchall = def.catchall;
      const strict = isNode(catchall) && catchall._zod.def.type === 'never';
      const found = strict ? [] : [`${at}: object is not strict`];
      const shape = def.shape as Record<string, unknown>;
      for (const [key, child] of Object.entries(shape)) {
        found.push(...findFreeTextFields(child, path === '' ? key : `${path}.${key}`));
      }
      return found;
    }
    default:
      return [`${at}: unsupported type ${def.type}`];
  }
}
