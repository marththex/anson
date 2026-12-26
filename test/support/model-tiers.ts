// Test helper for the agent loop (P3-20): a provider row pointing at a fake model server, and the
// three tier rows mapped to it, so `loadTierSetup` reads the same rows production reads.
import type { TestDb } from './db';
import type { ProviderFixture } from './provider-fixtures';
import type { ModelTier } from '../../src/server/providers/types';

export const TIER_MODELS: Readonly<Record<ModelTier, string>> = {
  triage: 'triage-model',
  writer: 'writer-model',
  planner: 'planner-model',
};

export interface ConnectOptions {
  /** Provider name (unique). Default `fake <n>`. */
  name?: string;
  apiFormat?: 'chat_completions' | 'responses';
  /** Model name per tier; the default is `TIER_MODELS`. Only the listed tiers are written. */
  models?: Partial<Record<ModelTier, string>>;
  maxOutputTokens?: number;
  contextWindow?: number;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  timeoutMs?: number;
}

let counter = 0;

/**
 * Inserts a provider (credentials sealed under the fixture's key) and points the tiers at it.
 * Returns the provider id. Calling it again with another name moves the listed tiers to the new
 * provider (an Admin switching providers).
 */
export async function connectTiers(
  db: Pick<TestDb, 'owner'>,
  fx: ProviderFixture,
  baseUrl: string,
  options: ConnectOptions = {},
): Promise<string> {
  counter += 1;
  const format = options.apiFormat ?? 'chat_completions';
  const sealed = fx.config.provider.secretEnc;
  const secret = typeof sealed === 'string' ? Buffer.from(sealed, 'utf8') : (sealed ?? null);
  const sealedHeaders = fx.config.provider.extraHeadersEnc;
  const headers =
    typeof sealedHeaders === 'string'
      ? Buffer.from(sealedHeaders, 'utf8')
      : (sealedHeaders ?? null);
  const inserted = await db.owner.query<{ id: string }>(
    `insert into model_providers (name, kind, api_format, base_url, path, secret_enc, timeout_ms,
                                  max_retries, stream_format, extra_headers_enc)
     values ($1, 'llm', $2, $3, $4, $5, $6, 0, 'auto', $7) returning id`,
    [
      options.name ?? `fake ${counter}`,
      format,
      baseUrl,
      format === 'responses' ? '/responses' : '/chat/completions',
      secret,
      options.timeoutMs ?? 5000,
      headers,
    ],
  );
  const providerId = (inserted.rows[0] as { id: string }).id;
  const models: Record<ModelTier, string> = { ...TIER_MODELS, ...options.models };
  const tiers = Object.keys(options.models ?? models) as ModelTier[];
  for (const tier of tiers) {
    await db.owner.query(
      `insert into model_tiers (tier, provider_id, model, reasoning_effort, max_output_tokens,
                                context_window)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (tier) do update
         set provider_id = excluded.provider_id, model = excluded.model,
             reasoning_effort = excluded.reasoning_effort,
             max_output_tokens = excluded.max_output_tokens,
             context_window = excluded.context_window, updated_at = now()`,
      [
        tier,
        providerId,
        models[tier],
        options.reasoningEffort ?? 'low',
        options.maxOutputTokens ?? 256,
        options.contextWindow ?? 32768,
      ],
    );
  }
  return providerId;
}
