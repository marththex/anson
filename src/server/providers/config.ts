/**
 * Database rows of `model_providers` and `model_tiers` (migration 0005) and their mapping to the
 * shapes the model client takes (design 9.1, 9.2): `ProviderSettings` and `ModelCallConfig`.
 * Credentials stay encrypted in these shapes; the client opens them for one call at a time.
 */
import type { Queryable } from '../commands/context.js';
import { TIER_NAMES } from '../../shared/providers.js';
import type {
  ApiFormat,
  JsonSchemaMode,
  ModelCallConfig,
  ModelTier,
  ProviderSettings,
  ReasoningEffort,
  StreamFormat,
} from './types.js';

/** A `model_providers` row as `select *` returns it. */
export interface ProviderRow {
  id: string;
  name: string;
  kind: 'llm' | 'transcription';
  api_format: ApiFormat;
  base_url: string;
  path: string;
  auth_header: string;
  auth_scheme: string;
  secret_enc: Buffer | null;
  extra_headers_enc: Buffer | null;
  extra_body: Record<string, unknown>;
  omit_fields: string[];
  stream_format: StreamFormat;
  timeout_ms: number;
  max_retries: number;
  reasoning_passback_field: string | null;
  capabilities: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

/** A `model_tiers` row as `select *` returns it. */
export interface TierRow {
  tier: ModelTier;
  provider_id: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  max_output_tokens: number;
  context_window: number;
  json_schema_mode: JsonSchemaMode | null;
  detected_context: number | null;
  reasoning_effort_supported: boolean | null;
  created_at: Date;
  updated_at: Date;
}

/** The provider row as the client uses it (credentials still encrypted). */
export function providerSettingsFromRow(row: ProviderRow): ProviderSettings {
  return {
    apiFormat: row.api_format,
    baseUrl: row.base_url,
    path: row.path,
    authHeader: row.auth_header,
    authScheme: row.auth_scheme,
    secretEnc: row.secret_enc,
    extraHeadersEnc: row.extra_headers_enc,
    extraBody: row.extra_body,
    omitFields: row.omit_fields,
    streamFormat: row.stream_format,
    timeoutMs: row.timeout_ms,
    maxRetries: row.max_retries,
    reasoningPassbackField: row.reasoning_passback_field,
  };
}

/**
 * What one call on a tier needs: the provider, the tier's model and the two things the tier row
 * has learned (`reasoning_effort_supported`, `json_schema_mode`), so a fallback found once is not
 * rediscovered by every call, and the tier name, so the client can record a new fallback.
 */
export function tierCallConfig(provider: ProviderRow, tier: TierRow): ModelCallConfig {
  return {
    provider: providerSettingsFromRow(provider),
    model: tier.model,
    tier: tier.tier,
    reasoningEffortSupported: tier.reasoning_effort_supported,
    jsonSchemaMode: tier.json_schema_mode,
  };
}

/** A provider row with a model that is not mapped to a tier (the provider's own Test connection). */
export function providerCallConfig(provider: ProviderRow, model: string): ModelCallConfig {
  return { provider: providerSettingsFromRow(provider), model };
}

/**
 * `modelConnected` (REQ-PROV-04, decisions P3-04 review): all three tier rows exist and each
 * points at a non-archived `llm` provider. A missing row means "not connected", never an error;
 * the escalation chain and local replies treat it that way.
 */
export async function modelConnected(db: Queryable): Promise<boolean> {
  const rows = await db.query<{ n: string }>(
    `SELECT count(DISTINCT t.tier)::text AS n
       FROM model_tiers t
       JOIN model_providers p ON p.id = t.provider_id
      WHERE t.tier = ANY($1::text[]) AND p.kind = 'llm' AND p.archived_at IS NULL`,
    [[...TIER_NAMES]],
  );
  return Number(rows[0]?.n ?? 0) === TIER_NAMES.length;
}

/**
 * The call configuration of a tier, read from the database: provider settings, the tier's model
 * and its learned flags. Undefined when the tier has no row (not connected), never an error.
 */
export async function loadTierCallConfig(
  db: Queryable,
  tier: ModelTier,
): Promise<ModelCallConfig | undefined> {
  const tiers = await db.query<TierRow>('SELECT * FROM model_tiers WHERE tier = $1', [tier]);
  const row = tiers[0];
  if (row === undefined) return undefined;
  const providers = await db.query<ProviderRow>('SELECT * FROM model_providers WHERE id = $1', [
    row.provider_id,
  ]);
  const provider = providers[0];
  return provider === undefined ? undefined : tierCallConfig(provider, row);
}
