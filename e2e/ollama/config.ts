// Settings of the Ollama e2e project (design 2.5). Read from the environment at each call, so global
// setup (which may set defaults) and the specs (which run in a worker) agree.

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434/v1';
export const DEFAULT_MODEL = 'qwen3:14b';
export const DEFAULT_CONTEXT = 16384;
/** Longest the whole context probe may take: a CPU host answers a 16k-token prompt slowly. */
export const PROBE_BUDGET_MS = 900_000;

export interface OllamaE2eConfig {
  /** Base URL of the OpenAI-compatible API, ending in `/v1`, without a trailing slash. */
  url: string;
  model: string;
  contextWindow: number;
  /** True when `ANSON_E2E_REQUIRE_OLLAMA=1`: an unreachable Ollama fails instead of skipping. */
  requireOllama: boolean;
}

export function ollamaConfig(env: NodeJS.ProcessEnv = process.env): OllamaE2eConfig {
  const rawContext = env.ANSON_E2E_CONTEXT;
  const parsed =
    rawContext === undefined || rawContext === '' ? DEFAULT_CONTEXT : Number(rawContext);
  if (!Number.isSafeInteger(parsed) || parsed < 1024) {
    throw new Error(
      `ANSON_E2E_CONTEXT must be a whole number of at least 1024, got "${rawContext}".`,
    );
  }
  return {
    url: (env.OLLAMA_URL || DEFAULT_OLLAMA_URL).replace(/\/+$/, ''),
    model: env.ANSON_E2E_MODEL || DEFAULT_MODEL,
    contextWindow: parsed,
    requireOllama: env.ANSON_E2E_REQUIRE_OLLAMA === '1' || env.ANSON_E2E_REQUIRE_OLLAMA === 'true',
  };
}

/** Set by global setup when the project is skipped (Ollama unreachable, not required): the reason. */
export function ollamaSkipReason(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.ANSON_E2E_OLLAMA_SKIP || undefined;
}
