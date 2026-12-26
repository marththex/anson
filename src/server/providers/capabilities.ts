/**
 * Pure rules for what a Test connection report stores (design 9.7 item 7, P3-10 carry-overs):
 * `model_providers.capabilities` (one per provider) and the three learned columns of a tier row.
 * No database and no model call here; `service.ts` applies the results in one transaction.
 */
import type { ProviderCapabilities, TierCapabilityUpdate } from './test-connection.js';
import type { TierRow } from './config.js';

type SchemaVerdict = NonNullable<ProviderCapabilities['jsonSchemaMode']>;
type StreamVerdict = NonNullable<ProviderCapabilities['streaming']>;

/** Most restrictive first: a provider is only as good as its worst tested model. */
const SCHEMA_RANK: Readonly<Record<SchemaVerdict, number>> = {
  failed: 0,
  prompt_only: 1,
  native: 2,
};
const STREAM_RANK: Readonly<Record<StreamVerdict, number>> = { none: 0, ndjson: 1, sse: 2 };

function weakest<T extends string>(values: readonly T[], rank: Readonly<Record<T, number>>): T {
  let best: T | undefined;
  for (const value of values) {
    if (best === undefined || rank[value] < rank[best]) best = value;
  }
  if (best === undefined) throw new Error('weakest: no values');
  return best;
}

/**
 * Merges the capabilities learned by several tests of one provider (tiers on different models, or
 * one provider tested for two models) conservatively, field by field over the reports that have
 * the field: `toolCallsReliable` is true only if every tested model had it true, `jsonSchemaMode`
 * is the most restrictive verdict (failed, then prompt_only, then native) and `streaming` the
 * most restrictive format (none, then ndjson, then sse). A field no report learned stays absent.
 * The schema mode of one tier is also stored on that tier's row (`tierUpdate`), where it is exact.
 */
export function mergeCapabilities(reports: readonly ProviderCapabilities[]): ProviderCapabilities {
  const merged: ProviderCapabilities = {};
  const reliable = reports.flatMap((r) =>
    r.toolCallsReliable === undefined ? [] : [r.toolCallsReliable],
  );
  if (reliable.length > 0) merged.toolCallsReliable = reliable.every(Boolean);
  const schema = reports.flatMap((r) => (r.jsonSchemaMode === undefined ? [] : [r.jsonSchemaMode]));
  if (schema.length > 0) merged.jsonSchemaMode = weakest(schema, SCHEMA_RANK);
  const streaming = reports.flatMap((r) => (r.streaming === undefined ? [] : [r.streaming]));
  if (streaming.length > 0) merged.streaming = weakest(streaming, STREAM_RANK);
  return merged;
}

export const CAPABILITY_KEYS = ['toolCallsReliable', 'jsonSchemaMode', 'streaming'] as const;

/** The key of `model_providers.capabilities` that holds when the stored fields were last learned. */
export const CAPABILITY_TESTED_AT_KEY = 'testedAt';

/**
 * The stored capabilities with `learned` laid over them: a field the test did not learn keeps its
 * old value, and keys the app does not know are kept as they are. `changed` counts the fields whose
 * value differs from before (what the audit row records). When the test learned at least one field
 * and `testedAt` is given, the time is stored under `testedAt` (an ISO string) so the settings page
 * can say when the capabilities were last tested (P3-31); `stamped` says the stored value differs
 * from before only by that time. A later test replaces the time together with the fields it learned.
 */
export function applyCapabilities(
  stored: Readonly<Record<string, unknown>>,
  learned: ProviderCapabilities,
  testedAt?: Date,
): { value: Record<string, unknown>; changed: number; stamped: boolean } {
  const value: Record<string, unknown> = { ...stored };
  let changed = 0;
  let learnedAny = false;
  for (const key of CAPABILITY_KEYS) {
    const next = learned[key];
    if (next === undefined) continue;
    learnedAny = true;
    if (value[key] !== next) changed += 1;
    value[key] = next;
  }
  let stamped = false;
  if (learnedAny && testedAt !== undefined) {
    const iso = testedAt.toISOString();
    stamped = value[CAPABILITY_TESTED_AT_KEY] !== iso;
    value[CAPABILITY_TESTED_AT_KEY] = iso;
  }
  return { value, changed, stamped };
}

/** The tier columns a report may change. */
export interface TierColumnChanges {
  reasoning_effort_supported?: boolean;
  json_schema_mode?: 'native' | 'prompt_only';
  detected_context?: number | null;
}

const MAX_DETECTED = 10_000_000;

/**
 * What a report's `tierUpdate` changes in the tier row, as columns that differ from `row`:
 * `reasoningEffortSupported` (a boolean; `true` re-enables a flagged tier), `jsonSchemaMode`
 * (`native` or `prompt_only` only, never `failed`), and `detectedContext` (a number stores, `null`
 * clears, an absent field leaves it). A value of another type is ignored, so a malformed update
 * cannot reach the CHECK constraints.
 */
export function tierColumnChanges(row: TierRow, update: TierCapabilityUpdate): TierColumnChanges {
  const changes: TierColumnChanges = {};
  const supported = update.reasoningEffortSupported;
  if (typeof supported === 'boolean' && supported !== row.reasoning_effort_supported) {
    changes.reasoning_effort_supported = supported;
  }
  const mode: unknown = update.jsonSchemaMode;
  if ((mode === 'native' || mode === 'prompt_only') && mode !== row.json_schema_mode) {
    changes.json_schema_mode = mode;
  }
  if (Object.hasOwn(update, 'detectedContext')) {
    const detected = update.detectedContext;
    if (detected === null) {
      if (row.detected_context !== null) changes.detected_context = null;
    } else if (
      typeof detected === 'number' &&
      Number.isSafeInteger(detected) &&
      detected >= 1 &&
      detected <= MAX_DETECTED &&
      detected !== row.detected_context
    ) {
      changes.detected_context = detected;
    }
  }
  return changes;
}
