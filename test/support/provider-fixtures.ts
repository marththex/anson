/**
 * Fixtures for the model client tests (P3-06): a provider row in the shape `ModelClient` takes,
 * with credentials encrypted under a throwaway key, and a request that needs no setup.
 */
import { randomBytes } from 'node:crypto';
import { encrypt } from '../../src/server/security/crypto';
import type {
  ModelCallConfig,
  ModelRequest,
  ProviderSettings,
} from '../../src/server/providers/types';

export interface ProviderFixtureOptions {
  /** Plain key; encrypted into `secretEnc`. `null` leaves the provider without a key. */
  secret?: string | null;
  /** Plain extra headers; encrypted into `extraHeadersEnc`. */
  extraHeaders?: Record<string, string>;
  settings?: Partial<ProviderSettings>;
  config?: Partial<ModelCallConfig>;
}

export interface ProviderFixture {
  key: Buffer;
  config: ModelCallConfig;
}

function sealed(plain: string, key: Buffer): string {
  const result = encrypt(plain, key);
  if (!result.ok) throw new Error('encrypt failed');
  return result.value;
}

/** A chat_completions provider on `baseUrl` (a fake server) with sensible defaults. */
export function providerFixture(
  baseUrl: string,
  options: ProviderFixtureOptions = {},
): ProviderFixture {
  const key = randomBytes(32);
  const secret = options.secret === undefined ? 'sk-test-0123456789abcdef' : options.secret;
  const extra = options.extraHeaders;
  const settings: ProviderSettings = {
    apiFormat: 'chat_completions',
    baseUrl,
    path: '/chat/completions',
    authHeader: 'Authorization',
    authScheme: 'Bearer',
    secretEnc: secret === null ? null : sealed(secret, key),
    extraHeadersEnc:
      extra === undefined || Object.keys(extra).length === 0
        ? null
        : sealed(JSON.stringify(extra), key),
    extraBody: {},
    omitFields: [],
    streamFormat: 'auto',
    timeoutMs: 5000,
    maxRetries: 0,
    reasoningPassbackField: null,
    ...options.settings,
  };
  return { key, config: { provider: settings, model: 'fake-model', ...options.config } };
}

export function modelRequest(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    system: 'You are a test assistant.',
    messages: [{ role: 'user', content: 'hello there' }],
    reasoningEffort: 'low',
    maxOutputTokens: 256,
    ...extra,
  };
}

/** Ciphertext of a key and extra headers under an existing encryption key (a credential edit). */
export function providerFixtureWithKey(
  key: Buffer,
  secret: string,
  extraHeaders: Record<string, string>,
): Pick<ProviderSettings, 'secretEnc' | 'extraHeadersEnc'> {
  return {
    secretEnc: sealed(secret, key),
    extraHeadersEnc: sealed(JSON.stringify(extraHeaders), key),
  };
}
