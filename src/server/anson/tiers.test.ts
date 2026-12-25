import type { Queryable } from '../commands/context.js';
import type { ProviderRow, TierRow } from '../providers/config.js';
import {
  MAX_STEPS,
  TIER_CHAIN,
  isModelTier,
  loadTierSetup,
  maxSteps,
  nextTier,
  tierSetupFromRows,
} from './tiers.js';

const provider = (over: Partial<ProviderRow> = {}): ProviderRow => ({
  id: 'p-1',
  name: 'Local',
  kind: 'llm',
  api_format: 'chat_completions',
  base_url: 'http://localhost:11434/v1',
  path: '/chat/completions',
  auth_header: 'Authorization',
  auth_scheme: 'Bearer',
  secret_enc: null,
  extra_headers_enc: null,
  extra_body: {},
  omit_fields: [],
  stream_format: 'auto',
  timeout_ms: 120000,
  max_retries: 2,
  reasoning_passback_field: null,
  capabilities: {},
  created_at: new Date(0),
  updated_at: new Date(0),
  archived_at: null,
  ...over,
});

const tier = (over: Partial<TierRow> = {}): TierRow => ({
  tier: 'writer',
  provider_id: 'p-1',
  model: 'qwen3:14b',
  reasoning_effort: 'low',
  max_output_tokens: 2048,
  context_window: 16384,
  json_schema_mode: null,
  detected_context: 8192,
  reasoning_effort_supported: null,
  created_at: new Date(0),
  updated_at: new Date(0),
  ...over,
});

describe('step limits (design 7.3)', () => {
  it('allows 10 planner, 3 writer and 2 triage steps', () => {
    expect(MAX_STEPS).toEqual({ planner: 10, writer: 3, triage: 2 });
    expect(maxSteps('planner')).toBe(10);
    expect(maxSteps('writer')).toBe(3);
    expect(maxSteps('triage')).toBe(2);
  });
});

describe('the escalation chain', () => {
  it('goes triage to writer to planner and stops there', () => {
    expect(TIER_CHAIN).toEqual(['triage', 'writer', 'planner']);
    expect(nextTier('triage')).toBe('writer');
    expect(nextTier('writer')).toBe('planner');
    expect(nextTier('planner')).toBeNull();
  });

  it('knows the tier names', () => {
    expect(isModelTier('writer')).toBe(true);
    expect(isModelTier('boss')).toBe(false);
    expect(isModelTier('')).toBe(false);
  });
});

describe('tierSetupFromRows', () => {
  it('carries the provider, model and limits of the tier', () => {
    const setup = tierSetupFromRows(provider(), tier());
    expect(setup).toMatchObject({
      tier: 'writer',
      providerId: 'p-1',
      model: 'qwen3:14b',
      reasoningEffort: 'low',
      maxOutputTokens: 2048,
      contextWindow: 16384,
      detectedContext: 8192,
    });
    expect(setup.config.model).toBe('qwen3:14b');
    expect(setup.config.provider.baseUrl).toBe('http://localhost:11434/v1');
    expect(setup.config.tier).toBe('writer');
  });
});

describe('loadTierSetup', () => {
  /** A database that answers the two selects of the loader from fixed rows. */
  function db(tiers: TierRow[], providers: ProviderRow[]): Queryable {
    return {
      query: <R>(text: string) =>
        Promise.resolve((text.includes('model_tiers') ? tiers : providers) as unknown as R[]),
    };
  }

  it('reads the tier and its provider', async () => {
    const setup = await loadTierSetup(db([tier()], [provider()]), 'writer');
    expect(setup?.providerId).toBe('p-1');
    expect(setup?.model).toBe('qwen3:14b');
  });

  it('is undefined (not connected, not an error) without a tier row or a usable provider', async () => {
    expect(await loadTierSetup(db([], [provider()]), 'writer')).toBeUndefined();
    expect(await loadTierSetup(db([tier()], []), 'writer')).toBeUndefined();
  });
});
