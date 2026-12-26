/**
 * The provider and tier admin service (design 5.2, 9.6, 9.7; REQ-PROV-01, 04, 10, REQ-SEC-06, 07).
 * It is the only writer of `model_providers` and `model_tiers`:
 *
 * - providers are created, edited and archived (never deleted: the runtime role cannot DELETE);
 *   the API key and the extra headers are write-only and stored as AES-256-GCM envelopes under the
 *   key of `secrets.json`; every view shows `secretSet` and `headersSet` only;
 * - the tier mapping is read and replaced (all three rows in one transaction);
 * - Test connection and the context probe persist what they learned (`capabilities.ts`);
 * - the two `ModelClient` handler ports (`createTierFlagHandlers`) record a fallback found at run time.
 *
 * Lock order (AGENTS.md): the acting user (`lockUsers`, share), then provider rows in ascending id,
 * then tier rows in ascending tier name. A transaction here never takes a board lock. Every change
 * writes its audit row (ids, enums and counts) in the same transaction. After a commit the
 * in-process fallback memory of the affected tiers is cleared, so it never outlives an Admin change.
 * Nothing here logs, and no message quotes a secret.
 */
import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';
import type { Clock } from '../../shared/clock.js';
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PATHS,
  DEFAULT_TIER_EFFORT,
  DEFAULT_TIER_MAX_OUTPUT_TOKENS,
  PROVIDER_DEFAULTS,
  TIER_NAMES,
} from '../../shared/providers.js';
import type {
  ProviderCreateInput,
  ProviderPatchInput,
  ProviderTestInput,
  TiersPutInput,
} from '../../shared/providers.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import { isActiveAdmin, lockUsers } from '../auth/users.js';
import { poolQueryable } from '../commands/context.js';
import type { Pool } from '../db/pool.js';
import type { Statement } from '../db/sql.js';
import { isRetryableError, withTx } from '../db/tx.js';
import type { Tx } from '../db/tx.js';
import { encrypt } from '../security/crypto.js';
import { redactDeep, registerSecret } from '../security/redact.js';
import { applyCapabilities, mergeCapabilities, tierColumnChanges } from './capabilities.js';
import type { TierColumnChanges } from './capabilities.js';
import { modelConnected, providerCallConfig, tierCallConfig } from './config.js';
import type { ProviderRow, TierRow } from './config.js';
import type { ModelClient, ModelRuntimeOptions, UnsupportedCall } from './model-client.js';
import { boundedTimeoutMs, detectedContextAfterChange, probeContext } from './probe.js';
import type { ContextProbeReport } from './probe.js';
import { credentialSecrets, decryptCredentials } from './request.js';
import {
  DEFAULT_TEST_BUDGET_MS,
  runConnectionTest,
  runTierTests,
  tierUpdateFromProbe,
} from './test-connection.js';
import type {
  ConnectionReport,
  ProviderCapabilities,
  TierCapabilityUpdate,
  TierTestEntry,
} from './test-connection.js';
import type { ModelTier, ProviderSettings } from './types.js';

// ---------------------------------------------------------------------------------------------
// Views: what the API shows. Never a secret, never a header value.
// ---------------------------------------------------------------------------------------------

export interface ProviderView {
  id: string;
  name: string;
  kind: ProviderRow['kind'];
  apiFormat: ProviderRow['api_format'];
  baseUrl: string;
  path: string;
  authHeader: string;
  authScheme: string;
  /** Whether a key is stored. The key itself is write-only. */
  secretSet: boolean;
  /** Whether extra headers are stored. Names and values are write-only. */
  headersSet: boolean;
  extraBody: Record<string, unknown>;
  omitFields: string[];
  streamFormat: ProviderRow['stream_format'];
  timeoutMs: number;
  maxRetries: number;
  reasoningPassbackField: string | null;
  /** Last Test connection result; `{}` until the first test. */
  capabilities: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface TierView {
  tier: ModelTier;
  providerId: string;
  model: string;
  reasoningEffort: TierRow['reasoning_effort'];
  maxOutputTokens: number;
  contextWindow: number;
  jsonSchemaMode: TierRow['json_schema_mode'];
  /** A lower bound ("at least N tokens") found by the context probe, or null. */
  detectedContext: number | null;
  /** Null until tested; false after a provider rejected the field. */
  reasoningEffortSupported: boolean | null;
  updatedAt: string;
}

export interface TiersView {
  tiers: TierView[];
  /** All three tiers exist and point at non-archived llm providers (`config.ts`). */
  modelConnected: boolean;
}

export function providerView(row: ProviderRow): ProviderView {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    apiFormat: row.api_format,
    baseUrl: row.base_url,
    path: row.path,
    authHeader: row.auth_header,
    authScheme: row.auth_scheme,
    secretSet: row.secret_enc !== null,
    headersSet: row.extra_headers_enc !== null,
    extraBody: row.extra_body,
    omitFields: row.omit_fields,
    streamFormat: row.stream_format,
    timeoutMs: row.timeout_ms,
    maxRetries: row.max_retries,
    reasoningPassbackField: row.reasoning_passback_field,
    capabilities: row.capabilities,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    archivedAt: row.archived_at === null ? null : row.archived_at.toISOString(),
  };
}

