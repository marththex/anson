/**
 * The one place in `src/server` that performs outbound HTTP (REQ-SEC-07, design 9.5): an undici
 * `EnvHttpProxyAgent` that honours `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` and trusts an extra
 * CA bundle (`ANSON_CA_BUNDLE` or `NODE_EXTRA_CA_CERTS`) on top of the default CAs. Everything
 * else (`client.ts`, adapters, test-connection, the transcription client) calls `providerFetch`.
 * A test (`outbound-guard.test.ts`) fails if another module in `src/server` goes out by itself.
 */
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import type { Dispatcher } from 'undici';
import { err, ok, type Result } from '../../shared/index.js';
import type { Config } from '../config.js';
import { registerSecret } from '../security/redact.js';
import { modelError, type ModelError } from './errors.js';

/** Proxy and CA settings. A string (even empty) is used as given; `undefined` means "not set". */
export interface NetworkConfig {
  httpsProxy?: string;
  httpProxy?: string;
  noProxy?: string;
  /** Paths of PEM files with extra trusted CA certificates (added to the default CAs). */
  caBundlePaths: string[];
}

export type Env = Readonly<Record<string, string | undefined>>;

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Reads the variables from an environment. This is the one place that decides the precedence of
 * the proxy variables, and it is undici's: the lower-case name (`https_proxy`) wins over the
 * upper-case one (`HTTPS_PROXY`); an empty value counts as unset.
 */
export function networkConfigFromEnv(env: Env = process.env): NetworkConfig {
  const config: NetworkConfig = { caBundlePaths: [] };
  const https = nonEmpty(env.https_proxy) ?? nonEmpty(env.HTTPS_PROXY);
  const http = nonEmpty(env.http_proxy) ?? nonEmpty(env.HTTP_PROXY);
  const no = nonEmpty(env.no_proxy) ?? nonEmpty(env.NO_PROXY);
  if (https !== undefined) config.httpsProxy = https;
  if (http !== undefined) config.httpProxy = http;
  if (no !== undefined) config.noProxy = no;
  for (const path of [env.ANSON_CA_BUNDLE, env.NODE_EXTRA_CA_CERTS]) {
    const p = nonEmpty(path);
    if (p !== undefined && !config.caBundlePaths.includes(p)) config.caBundlePaths.push(p);
  }
  return config;
}

/**
 * From the parsed server config (`config.ts` reads only the upper-case names, and its proxy URLs
 * are `SecretValue`s), plus `NODE_EXTRA_CA_CERTS`. The proxy variables of `env` go through
 * `networkConfigFromEnv` first, so lower-case names behave the same on both entry points; the
 * config fills in what the environment lacks.
 */
export function networkConfigFromConfig(config: Config, env: Env = process.env): NetworkConfig {
  const fromEnv = networkConfigFromEnv(env);
  const network: NetworkConfig = { caBundlePaths: [] };
  const https = fromEnv.httpsProxy ?? config.httpsProxy?.reveal();
  const http = fromEnv.httpProxy ?? config.httpProxy?.reveal();
  const no = fromEnv.noProxy ?? config.noProxy;
  if (https !== undefined) network.httpsProxy = https;
  if (http !== undefined) network.httpProxy = http;
  if (no !== undefined) network.noProxy = no;
  for (const path of [config.caBundle, env.NODE_EXTRA_CA_CERTS]) {
    const p = nonEmpty(path);
    if (p !== undefined && !network.caBundlePaths.includes(p)) network.caBundlePaths.push(p);
  }
  return network;
}

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Default CAs plus every certificate in the given PEM files; an unreadable or empty file is an error. */
export function loadCaCertificates(
  paths: readonly string[],
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): Result<string[], ModelError> {
  const extra: string[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = readFile(path);
    } catch {
      return err(modelError('provider_error', `The CA bundle file could not be read: ${path}`));
    }
    const certificates = text.match(PEM_CERTIFICATE);
    if (certificates === null) {
      return err(
        modelError('provider_error', `The CA bundle file holds no PEM certificate: ${path}`),
      );
    }
    // A block that does not parse would fail at the first connection; fail now, with the file name.
    for (const pem of certificates) {
      try {
        new X509Certificate(pem);
      } catch {
        return err(
          modelError('provider_error', `The CA bundle file holds an invalid certificate: ${path}`),
        );
      }
    }
    extra.push(...certificates);
  }
  return ok([...rootCertificates, ...extra]);
}

