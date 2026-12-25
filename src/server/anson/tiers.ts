/**
 * Tiers of the agent loop (design 7.2, 7.3): how many steps a run may take on each, which tier a
 * failed one moves up to, and what one call on a tier needs (provider, model, limits). The pure
 * parts are unit-tested; `loadTierSetup` reads the two tables.
 */
import { TIER_NAMES } from '../../shared/providers.js';
import { poolQueryable } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import type { Pool } from '../db/pool.js';
import { tierCallConfig } from '../providers/config.js';
import type { ProviderRow, TierRow } from '../providers/config.js';
import type { ModelCallConfig, ModelTier, ReasoningEffort } from '../providers/types.js';

export type { ModelTier };

/** Most model calls (steps) one run may spend on a tier: planner 10, writer 3, triage 2 (design 7.3). */
export const MAX_STEPS: Readonly<Record<ModelTier, number>> = {
  planner: 10,
  writer: 3,
  triage: 2,
};

/** The escalation chain, lowest first (design 7.3: triage to writer to planner). */
export const TIER_CHAIN: readonly ModelTier[] = ['triage', 'writer', 'planner'];

export function isModelTier(value: string): value is ModelTier {
  return (TIER_NAMES as readonly string[]).includes(value);
}

export function maxSteps(tier: ModelTier): number {
  return MAX_STEPS[tier];
}

/** The tier a failed task moves up to, or null for the planner (nothing is above it). */
export function nextTier(tier: ModelTier): ModelTier | null {
  const at = TIER_CHAIN.indexOf(tier);
  return TIER_CHAIN[at + 1] ?? null;
}

/** Everything one model call on a tier needs. */
export interface TierSetup {
  tier: ModelTier;
  /** `model_providers.id`, recorded on every `model_calls` row and beside stored reasoning items. */
  providerId: string;
  model: string;
  config: ModelCallConfig;
  reasoningEffort: ReasoningEffort;
  maxOutputTokens: number;
  contextWindow: number;
  detectedContext: number | null;
}

export function tierSetupFromRows(provider: ProviderRow, tier: TierRow): TierSetup {
  return {
    tier: tier.tier,
    providerId: provider.id,
    model: tier.model,
    config: tierCallConfig(provider, tier),
    reasoningEffort: tier.reasoning_effort,
    maxOutputTokens: tier.max_output_tokens,
    contextWindow: tier.context_window,
    detectedContext: tier.detected_context,
  };
}

/** Resolves a tier at the moment of a call (an Admin can change the mapping between two steps). */
export type TierResolver = (tier: ModelTier) => Promise<TierSetup | undefined>;

/**
 * The tier's setup from the database, or undefined when the tier has no row, its provider is
 * archived or the provider is not an `llm` one (not connected, never an error).
 */
export async function loadTierSetup(
  db: Queryable,
  tier: ModelTier,
): Promise<TierSetup | undefined> {
  const tiers = await db.query<TierRow>('SELECT * FROM model_tiers WHERE tier = $1', [tier]);
  const row = tiers[0];
  if (row === undefined) return undefined;
  const providers = await db.query<ProviderRow>(
    `SELECT * FROM model_providers WHERE id = $1 AND kind = 'llm' AND archived_at IS NULL`,
    [row.provider_id],
  );
  const provider = providers[0];
  return provider === undefined ? undefined : tierSetupFromRows(provider, row);
}

/** A resolver that reads the tier tables through the pool at every call. */
export function poolTierResolver(pool: Pool): TierResolver {
  return (tier) => loadTierSetup(poolQueryable(pool), tier);
}

/**
 * The key of a tier's calibration ratio: tier, provider and model. A ratio describes one tokenizer,
 * so a tier mapped to another provider or model starts from 1.0, whether the change came between
 * two steps or between two runs.
 */
export function calibrationKey(setup: Pick<TierSetup, 'tier' | 'providerId' | 'model'>): string {
  return `${setup.tier}|${setup.providerId}|${setup.model}`;
}
