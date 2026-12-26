import { ollamaConfig } from './config.js';
import { runPreflight } from './preflight.js';
import { startOllamaApp } from './support.js';

/**
 * Preflight and app start of the `ollama` project (design 2.5). Returns the teardown that stops the
 * app. A failed preflight throws (the run fails fast with the fix); an unreachable Ollama without
 * ANSON_E2E_REQUIRE_OLLAMA sets ANSON_E2E_OLLAMA_SKIP, which the specs turn into skipped tests.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const config = ollamaConfig();
  const nothing = (): Promise<void> => Promise.resolve();
  const result = await runPreflight(config);
  if (result.kind === 'fail') throw new Error(result.message);
  if (result.kind === 'skip') {
    process.env.ANSON_E2E_OLLAMA_SKIP = result.message;
    console.warn(`\n[ollama e2e] ${result.message}\n`);
    return nothing;
  }
  console.log(
    `[ollama e2e] model ${config.model}, context_window ${config.contextWindow}, probe: requested ${result.probe.requested} tokens, reported ${result.probe.reported}, ${result.probe.ms} ms`,
  );
  // startOllamaApp stops what it started when it fails (startE2eServer cleans up after itself).
  const started = await startOllamaApp();
  return () => started.stop();
}
