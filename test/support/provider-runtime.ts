/**
 * A model runtime wired to a fake server, for tests of code built on `ModelClient` (Test connection,
 * the context probe). `FormatCase` lists the two request formats the tests run against.
 */
import { createModelRuntime } from '../../src/server/providers/model-client';
import type { ModelRuntime, ModelRuntimeOptions } from '../../src/server/providers/model-client';
import type { ModelTier, ProviderSettings } from '../../src/server/providers/types';
import { clearRegisteredSecrets } from '../../src/server/security/redact';
import { startFakeLlm } from './fake-llm';
import type { FakeLlm, FakeLlmOptions } from './fake-llm';
import { providerFixture } from './provider-fixtures';
import type { ProviderFixture, ProviderFixtureOptions } from './provider-fixtures';

export interface FormatCase {
  name: string;
  settings: Partial<ProviderSettings>;
  /** The key that carries the output limit in the request body. */
  limitOf: (body: Record<string, unknown>) => unknown;
  /** The reasoning-effort value in the request body, if sent. */
  effortOf: (body: Record<string, unknown>) => unknown;
}

export const FORMAT_CASES: readonly FormatCase[] = [
  {
    name: 'Chat Completions',
    settings: { apiFormat: 'chat_completions', path: '/chat/completions' },
    limitOf: (b) => b.max_tokens ?? b.max_completion_tokens,
    effortOf: (b) => b.reasoning_effort,
  },
  {
    name: 'Responses',
    settings: { apiFormat: 'responses', path: '/responses' },
    limitOf: (b) => b.max_output_tokens,
    effortOf: (b) => (b.reasoning as { effort?: unknown } | undefined)?.effort,
  },
];

export interface RuntimeSetup {
  server: FakeLlm;
  fx: ProviderFixture;
  runtime: ModelRuntime;
  /** Tiers recorded through `onReasoningEffortUnsupported`. */
  effortRecorded: ModelTier[];
  /** Tiers recorded through `onJsonSchemaUnsupported`. */
  schemaRecorded: ModelTier[];
}

/** Starts fakes and runtimes, and stops them all in `cleanup()` (call it from `afterEach`). */
export function createRuntimeHarness(): {
  setup(
    fake: FakeLlmOptions,
    provider?: ProviderFixtureOptions,
    extra?: Partial<ModelRuntimeOptions>,
  ): Promise<RuntimeSetup>;
  cleanup(): Promise<void>;
} {
  const fakes: FakeLlm[] = [];
  const runtimes: ModelRuntime[] = [];
  return {
    async setup(fake, provider = {}, extra = {}) {
      const server = await startFakeLlm(fake);
      fakes.push(server);
      const fx = providerFixture(server.baseUrl, provider);
      const effortRecorded: ModelTier[] = [];
      const schemaRecorded: ModelTier[] = [];
      const created = createModelRuntime({
        network: { caBundlePaths: [] },
        keys: { encryptionKey: fx.key },
        onReasoningEffortUnsupported: (tier) => {
          effortRecorded.push(tier);
        },
        onJsonSchemaUnsupported: (tier) => {
          schemaRecorded.push(tier);
        },
        httpDeps: { sleep: () => Promise.resolve() },
        ...extra,
      });
      if (!created.ok) throw new Error(created.error.message);
      runtimes.push(created.value);
      return { server, fx, runtime: created.value, effortRecorded, schemaRecorded };
    },
    async cleanup() {
      for (const r of runtimes.splice(0)) await r.close();
      for (const f of fakes.splice(0)) await f.stop();
      clearRegisteredSecrets();
    },
  };
}