/** Proxy URLs can carry a user and password: both are registered so `redact` removes them. */
function registerProxySecrets(urls: readonly (string | undefined)[]): (() => void)[] {
  const done: (() => void)[] = [];
  for (const url of urls) {
    if (url === undefined || url === '') continue;
    done.push(registerSecret(url));
    try {
      const parsed = new URL(url);
      done.push(registerSecret(decodeURIComponent(parsed.password)));
      done.push(registerSecret(parsed.password));
    } catch {
      // Not a URL: the whole string is registered above.
    }
  }
  return done;
}

/**
 * The outbound connection pool. One per process: the proxy and CA settings are process-level and
 * read at start (design 9.5), so changing them means a restart. The owner (the model client wiring,
 * P3-06) creates it at startup, aborts in-flight runs and then closes it on shutdown. A request
 * after `close()` fails at once with a non-retryable `provider_error`.
 */
export interface ProviderTransport {
  readonly dispatcher: Dispatcher;
  /** Closes the connection pools and unregisters the proxy secrets. Safe to call twice. */
  close(): Promise<void>;
}

export type AgentOptions = NonNullable<ConstructorParameters<typeof EnvHttpProxyAgent>[0]>;

/**
 * The agent options. Explicit strings (empty when unset) keep undici from reading the process
 * environment behind our back. Note undici's rule: with no https proxy but an http one, https
 * requests also go through the http proxy (curl would go direct). `headersTimeout` and
 * `bodyTimeout` are 0 (off): undici's defaults of 300 s would cut a slow reply short of the
 * provider's `timeout_ms`, and the client enforces that itself.
 */
export function buildAgentOptions(network: NetworkConfig, ca?: readonly string[]): AgentOptions {
  const options: AgentOptions = {
    httpProxy: network.httpProxy ?? '',
    httpsProxy: network.httpsProxy ?? '',
    noProxy: network.noProxy ?? '',
    headersTimeout: 0,
    bodyTimeout: 0,
  };
  if (ca !== undefined) {
    // `connect` carries the CA to direct connections and (merged by undici) to the target of a
    // tunnel; `proxyTls` covers an https:// proxy that a corporate CA signs.
    options.connect = { ca: [...ca] };
    options.proxyTls = { ca: [...ca] };
  }
  return options;
}

/** Builds the agent from the network settings. */
export function createProviderTransport(
  network: NetworkConfig,
  readFile?: (path: string) => string,
): Result<ProviderTransport, ModelError> {
  let ca: string[] | undefined;
  if (network.caBundlePaths.length > 0) {
    const certificates = loadCaCertificates(network.caBundlePaths, readFile);
    if (!certificates.ok) return certificates;
    ca = certificates.value;
  }
  for (const [variable, value] of [
    ['HTTPS_PROXY', network.httpsProxy],
    ['HTTP_PROXY', network.httpProxy],
  ] as const) {
    if (value !== undefined && value !== '' && !isProxyUrl(value)) {
      return err(invalidProxy(variable));
    }
  }
  const options = buildAgentOptions(network, ca);
  let dispatcher: EnvHttpProxyAgent;
  try {
    dispatcher = new EnvHttpProxyAgent(options);
  } catch {
    return err(invalidProxy('HTTPS_PROXY or HTTP_PROXY'));
  }
  // Registered only now: a failed build above leaves nothing behind in the registry.
  const unregister = registerProxySecrets([network.httpsProxy, network.httpProxy]);
  let closing: Promise<void> | undefined;
  return ok({
    dispatcher,
    close: () => {
      closing ??= (async () => {
        for (const done of unregister) done();
        await dispatcher.close();
      })();
      return closing;
    },
  });
}

/** True for `http://host[:port]` and `https://host[:port]` (undici supports no other scheme here). */
function isProxyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/** Names the variable, never the value: it can hold a password. */
function invalidProxy(variable: string): ModelError {
  return modelError(
    'provider_error',
    `The proxy URL is not valid (${variable}): use http://host:port or https://host:port.`,
  );
}

/** Transport configured from the process environment. */
export function createProviderTransportFromEnv(
  env: Env = process.env,
): Result<ProviderTransport, ModelError> {
  return createProviderTransport(networkConfigFromEnv(env));
}

export interface ProviderFetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

export type ProviderResponse = Awaited<ReturnType<typeof undiciFetch>>;

/**
 * The single outbound HTTP call. Redirects are not followed: a provider that redirects is
 * misconfigured, and a redirect could carry the API key to another host.
 */
export function providerFetch(
  transport: ProviderTransport,
  url: string,
  init: ProviderFetchInit,
): Promise<ProviderResponse> {
  return undiciFetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    redirect: 'manual',
    dispatcher: transport.dispatcher,
  });
}
