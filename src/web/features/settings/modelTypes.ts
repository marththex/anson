// What the admin provider and tier routes return, as the Models tab reads it (design 5.2, 9.7).
// The web cannot import the server, so the shapes are written out here; the server tests pin them.
import type {
  ApiFormatName,
  EffortName,
  StreamFormatName,
  TierName,
} from '../../../shared/providers.js';

export interface ProviderRowView {
  id: string;
  name: string;
  kind: 'llm' | 'transcription';
  apiFormat: ApiFormatName;
  baseUrl: string;
  path: string;
  authHeader: string;
  authScheme: string;
  /** Whether a key is stored. The key itself never leaves the server. */
  secretSet: boolean;
  /** Whether extra headers are stored. Names and values never leave the server. */
  headersSet: boolean;
  extraBody: Record<string, unknown>;
  omitFields: string[];
  streamFormat: StreamFormatName;
  timeoutMs: number;
  maxRetries: number;
  reasoningPassbackField: string | null;
  /** From the latest test: `toolCallsReliable`, `jsonSchemaMode`, `streaming`, `testedAt`. */
  capabilities: Record<string, unknown>;
  archivedAt: string | null;
}

export interface TierRowView {
  tier: TierName;
  providerId: string;
  model: string;
  reasoningEffort: EffortName;
  maxOutputTokens: number;
  contextWindow: number;
  jsonSchemaMode: 'native' | 'prompt_only' | null;
  detectedContext: number | null;
  reasoningEffortSupported: boolean | null;
}

export interface TiersResponse {
  tiers: TierRowView[];
  modelConnected: boolean;
}

export interface ContextProbeView {
  requested: number;
  reported: number;
  ok: boolean;
  warn?: string;
  detected?: number;
  step?: number;
  cause?: 'cut' | 'rejected';
  detectedContext?: number | null;
  calls: number;
  ms: number;
  error?: string;
  cancelled?: true;
  timedOut?: true;
}

interface CheckView {
  ok: boolean;
  ms: number;
  error?: string;
  skipped?: true;
}

export interface ConnectionReportView {
  plain: CheckView;
  toolCall: CheckView & {
    passed: number;
    of: number;
    warn?: 'unreliable';
    inconclusive?: true;
  };
  jsonSchema: CheckView & {
    mode: 'native' | 'prompt_only' | 'failed';
    bySetting?: true;
    inconclusive?: true;
  };
  streaming: CheckView & { detected?: 'sse' | 'ndjson' | 'none' };
  reasoningEffort?: { effort: string; status: string };
  contextProbe?: ContextProbeView;
  routing?: { ok: boolean; ms: number; warn?: string };
  warnings: string[];
  cancelled?: true;
  timedOut?: true;
}

export type NotStoredReasonView = 'provider_changed' | 'tier_changed';

export interface ProviderTestResponse {
  report: ConnectionReportView;
  stored: boolean;
  notStoredReason?: NotStoredReasonView;
}

export interface TierTestItemView {
  tier: TierName;
  sharedWith?: TierName[];
  report?: ConnectionReportView;
  probe?: ContextProbeView;
  stored: boolean;
  notStoredReason?: NotStoredReasonView;
}

export interface TiersTestResponse extends TiersResponse {
  results: TierTestItemView[];
}

/** `2026-12-25T10:00:00.000Z` as the reader's local date and time; the text itself if it is not a date. */
export function formatWhen(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
