import { createModelClient } from '../../src/server/providers/model-client.js';
import { createProviderTransportFromEnv } from '../../src/server/providers/http.js';
import { probeContext, type ContextProbeReport } from '../../src/server/providers/probe.js';
import type { ModelCallConfig } from '../../src/server/providers/types.js';
import { PROBE_BUDGET_MS, type OllamaE2eConfig } from './config.js';

// Preflight of the Ollama e2e project (design 2.5). This is test code, so it may call Ollama's own
// API; the context probe is the same `probeContext` that Test connection uses.

export type PreflightResult =
  | { kind: 'ok'; probe: ContextProbeReport }
  | { kind: 'skip'; message: string }
  | { kind: 'fail'; message: string };

/** The exact fix of design 2.5, printed when the server cut or refused the probe prompt. */
export const CONTEXT_FIX =
  'Ollama context is too small. Start Ollama with OLLAMA_CONTEXT_LENGTH=32768 (or at least 16384), ' +
  'or start a second Ollama: `OLLAMA_HOST=127.0.0.1:11435 OLLAMA_CONTEXT_LENGTH=32768 ollama serve` ' +
  'and set `OLLAMA_URL=http://127.0.0.1:11435/v1`';

const REACH_TIMEOUT_MS = 10_000;

interface ModelsReply {
  data?: { id?: unknown }[];
}

/** The model list of `GET {url}/models`, or `unreachable` when nothing answered. */
async function listModels(
  url: string,
): Promise<
  | { kind: 'ok'; ids: string[] }
  | { kind: 'unreachable'; why: string }
  | { kind: 'bad'; why: string }
> {
  let res: Response;
  try {
    res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(REACH_TIMEOUT_MS) });
  } catch (error) {
    // Connected but no answer in time: Ollama is up and unresponsive, which is a failure, not a skip.
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return {
        kind: 'bad',
        why: `GET ${url}/models did not answer within ${REACH_TIMEOUT_MS / 1000} s (Ollama may be busy loading a model).`,
      };
    }
    // Connection refused, DNS failure and the like: nothing is listening.
    return { kind: 'unreachable', why: error instanceof Error ? error.message : String(error) };
  }
  if (!res.ok) return { kind: 'bad', why: `GET ${url}/models answered ${res.status}.` };
  try {
    const body = (await res.json()) as ModelsReply;
    const ids = (body.data ?? []).flatMap((m) => (typeof m.id === 'string' ? [m.id] : []));
    return { kind: 'ok', ids };
  } catch {
    return { kind: 'bad', why: `GET ${url}/models did not answer with JSON.` };
  }
}

export function hasModel(ids: readonly string[], model: string): boolean {
  return ids.some((id) => id === model || id === `${model}:latest`);
}

/** What the probe found, in one line (no model text). */
export function describeProbe(report: ContextProbeReport): string {
  const parts = [`requested ${report.requested} tokens, server reported ${report.reported}`];
  if (report.cause !== undefined) parts.push(`cause: ${report.cause}`);
  if (report.detected !== undefined) parts.push(`context is at least ${report.detected}`);
  return parts.join('; ');
}

export async function runPreflight(config: OllamaE2eConfig): Promise<PreflightResult> {
  const listed = await listModels(config.url);
  if (listed.kind === 'unreachable') {
    const message = `Ollama is not reachable at ${config.url} (${listed.why}).`;
    return config.requireOllama
      ? {
          kind: 'fail',
          message: `${message} ANSON_E2E_REQUIRE_OLLAMA is set, so this is a failure.`,
        }
      : {
          kind: 'skip',
          message: `${message} Skipping the Ollama e2e project (set ANSON_E2E_REQUIRE_OLLAMA=1 to fail instead).`,
        };
  }
  if (listed.kind === 'bad') {
    return { kind: 'fail', message: `Ollama is up at ${config.url} but ${listed.why}` };
  }
  if (!hasModel(listed.ids, config.model)) {
    return {
      kind: 'fail',
      message: `Model "${config.model}" is not available at ${config.url}. Run: ollama pull ${config.model}`,
    };
  }

  const transport = createProviderTransportFromEnv();
  if (!transport.ok) return { kind: 'fail', message: transport.error.message };
  const client = createModelClient({
    transport: transport.value,
    keys: { encryptionKey: new Uint8Array(32) },
  });
  const call: ModelCallConfig = {
    model: config.model,
    tier: 'triage',
    provider: {
      apiFormat: 'chat_completions',
      baseUrl: config.url,
      path: '',
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      secretEnc: null,
      extraHeadersEnc: null,
      extraBody: {},
      omitFields: [],
      streamFormat: 'auto',
      timeoutMs: 120_000,
      maxRetries: 0,
      reasoningPassbackField: null,
    },
  };
  let probe: ContextProbeReport;
  try {
    // An explicit budget: the default (300 s) is too short for a 16k-token prompt on a slow CPU host.
    probe = await probeContext({
      client,
      config: call,
      contextWindow: config.contextWindow,
      reasoningEffort: 'none',
      timeBudgetMs: PROBE_BUDGET_MS,
    });
  } finally {
    await client.shutdown();
    await transport.value.close();
  }
  if (probe.ok) return { kind: 'ok', probe };
  if (probe.error !== undefined || probe.cancelled === true || probe.timedOut === true) {
    const why =
      probe.timedOut === true ? 'it ran out of time' : (probe.error ?? 'it was cancelled');
    return {
      kind: 'fail',
      message: `The context probe reached no verdict (${why}; ${describeProbe(probe)}).`,
    };
  }
  return { kind: 'fail', message: `${CONTEXT_FIX}. Probe: ${describeProbe(probe)}.` };
}