export function tierView(row: TierRow): TierView {
  return {
    tier: row.tier,
    providerId: row.provider_id,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    maxOutputTokens: row.max_output_tokens,
    contextWindow: row.context_window,
    jsonSchemaMode: row.json_schema_mode,
    detectedContext: row.detected_context,
    reasoningEffortSupported: row.reasoning_effort_supported,
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface ProviderTestView {
  report: ConnectionReport;
  /** False when nothing was stored: a cancelled or timed-out test, or the provider changed meanwhile. */
  stored: boolean;
  /** Why a finished test stored nothing: the provider was edited while it ran. */
  notStoredReason?: NotStoredReason;
}

/** A finished test whose result was dropped because the setup it describes no longer exists. */
export type NotStoredReason = 'provider_changed' | 'tier_changed';

export interface TierTestItem {
  tier: ModelTier;
  /** The tiers that shared this test (same provider and model), when more than one. */
  sharedWith?: ModelTier[];
  report?: ConnectionReport;
  /** Present for the probe-only action. */
  probe?: ContextProbeReport;
  stored: boolean;
  /** Why a finished test stored nothing for this tier: its provider or mapping changed meanwhile. */
  notStoredReason?: NotStoredReason;
}

export interface TiersTestView {
  results: TierTestItem[];
  tiers: TierView[];
  modelConnected: boolean;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

const MSG = {
  providerNotFound: 'Provider not found.',
  nameTaken:
    'A provider with this name already exists. Names are unique, archived providers included.',
  tierProviderKind:
    'A model tier needs a provider of kind llm; a transcription provider cannot be mapped to a tier.',
  tierProviderArchived:
    'A model tier cannot use an archived provider. Restore the provider or choose another.',
  providerInUse:
    'This provider is used by a model tier. Map the tiers to another provider before you archive it or change its kind.',
  checkFailed: 'A value is not allowed.',
  notAdmin: 'Only an active admin can change providers.',
  encrypt: 'The value could not be encrypted.',
  notTestable: 'Only a provider of kind llm can be tested here.',
  archivedNotTestable: 'This provider is archived. Restore the provider first, then test it.',
  noTiers: 'No tier is mapped yet. Map the tiers first.',
} as const;

/** DB constraint names to the request field they belong to (names only; never row values). */
const CONSTRAINT_FIELDS: Readonly<Record<string, string>> = {
  model_providers_name_check: 'name',
  model_providers_name_unique: 'name',
  model_providers_base_url_check: 'baseUrl',
  model_providers_path_check: 'path',
  model_providers_auth_header_check: 'authHeader',
  model_providers_auth_scheme_check: 'authScheme',
  model_providers_extra_body_check: 'extraBody',
  model_providers_omit_fields_check: 'omitFields',
  model_providers_timeout_ms_check: 'timeoutMs',
  model_providers_max_retries_check: 'maxRetries',
  model_providers_reasoning_passback_field_check: 'reasoningPassbackField',
};

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
}

/**
 * Maps a database error of these writes: a duplicate name is 409 with a field error, a trigger
 * `check_violation` (no constraint name) is 409 with a sentence that says which rule, and a real
 * CHECK constraint is 422 on its field. Anything else, and deadlocks (which `withTx` re-runs), is
 * not mapped (undefined) and so is rethrown. Messages never include row values.
 */
export function mapProviderDbError(e: unknown): CommandError | undefined {
  if (isRetryableError(e)) return undefined;
  const { code, constraint, message } = (
    typeof e === 'object' && e !== null ? e : {}
  ) as PgErrorShape;
  const field = typeof constraint === 'string' ? CONSTRAINT_FIELDS[constraint] : undefined;
  if (code === '23505' && constraint === 'model_providers_name_unique') {
    return commandError('key_taken', MSG.nameTaken, {
      fields: [{ path: 'name', message: MSG.nameTaken }],
    });
  }
  if (code === '23514') {
    if (typeof constraint === 'string') {
      const problem = { path: field ?? '', message: MSG.checkFailed };
      return commandError('validation_failed', MSG.checkFailed, { fields: [problem] });
    }
    const text = typeof message === 'string' ? message : '';
    // The provider trigger ("a provider that a model tier uses must stay ...") first: its text
    // also contains "kind llm".
    if (text.includes('provider that a model tier uses')) {
      return commandError('invalid_state', MSG.providerInUse);
    }
    if (text.includes('needs a provider of kind llm')) {
      return commandError('invalid_state', MSG.tierProviderKind);
    }
    if (text.includes('archived provider')) {
      return commandError('invalid_state', MSG.tierProviderArchived);
    }
    return commandError('invalid_state', MSG.providerInUse);
  }
  return undefined;
}

function validationError(path: string, message: string): CommandError {
  return commandError('validation_failed', 'The request is not valid.', {
    fields: [{ path, message }],
  });
}

/** `withTx` plus the mapping of constraint and trigger errors above to `Result` errors. */
function guardedTx<T>(
  pool: Pool,
  fn: (tx: Tx) => Promise<Result<T, CommandError>>,
): Promise<Result<T, CommandError>> {
  return withTx(pool, async (tx) => {
    try {
      return await fn(tx);
    } catch (e) {
      const mapped = mapProviderDbError(e);
      if (mapped === undefined) throw e;
      return err(mapped);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------

export interface ProviderServiceDeps {
  pool: Pool;
  clock: Clock;
  /** The key of `secrets.json` (a getter that returns a copy is fine: it is read at each use). */
  keys: { readonly encryptionKey: Uint8Array };
  /** The process's model client (`createModelRuntime`). */
  client: ModelClient;
  /** Longest one Test connection may take. Default `DEFAULT_TEST_BUDGET_MS` (5 minutes). */
  testBudgetMs?: number;
}

export interface TestRunOptions {
  /** Cancels the test (the HTTP layer aborts it when the client goes away). */
  signal?: AbortSignal;
  /** Also run the context probe (`probe=1`). `'only'` (tiers) runs just the probe. */
  probe?: boolean | 'only';
}

export interface ProviderService {
  listProviders(): Promise<ProviderView[]>;
  createProvider(actorId: string, input: ProviderCreateInput): Promise<Result<ProviderView>>;
  updateProvider(
    actorId: string,
    id: string,
    patch: ProviderPatchInput,
  ): Promise<Result<ProviderView>>;
  getTiers(): Promise<TiersView>;
  putTiers(actorId: string, input: TiersPutInput): Promise<Result<TiersView>>;
  testProvider(
    actorId: string,
    id: string,
    input: ProviderTestInput,
    options?: TestRunOptions,
  ): Promise<Result<ProviderTestView>>;
  testTiers(
    actorId: string,
    options?: TestRunOptions & { routing?: boolean },
  ): Promise<Result<TiersTestView>>;
  /** True when all three tiers are mapped to non-archived llm providers. */
  modelConnected(): Promise<boolean>;
}

/** A remembered fallback's address: the tier whose memory to forget (`clearEffortMemory`). */
interface MemoryEntry {
  baseUrl: string;
  path: string;
  model: string;
  tier: ModelTier;
}

interface MappingRow {
  tier: ModelTier;
  model: string;
  base_url: string;
  path: string;
}

const MAPPING_SQL = `SELECT t.tier, t.model, p.base_url, p.path
                       FROM model_tiers t JOIN model_providers p ON p.id = t.provider_id`;

function memoryEntries(rows: readonly MappingRow[]): MemoryEntry[] {
  return rows.map((r) => ({ baseUrl: r.base_url, path: r.path, model: r.model, tier: r.tier }));
}

/** JSON text with every object's keys sorted: equal content gives equal text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** The order the tiers are shown in (design: triage, writer, planner). */
const tierOrder = (a: { tier: string }, b: { tier: string }): number =>
  (TIER_NAMES as readonly string[]).indexOf(a.tier) -
  (TIER_NAMES as readonly string[]).indexOf(b.tier);

const byTierName = (a: { tier: string }, b: { tier: string }): number =>
  a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : 0;

/**
 * `INSERT ... RETURNING *` for a record of column names written in this file (never request
 * data): identifiers quoted, every value a parameter. Local on purpose: the generic helpers of
 * `db/sql.ts` are reserved for the command layer by the registry guard, and these tables hold no
 * board data.
 */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** A table or column name written in this file; anything else is a bug, never request data. */
function ident(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error('rowInsert/rowUpdate: bad identifier');
  return `"${name}"`;
}

function rowInsert(table: string, record: Readonly<Record<string, unknown>>): Statement {
  const columns = Object.keys(record).filter((k) => record[k] !== undefined);
  const params = columns.map((_, i) => '$' + String(i + 1)).join(', ');
  return {
    text: `INSERT INTO ${ident(table)} (${columns.map(ident).join(', ')}) VALUES (${params}) RETURNING *`,
    values: columns.map((c) => record[c]),
  };
}

/** `UPDATE ... SET a = $1 WHERE key = $n RETURNING *` for a single-column key (see `rowInsert`). */
function rowUpdate(
  table: string,
  changes: Readonly<Record<string, unknown>>,
  key: { column: string; value: unknown },
): Statement {
  const columns = Object.keys(changes).filter((k) => changes[k] !== undefined);
  const sets = columns.map((c, i) => ident(c) + ' = $' + String(i + 1)).join(', ');
  return {
    text: `UPDATE ${ident(table)} SET ${sets} WHERE ${ident(key.column)} = $${columns.length + 1} RETURNING *`,
    values: [...columns.map((c) => changes[c]), key.value],
  };
}

export function createProviderService(deps: ProviderServiceDeps): ProviderService {
  const { pool, clock, client } = deps;
  const budgetMs = deps.testBudgetMs ?? DEFAULT_TEST_BUDGET_MS;

  /** Forgets the D4-L2 and schema fallbacks of these tiers (and so any Admin change shows at once). */
  function clearMemory(entries: readonly MemoryEntry[]): void {
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.baseUrl, entry.path, entry.model, entry.tier]);
      if (seen.has(key)) continue;
      seen.add(key);
      const scope = {
        baseUrl: entry.baseUrl,
        ...(entry.path === '' ? {} : { path: entry.path }),
        model: entry.model,
        tier: entry.tier,
      };
      client.clearEffortMemory(scope);
      client.clearSchemaMemory(scope);
    }
  }

  function seal(plain: string): Result<Buffer> {
    const sealed = encrypt(plain, deps.keys.encryptionKey);
    if (!sealed.ok) return err(commandError('internal', MSG.encrypt));
    return ok(Buffer.from(sealed.value, 'utf8'));
  }

  /** Locks the acting admin (share) and checks they are still an active admin. */
  async function lockActor(tx: Tx, actorId: string): Promise<Result<void>> {
    const locked = await lockUsers(tx, [actorId], 'share');
    return isActiveAdmin(locked.get(actorId))
      ? ok(undefined)
      : err(commandError('forbidden', MSG.notAdmin));
  }

  async function mappingOf(db: { query: Tx['query'] }): Promise<MappingRow[]> {
    return db.query<MappingRow>(`${MAPPING_SQL} ORDER BY t.tier`);
  }

  // ---- providers ------------------------------------------------------------------------

  async function listProviders(): Promise<ProviderView[]> {
    const { rows } = await pool.query<ProviderRow>(
      'SELECT * FROM model_providers ORDER BY created_at, id',
    );
    return rows.map(providerView);
  }

  async function createProvider(
    actorId: string,
    input: ProviderCreateInput,
  ): Promise<Result<ProviderView>> {
    let secretEnc: Buffer | null = null;
    if (input.secret !== undefined) {
      const sealed = seal(input.secret);
      if (!sealed.ok) return sealed;
      secretEnc = sealed.value;
    }
    let headersEnc: Buffer | null = null;
    if (input.extraHeaders !== undefined && Object.keys(input.extraHeaders).length > 0) {
      const sealed = seal(JSON.stringify(input.extraHeaders));
      if (!sealed.ok) return sealed;
      headersEnc = sealed.value;
    }
    const path =
      input.path !== undefined && input.path !== ''
        ? input.path
        : input.kind === 'llm'
          ? DEFAULT_PATHS[input.apiFormat]
          : '';
    const now = clock.now();
    const statement = rowInsert('model_providers', {
      name: input.name,
      kind: input.kind,
      api_format: input.apiFormat,
      base_url: input.baseUrl,
      path,
      auth_header: input.authHeader ?? PROVIDER_DEFAULTS.authHeader,
      auth_scheme: input.authScheme ?? PROVIDER_DEFAULTS.authScheme,
      secret_enc: secretEnc,
      extra_headers_enc: headersEnc,
      extra_body: JSON.stringify(input.extraBody ?? {}),
      omit_fields: input.omitFields ?? [],
      stream_format: input.streamFormat ?? PROVIDER_DEFAULTS.streamFormat,
      timeout_ms: input.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs,
      max_retries: input.maxRetries ?? PROVIDER_DEFAULTS.maxRetries,
      reasoning_passback_field: input.reasoningPassbackField ?? null,
      created_at: now,
      updated_at: now,
    });
    const created = await guardedTx(pool, async (tx) => {
      const actor = await lockActor(tx, actorId);
      if (!actor.ok) return actor;
      const [row] = await tx.query<ProviderRow>(statement.text, statement.values);
      if (row === undefined) throw new Error('createProvider: insert returned no row');
      await writeAudit(
        tx,
        'provider.created',
        { actorId, clock },
        { providerId: row.id, kind: row.kind },
      );
      if (secretEnc !== null || headersEnc !== null) {
        await writeAudit(tx, 'provider.secret_set', { actorId, clock }, { providerId: row.id });
      }
      return ok(row);
    });
    return created.ok ? ok(providerView(created.value)) : created;
  }

  async function updateProvider(
    actorId: string,
    id: string,
    patch: ProviderPatchInput,
  ): Promise<Result<ProviderView>> {
    let secretEnc: Buffer | null | undefined;
    if (patch.secret !== undefined) {
      if (patch.secret === null) secretEnc = null;
      else {
        const sealed = seal(patch.secret);
        if (!sealed.ok) return sealed;
        secretEnc = sealed.value;
      }
    }
    let headersEnc: Buffer | null | undefined;
    if (patch.extraHeaders !== undefined) {
      if (patch.extraHeaders === null || Object.keys(patch.extraHeaders).length === 0) {
        headersEnc = null;
      } else {
        const sealed = seal(JSON.stringify(patch.extraHeaders));
        if (!sealed.ok) return sealed;
        headersEnc = sealed.value;
      }
    }
    let memory: MemoryEntry[] = [];
    const updated = await guardedTx(pool, async (tx) => {
      const actor = await lockActor(tx, actorId);
      if (!actor.ok) return actor;
      const [row] = await tx.query<ProviderRow>(
        'SELECT * FROM model_providers WHERE id = $1 FOR NO KEY UPDATE',
        [id],
      );
      if (row === undefined) return err(commandError('not_found', MSG.providerNotFound));
      const before = await tx.query<MappingRow>(`${MAPPING_SQL} WHERE t.provider_id = $1`, [id]);

      const next: Record<string, unknown> = {};
      const set = (column: string, value: unknown, current: unknown): void => {
        if (JSON.stringify(value) !== JSON.stringify(current)) next[column] = value;
      };
      if (patch.name !== undefined) set('name', patch.name, row.name);
      if (patch.kind !== undefined) set('kind', patch.kind, row.kind);
      if (patch.apiFormat !== undefined) set('api_format', patch.apiFormat, row.api_format);
      if (patch.baseUrl !== undefined) set('base_url', patch.baseUrl, row.base_url);
      // A path that was the old format's default follows the format when the path is not given.
      const kind = patch.kind ?? row.kind;
      const followsFormat =
        patch.path === undefined &&
        patch.apiFormat !== undefined &&
        kind === 'llm' &&
        row.path === DEFAULT_PATHS[row.api_format];
      if (patch.path !== undefined) set('path', patch.path, row.path);
      else if (followsFormat && patch.apiFormat !== undefined) {
        set('path', DEFAULT_PATHS[patch.apiFormat], row.path);
      }
      if (patch.authHeader !== undefined) set('auth_header', patch.authHeader, row.auth_header);
      if (patch.authScheme !== undefined) set('auth_scheme', patch.authScheme, row.auth_scheme);
      if (patch.extraBody !== undefined) {
        // jsonb returns keys in its own order: compare the content, not the key order.
        if (canonicalJson(patch.extraBody) !== canonicalJson(row.extra_body)) {
          next.extra_body = JSON.stringify(patch.extraBody);
        }
      }
      if (patch.omitFields !== undefined) set('omit_fields', patch.omitFields, row.omit_fields);
      if (patch.streamFormat !== undefined) {
        set('stream_format', patch.streamFormat, row.stream_format);
      }
      if (patch.timeoutMs !== undefined) set('timeout_ms', patch.timeoutMs, row.timeout_ms);
      if (patch.maxRetries !== undefined) set('max_retries', patch.maxRetries, row.max_retries);
      if (patch.reasoningPassbackField !== undefined) {
        set('reasoning_passback_field', patch.reasoningPassbackField, row.reasoning_passback_field);
      }
      let archivedNow = false;
      if (patch.archived === true && row.archived_at === null) {
        next.archived_at = clock.now();
        archivedNow = true;
      }
      if (patch.archived === false && row.archived_at !== null) next.archived_at = null;
      // Archiving has its own audit action (`provider.deactivated`), so it is not a changed field.
      const fieldCount = Object.keys(next).length - (archivedNow ? 1 : 0);
      // A write-only value: a new one always replaces; clearing counts only if one was stored.
      const secretChanged =
        secretEnc instanceof Buffer || (secretEnc === null && row.secret_enc !== null);
      const headersChanged =
        headersEnc instanceof Buffer || (headersEnc === null && row.extra_headers_enc !== null);
      if (secretChanged) next.secret_enc = secretEnc;
      if (headersChanged) next.extra_headers_enc = headersEnc;

      let current = row;
      if (Object.keys(next).length > 0) {
        next.updated_at = clock.now();
        const statement = rowUpdate('model_providers', next, { column: 'id', value: id });
        const [saved] = await tx.query<ProviderRow>(statement.text, statement.values);
        if (saved === undefined) throw new Error('updateProvider: update returned no row');
        current = saved;
      }
      if (fieldCount > 0) {
        await writeAudit(
          tx,
          'provider.updated',
          { actorId, clock },
          { providerId: id, fieldCount },
        );
      }
      if (archivedNow)
        await writeAudit(tx, 'provider.deactivated', { actorId, clock }, { providerId: id });
      if (secretChanged || headersChanged) {
        await writeAudit(tx, 'provider.secret_set', { actorId, clock }, { providerId: id });
      }
      // The tiers of this provider, as they were and as they are now (the URL may have changed).
      const after = await tx.query<MappingRow>(`${MAPPING_SQL} WHERE t.provider_id = $1`, [id]);
      memory = [...memoryEntries(before), ...memoryEntries(after)];
      return ok(current);
    });
    // Every update forgets the fallbacks of the provider's tiers, changed or not (D4-L2, P3-09).
    if (updated.ok) clearMemory(memory);
    return updated.ok ? ok(providerView(updated.value)) : updated;
  }

  // ---- tiers ----------------------------------------------------------------------------

  async function getTiers(): Promise<TiersView> {
    const { rows } = await pool.query<TierRow>('SELECT * FROM model_tiers ORDER BY tier');
    return {
      tiers: [...rows].sort(tierOrder).map(tierView),
      modelConnected: await modelConnected(poolQueryable(pool)),
    };
  }

  async function putTiers(actorId: string, input: TiersPutInput): Promise<Result<TiersView>> {
    const entries = [...input.tiers].sort(byTierName);
    const providerIds = [...new Set(entries.map((e) => e.providerId))].sort();
    let memory: MemoryEntry[] = [];
    const saved = await guardedTx(pool, async (tx) => {
      const actor = await lockActor(tx, actorId);
      if (!actor.ok) return actor;
      // Provider rows in ascending id before any tier write: the tier trigger takes FOR SHARE on
      // the provider, and two transactions that took them in different orders deadlocked.
      const providers = await tx.query<{ id: string }>(
        'SELECT id FROM model_providers WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE',
        [providerIds],
      );
      const found = new Set(providers.map((p) => p.id));
      for (const entry of entries) {
        if (!found.has(entry.providerId)) {
          const index = input.tiers.indexOf(entry);
          return err(validationError(`tiers.${index}.providerId`, MSG.providerNotFound));
        }
      }
      const old = new Map(
        (await tx.query<TierRow>('SELECT * FROM model_tiers ORDER BY tier FOR NO KEY UPDATE')).map(
          (r) => [r.tier, r] as const,
        ),
      );
      const before = await mappingOf(tx);
      for (const entry of entries) {
        const current = old.get(entry.tier);
        const sameModel =
          current !== undefined &&
          current.provider_id === entry.providerId &&
          current.model === entry.model;
        // What was learned about the old model does not describe a new one: learn again.
        const flagSupported =
          entry.reasoningEffortSupported !== undefined
            ? entry.reasoningEffortSupported
            : sameModel
              ? current.reasoning_effort_supported
              : null;
        const flagSchema =
          entry.jsonSchemaMode !== undefined
            ? entry.jsonSchemaMode
            : sameModel
              ? current.json_schema_mode
              : null;
        const values = {
          provider_id: entry.providerId,
          model: entry.model,
          reasoning_effort:
            entry.reasoningEffort ?? current?.reasoning_effort ?? DEFAULT_TIER_EFFORT[entry.tier],
          max_output_tokens:
            entry.maxOutputTokens ??
            current?.max_output_tokens ??
            DEFAULT_TIER_MAX_OUTPUT_TOKENS[entry.tier],
          context_window: entry.contextWindow ?? current?.context_window ?? DEFAULT_CONTEXT_WINDOW,
          json_schema_mode: flagSchema,
          reasoning_effort_supported: flagSupported,
        };
        const detected =
          current === undefined
            ? null
            : detectedContextAfterChange(
                current.detected_context,
                {
                  providerId: current.provider_id,
                  model: current.model,
                  contextWindow: current.context_window,
                },
                {
                  providerId: values.provider_id,
                  model: values.model,
                  contextWindow: values.context_window,
                },
              );
        const row = { ...values, detected_context: detected };
        const unchanged =
          current !== undefined &&
          (Object.keys(row) as (keyof typeof row)[]).every((k) => row[k] === current[k]);
        if (unchanged) continue;
        const now = clock.now();
        if (current === undefined) {
          const statement = rowInsert('model_tiers', {
            tier: entry.tier,
            ...row,
            created_at: now,
            updated_at: now,
          });
          // Two first-time mappings at once both see no row (there is nothing to lock): the later
          // one overwrites the earlier, as a PUT does, instead of failing on the primary key.
          const overwrite = Object.keys(row)
            .concat('updated_at')
            .map((c) => `${c} = EXCLUDED.${c}`)
            .join(', ');
          await tx.query(
            statement.text.replace(
              ' RETURNING *',
              ` ON CONFLICT (tier) DO UPDATE SET ${overwrite}`,
            ),
            statement.values,
          );
        } else {
          const statement = rowUpdate(
            'model_tiers',
            { ...row, updated_at: now },
            { column: 'tier', value: entry.tier },
          );
          await tx.query(statement.text, statement.values);
        }
        await writeAudit(
          tx,
          'tier.updated',
          { actorId, clock },
          { tier: entry.tier, providerId: entry.providerId, reason: 'mapped' },
        );
      }
      memory = [...memoryEntries(before), ...memoryEntries(await mappingOf(tx))];
      return ok(undefined);
    });
    if (!saved.ok) return saved;
    // Admin changes (and re-enables) never wait for a restart to take effect.
    clearMemory(memory);
    return ok(await getTiers());
  }

  // ---- Test connection ------------------------------------------------------------------

  /** Registers the decrypted secrets of providers so a test result can be scrubbed (design 9.6). */
  function registerCredentials(settings: readonly ProviderSettings[]): () => void {
    const undo: (() => void)[] = [];
    for (const s of settings) {
      const opened = decryptCredentials(s, deps.keys.encryptionKey);
      if (!opened.ok) continue;
      for (const value of credentialSecrets(opened.value)) undo.push(registerSecret(value));
    }
    return () => {
      for (const fn of undo) fn();
    };
  }

  function isComplete(report: ConnectionReport | undefined): report is ConnectionReport {
    return report !== undefined && report.cancelled !== true && report.timedOut !== true;
  }

  /** One tested tier: the row as tested and what the report says to store. */
  interface Learned {
    tested: TierRow;
    /** `updated_at` of the tested tier's provider when the test began: a later one means an edit. */
    testedAt: Date;
    update: TierCapabilityUpdate;
  }

  interface Persisted {
    /** Tiers whose results were stored. */
    tiers: Set<ModelTier>;
    /** Tiers whose results were dropped, and why. */
    skipped: Map<ModelTier, NotStoredReason>;
    /** Providers whose capabilities were stored. */
    providers: Set<string>;
  }

  /**
   * Persists what tests learned, in one transaction: the capabilities of each provider (merged
   * conservatively over its complete reports, absent fields keep their old value) and the learned
   * columns of each tier. Every provider involved, the providers of the learned tiers too (also in
   * a probe-only test, which has no provider report), is locked in ascending id, then the tiers in
   * tier order. A provider edited since the test began (`updated_at` moved), for its capabilities
   * and for each of its tiers, or a tier remapped since gets nothing: what was learned describes the
   * old setup. The result says what was stored and why the rest was not.
   */
  async function persist(
    actorId: string,
    learned: {
      providers: Map<string, { testedAt: Date; reports: ProviderCapabilities[] }>;
      tiers: Learned[];
    },
  ): Promise<Result<Persisted>> {
    const reported = [...learned.providers.keys()];
    const providerIds = [
      ...new Set([...reported, ...learned.tiers.map((l) => l.tested.provider_id)]),
    ].sort();
    const tiers = [...learned.tiers].sort((a, b) => byTierName(a.tested, b.tested));
    return guardedTx(pool, async (tx) => {
      const actor = await lockActor(tx, actorId);
      if (!actor.ok) return actor;
      const locked = new Map(
        (
          await tx.query<ProviderRow>(
            'SELECT * FROM model_providers WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
            [providerIds],
          )
        ).map((p) => [p.id, p] as const),
      );
      const currentTiers = new Map(
        (await tx.query<TierRow>('SELECT * FROM model_tiers ORDER BY tier FOR NO KEY UPDATE')).map(
          (r) => [r.tier, r] as const,
        ),
      );
      const storedProviders = new Set<string>();
      for (const id of providerIds) {
        const row = locked.get(id);
        const group = learned.providers.get(id);
        if (row === undefined || group === undefined) continue;
        if (row.updated_at.getTime() !== group.testedAt.getTime()) continue;
        const merged = mergeCapabilities(group.reports);
        const applied = applyCapabilities(row.capabilities, merged, clock.now());
        storedProviders.add(id);
        if (applied.changed === 0 && !applied.stamped) continue;
        // `updated_at` marks a change of settings; a test result does not move it.
        await tx.query('UPDATE model_providers SET capabilities = $2::jsonb WHERE id = $1', [
          id,
          JSON.stringify(applied.value),
        ]);
        // A test that only moved the time is not a settings change: no audit row for it.
        if (applied.changed === 0) continue;
        await writeAudit(
          tx,
          'provider.updated',
          { actorId, clock },
          { providerId: id, fieldCount: applied.changed },
        );
      }
      const storedTiers = new Set<ModelTier>();
      const skipped = new Map<ModelTier, NotStoredReason>();
      for (const item of tiers) {
        const current = currentTiers.get(item.tested.tier);
        if (
          current === undefined ||
          current.provider_id !== item.tested.provider_id ||
          current.model !== item.tested.model
        ) {
          skipped.set(item.tested.tier, 'tier_changed');
          continue;
        }
        const provider = locked.get(current.provider_id);
        if (provider === undefined || provider.updated_at.getTime() !== item.testedAt.getTime()) {
          skipped.set(current.tier, 'provider_changed');
          continue;
        }
        storedTiers.add(current.tier);
        // A probe of another window says nothing about this one.
        const update =
          current.context_window === item.tested.context_window
            ? item.update
            : withoutDetectedContext(item.update);
        const changes = tierColumnChanges(current, update);
        if (Object.keys(changes).length === 0) continue;
        const statement = rowUpdate(
          'model_tiers',
          { ...changes, updated_at: clock.now() } satisfies TierColumnChanges & {
            updated_at: Date;
          },
          { column: 'tier', value: current.tier },
        );
        await tx.query(statement.text, statement.values);
        await writeAudit(
          tx,
          'tier.updated',
          { actorId, clock },
          { tier: current.tier, providerId: current.provider_id, reason: 'tested' },
        );
      }
      return ok({ tiers: storedTiers, skipped, providers: storedProviders });
    });
  }

  function withoutDetectedContext(update: TierCapabilityUpdate): TierCapabilityUpdate {
    const copy = { ...update };
    delete copy.detectedContext;
    return copy;
  }

  async function loadProvider(id: string): Promise<ProviderRow | undefined> {
    const { rows } = await pool.query<ProviderRow>('SELECT * FROM model_providers WHERE id = $1', [
      id,
    ]);
    return rows[0];
  }

  async function testProvider(
    actorId: string,
    id: string,
    input: ProviderTestInput,
    options: TestRunOptions = {},
  ): Promise<Result<ProviderTestView>> {
    const row = await loadProvider(id);
    if (row === undefined) return err(commandError('not_found', MSG.providerNotFound));
    if (row.kind !== 'llm') return err(commandError('invalid_state', MSG.notTestable));
    // No outbound call, and no stored key sent anywhere, for a provider that was put away.
    if (row.archived_at !== null) {
      return err(commandError('invalid_state', MSG.archivedNotTestable));
    }
    const config = providerCallConfig(row, input.model);
    const unregister = registerCredentials([config.provider]);
    let safe: ConnectionReport;
    let complete = false;
    let capabilities: ProviderCapabilities = {};
    try {
      const report = await runConnectionTest(config, {
        client,
        timeBudgetMs: budgetMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
        ...(options.probe === true
          ? { probe: { contextWindow: input.contextWindow ?? DEFAULT_CONTEXT_WINDOW } }
          : {}),
        ...(input.routing === true ? { routing: true } : {}),
      });
      // Scrubbed while the secrets are still registered.
      safe = scrub(report);
      complete = isComplete(report);
      capabilities = report.capabilities;
    } finally {
      unregister();
    }
    let stored = false;
    let notStoredReason: NotStoredReason | undefined;
    if (complete) {
      const saved = await persist(actorId, {
        providers: new Map([[id, { testedAt: row.updated_at, reports: [capabilities] }]]),
        tiers: [],
      });
      if (!saved.ok) return saved;
      stored = saved.value.providers.has(id);
      if (!stored) notStoredReason = 'provider_changed';
    }
    // Whatever the outcome, the test cleared and re-learned fallbacks in this process: every tier
    // of the provider starts clean, and so does the model that was tried.
    clearMemory(await memoryForProviders([id]));
    client.clearEffortMemory({ baseUrl: row.base_url, model: input.model });
    client.clearSchemaMemory({ baseUrl: row.base_url, model: input.model });
    return ok({
      report: safe,
      stored,
      ...(notStoredReason === undefined ? {} : { notStoredReason }),
    });
  }

  /** The tiers of these providers as they are now: what to forget after a test. */
  async function memoryForProviders(providerIds: readonly string[]): Promise<MemoryEntry[]> {
    if (providerIds.length === 0) return [];
    const { rows } = await pool.query<MappingRow>(
      `${MAPPING_SQL} WHERE t.provider_id = ANY($1::uuid[])`,
      [[...providerIds]],
    );
    return memoryEntries(rows);
  }

  function scrub(report: ConnectionReport): ConnectionReport {
    return redactDeep(report) as ConnectionReport;
  }

  async function testTiers(
    actorId: string,
    options: TestRunOptions & { routing?: boolean } = {},
  ): Promise<Result<TiersTestView>> {
    const { rows: tierRows } = await pool.query<TierRow>('SELECT * FROM model_tiers ORDER BY tier');
    if (tierRows.length === 0) return err(commandError('invalid_state', MSG.noTiers));
    const { rows: providerRows } = await pool.query<ProviderRow>(
      'SELECT * FROM model_providers WHERE id = ANY($1::uuid[])',
      [[...new Set(tierRows.map((t) => t.provider_id))]],
    );
    const providers = new Map(providerRows.map((p) => [p.id, p] as const));
    const mapped = [...tierRows].sort(byTierName).flatMap((tier) => {
      const provider = providers.get(tier.provider_id);
      return provider === undefined
        ? []
        : [{ tier, provider, config: tierCallConfig(provider, tier) }];
    });
    const unregister = registerCredentials(mapped.map((m) => m.config.provider));
    const items: TierTestItem[] = [];
    const learned: Learned[] = [];
    const reportsByProvider = new Map<
      string,
      { testedAt: Date; reports: ProviderCapabilities[] }
    >();
    const addReport = (provider: ProviderRow, report: ConnectionReport): void => {
      const group = reportsByProvider.get(provider.id) ?? {
        testedAt: provider.updated_at,
        reports: [],
      };
      group.reports.push(report.capabilities);
      reportsByProvider.set(provider.id, group);
    };
    try {
      if (options.probe === 'only') {
        const signal = combinedSignal(options.signal, budgetMs);
        const groups = new Map<string, typeof mapped>();
        for (const m of mapped) {
          const key = `${m.tier.provider_id}\u0000${m.tier.model}\u0000${m.tier.context_window}`;
          groups.set(key, [...(groups.get(key) ?? []), m]);
        }
        for (const group of groups.values()) {
          const head = group[0];
          if (head === undefined) continue;
          const probe = await probeContext({
            client,
            config: head.config,
            contextWindow: head.tier.context_window,
            signal,
          });
          const stopped = probe.cancelled === true || probe.timedOut === true;
          for (const m of group) {
            const copy = redactDeep(structuredClone(probe)) as ContextProbeReport;
            items.push({ tier: m.tier.tier, probe: copy, stored: false });
            if (!stopped) {
              learned.push({
                tested: m.tier,
                testedAt: m.provider.updated_at,
                update: { tier: m.tier.tier, ...tierUpdateFromProbe(probe) },
              });
            }
          }
        }
      } else {
        const entries: TierTestEntry[] = mapped.map((m) => ({
          tier: m.tier.tier,
          providerId: m.tier.provider_id,
          config: m.config,
          reasoningEffort: m.tier.reasoning_effort,
          maxOutputTokens: m.tier.max_output_tokens,
          contextWindow: m.tier.context_window,
        }));
        const results = await runTierTests(entries, {
          client,
          timeBudgetMs: budgetMs,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.probe === true ? { probe: true } : {}),
          ...(options.routing === true ? { routing: true } : {}),
        });
        for (const r of results) {
          const m = mapped.find((x) => x.tier.tier === r.tier);
          if (m === undefined) continue;
          items.push({
            tier: r.tier,
            report: scrub(r.report),
            stored: false,
            ...(r.sharedWith === undefined ? {} : { sharedWith: r.sharedWith }),
          });
          if (!isComplete(r.report)) continue;
          addReport(m.provider, r.report);
          learned.push({
            tested: m.tier,
            testedAt: m.provider.updated_at,
            update: r.report.tierUpdate,
          });
        }
      }
    } finally {
      unregister();
    }
    const providerIds = [...new Set(mapped.map((m) => m.provider.id))];
    if (learned.length > 0 || reportsByProvider.size > 0) {
      const saved = await persist(actorId, { providers: reportsByProvider, tiers: learned });
      if (!saved.ok) return saved;
      for (const item of items) {
        if (saved.value.tiers.has(item.tier) && learned.some((l) => l.tested.tier === item.tier)) {
          item.stored = true;
        }
        const reason = saved.value.skipped.get(item.tier);
        if (reason !== undefined) item.notStoredReason = reason;
      }
    }
    // After any test or probe: every tier of every provider involved, not only the tested one.
    clearMemory(await memoryForProviders(providerIds));
    return ok({ results: items, ...(await getTiers()) });
  }

  return {
    listProviders,
    createProvider,
    updateProvider,
    getTiers,
    putTiers,
    testProvider,
    testTiers,
    modelConnected: () => modelConnected(poolQueryable(pool)),
  };
}

/** The caller's signal and a time budget as one signal. */
function combinedSignal(signal: AbortSignal | undefined, budgetMs: number): AbortSignal {
  const budget = AbortSignal.timeout(boundedTimeoutMs(budgetMs, DEFAULT_TEST_BUDGET_MS));
  return signal === undefined ? budget : AbortSignal.any([signal, budget]);
}

// ---------------------------------------------------------------------------------------------
// The handler ports of `ModelClient` (D4-L2 and the schema fallback)
// ---------------------------------------------------------------------------------------------

export interface TierFlagDeps {
  pool: Pool;
  clock: Clock;
}

/**
 * The ports `createModelRuntime` takes: when a provider rejects the reasoning-effort field or the
 * native response schema, the tier row records it (`reasoning_effort_supported = false`,
 * `json_schema_mode = 'prompt_only'`) and an audit row says the system did it. The statements
 * touch only the one tier row and never lock a provider. They change nothing when the flag is
 * already set. A failure is not caught here: the client ignores a throw from its ports.
 */
export function createTierFlagHandlers(
  deps: TierFlagDeps,
): Required<Pick<ModelRuntimeOptions, 'onReasoningEffortUnsupported' | 'onJsonSchemaUnsupported'>> {
  async function flag(
    tier: ModelTier,
    call: UnsupportedCall,
    column: 'reasoning_effort_supported' | 'json_schema_mode',
    value: false | 'prompt_only',
    reason: 'effort_unsupported' | 'schema_prompt_only',
  ): Promise<void> {
    if (!(TIER_NAMES as readonly string[]).includes(tier)) return;
    await withTx(deps.pool, async (tx) => {
      // Only the mapping the rejected call used: a call that began before an Admin remapped the
      // tier or changed the provider's address must not flag the new setup. The join reads the
      // provider and locks nothing on it.
      const rows = await tx.query<{ provider_id: string }>(
        `UPDATE model_tiers t SET ${column} = $2, updated_at = $3
           FROM model_providers p
          WHERE t.tier = $1 AND p.id = t.provider_id
            AND t.model = $4 AND p.base_url = $5 AND p.path = $6
            AND t.${column} IS DISTINCT FROM $2
          RETURNING t.provider_id`,
        [tier, value, deps.clock.now(), call.model, call.baseUrl, call.path],
      );
      const row = rows[0];
      if (row !== undefined) {
        await writeAudit(
          tx,
          'tier.updated',
          { actorId: null, clock: deps.clock },
          { tier, providerId: row.provider_id, reason, bySystem: true },
        );
      }
      return ok(undefined);
    });
  }
  return {
    onReasoningEffortUnsupported: (tier, call) =>
      flag(tier, call, 'reasoning_effort_supported', false, 'effort_unsupported'),
    onJsonSchemaUnsupported: (tier, call) =>
      flag(tier, call, 'json_schema_mode', 'prompt_only', 'schema_prompt_only'),
  };
}
