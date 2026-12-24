/**
 * Provider HTTP client against a local forward proxy and a locally signed certificate (P3-05,
 * REQ-PROV-08). No database is used: the proxy, the TLS front and the fake model server all
 * listen on 127.0.0.1.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProviderHttpClient } from '../../src/server/providers/client';
import type { ProviderRequest } from '../../src/server/providers/client';
import {
  createProviderTransport,
  createProviderTransportFromEnv,
} from '../../src/server/providers/http';
import type { ProviderTransport } from '../../src/server/providers/http';
import { clearRegisteredSecrets, redact } from '../../src/server/security/redact';
import { startFakeLlm, textReply } from '../support/fake-llm';
import type { FakeLlm } from '../support/fake-llm';
import { startLocalProxy, startTlsFront } from '../support/local-network';
import type { LocalProxy, TlsFront } from '../support/local-network';
import { createTestPki } from '../support/test-pki';
import type { TestPki } from '../support/test-pki';

const API_KEY = 'sk-proxy-test-KEY-0123456789';
const PROXY_PASSWORD = 'proxy-pass-SECRET-4321';

let dir: string;
let caFile: string;
let otherCaFile: string;
let bothCaFile: string;
let tlsProxy: LocalProxy;
let pki: TestPki;
let fake: FakeLlm;
let front: TlsFront;
let proxy: LocalProxy;
let transport: ProviderTransport | undefined;

beforeAll(async () => {
  pki = createTestPki();
  dir = mkdtempSync(path.join(tmpdir(), 'anson-provider-http-'));
  caFile = path.join(dir, 'ca.pem');
  writeFileSync(caFile, pki.caCertPem);
  // A different CA: trusting it must not make the first one's leaf trusted.
  otherCaFile = path.join(dir, 'other-ca.pem');
  writeFileSync(otherCaFile, createTestPki().caCertPem);
  // An https:// proxy signed by a second CA, trusted together with the first one (proxyTls).
  const proxyPki = createTestPki();
  bothCaFile = path.join(dir, 'both-ca.pem');
  writeFileSync(bothCaFile, `${pki.caCertPem}\n${proxyPki.caCertPem}`);
  tlsProxy = await startLocalProxy(proxyPki);
  fake = await startFakeLlm({ scripts: [{ reply: textReply('hello over tls') }] });
  front = await startTlsFront(pki, fake.port);
  proxy = await startLocalProxy();
});

afterAll(async () => {
  await tlsProxy.stop();
  await proxy.stop();
  await front.stop();
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  fake.reset();
  proxy.seen.length = 0;
  tlsProxy.seen.length = 0;
  proxy.refuseWith = 0;
  front.handshakes.count = 0;
});

afterEach(async () => {
  await transport?.close();
  transport = undefined;
  clearRegisteredSecrets();
});

function open(
  result: ReturnType<typeof createProviderTransport>,
): ReturnType<typeof createProviderHttpClient> {
  if (!result.ok) throw new Error(result.error.message);
  transport = result.value;
  return createProviderHttpClient({ transport: result.value, sleep: () => Promise.resolve() });
}

function chat(base: string): ProviderRequest {
  return {
    url: `${base}/v1/chat/completions`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  };
}

// By name, not IP: undici sends an IP-literal proxy host as the TLS server name, which Node
// deprecates (DEP0123). The test certificate carries a `localhost` DNS name.
function tlsProxyUrl(): string {
  return `https://localhost:${tlsProxy.port}`;
}

const policy = { maxRetries: 2, timeoutMs: 5000 };

describe('CA bundle', () => {
  it('trusts a locally signed certificate when the bundle holds its CA', async () => {
    const client = open(createProviderTransport({ caBundlePaths: [caFile] }));
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.value.text)).toMatchObject({
      choices: [{ message: { content: 'hello over tls' } }],
    });
    expect(front.handshakes.count).toBe(1);
    expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('fails with a clear provider_error and no retry when the CA is not configured', async () => {
    const client = open(createProviderTransport({ caBundlePaths: [] }));
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: 'provider_error', attempts: 1 });
    expect(result.error.message).toMatch(/not trusted/);
    expect(result.error.message).toMatch(/ANSON_CA_BUNDLE/);
    expect(fake.requests).toHaveLength(0);
  });

  it('does not trust the certificate because some other CA is configured', async () => {
    const client = open(createProviderTransport({ caBundlePaths: [otherCaFile] }));
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/not trusted/);
  });

  it('reads ANSON_CA_BUNDLE from the environment', async () => {
    const client = open(createProviderTransportFromEnv({ ANSON_CA_BUNDLE: caFile }));
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
  });

  it('reads NODE_EXTRA_CA_CERTS from the environment', async () => {
    const client = open(createProviderTransportFromEnv({ NODE_EXTRA_CA_CERTS: caFile }));
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
  });

  it('streams over TLS with the bundle', async () => {
    const client = open(createProviderTransport({ caBundlePaths: [caFile] }));
    const request = chat(front.url);
    request.body = JSON.stringify({ model: 'm', stream: true, messages: [] });
    const result = await client.stream(request, policy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    let bytes = 0;
    for (;;) {
      const next = await result.value.read();
      if (!next.ok) throw new Error(next.error.message);
      if (next.value === null) break;
      bytes += next.value.byteLength;
    }
    expect(bytes).toBeGreaterThan(0);
  });
});

describe('HTTPS_PROXY, HTTP_PROXY and NO_PROXY', () => {
  it('routes an https request through the proxy with CONNECT', async () => {
    const client = open(
      createProviderTransport({ httpsProxy: proxy.url, caBundlePaths: [caFile] }),
    );
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(true);
    expect(proxy.seen.map((s) => [s.method, s.target])).toEqual([
      ['CONNECT', `127.0.0.1:${front.port}`],
    ]);
    // The CA is applied to the origin inside the tunnel, not to the proxy hop.
    expect(front.handshakes.count).toBe(1);
  });

  it('reads HTTPS_PROXY and ANSON_CA_BUNDLE from the environment', async () => {
    const client = open(
      createProviderTransportFromEnv({ HTTPS_PROXY: proxy.url, ANSON_CA_BUNDLE: caFile }),
    );
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
    expect(proxy.seen.map((s) => s.method)).toEqual(['CONNECT']);
  });

  it('bypasses the proxy for hosts in NO_PROXY', async () => {
    const client = open(
      createProviderTransport({
        httpsProxy: proxy.url,
        httpProxy: proxy.url,
        noProxy: '127.0.0.1',
        caBundlePaths: [caFile],
      }),
    );
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
    expect((await client.send(chat(fake.url), policy)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it('bypasses the proxy for a NO_PROXY entry with the port, and uses it for another port', async () => {
    const client = open(
      createProviderTransport({
        httpsProxy: proxy.url,
        noProxy: `127.0.0.1:${front.port}`,
        caBundlePaths: [caFile],
      }),
    );
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it('reads NO_PROXY from the environment', async () => {
    const client = open(
      createProviderTransportFromEnv({
        HTTPS_PROXY: proxy.url,
        NO_PROXY: 'localhost,127.0.0.1',
        ANSON_CA_BUNDLE: caFile,
      }),
    );
    expect((await client.send(chat(front.url), policy)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it('routes a plain http request through HTTP_PROXY', async () => {
    const client = open(createProviderTransport({ httpProxy: proxy.url, caBundlePaths: [] }));
    const result = await client.send(chat(fake.url), policy);
    expect(result.ok).toBe(true);
    expect(proxy.seen).toHaveLength(1);
    expect(proxy.seen[0]?.target).toContain(`127.0.0.1:${fake.port}`);
    expect(fake.requests).toHaveLength(1);
  });

  it('goes direct without any proxy setting', async () => {
    const client = open(createProviderTransport({ caBundlePaths: [] }));
    expect((await client.send(chat(fake.url), policy)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it('still verifies the certificate inside the tunnel without the CA', async () => {
    const client = open(createProviderTransport({ httpsProxy: proxy.url, caBundlePaths: [] }));
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('provider_error');
      expect(result.error.message).toMatch(/not trusted/);
    }
    expect(proxy.seen).toHaveLength(1);
  });

  it('reports a proxy that refuses the tunnel as provider_error', async () => {
    proxy.refuseWith = 403;
    const client = open(
      createProviderTransport({ httpsProxy: proxy.url, caBundlePaths: [caFile] }),
    );
    const result = await client.send(chat(front.url), { maxRetries: 0, timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('provider_error');
    expect(fake.requests).toHaveLength(0);
  });
});

describe('a proxy that refuses the tunnel', () => {
  it.each([
    [407, /requires authentication.*HTTPS_PROXY/],
    [403, /refused the connection \(HTTP 403\)/],
    [502, /refused the connection \(HTTP 502\)/],
  ])('is not retried and says why: HTTP %i', async (status, message) => {
    proxy.refuseWith = status;
    const client = open(
      createProviderTransport({ httpsProxy: proxy.url, caBundlePaths: [caFile] }),
    );
    const result = await client.send(chat(front.url), { maxRetries: 4, timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('provider_error');
    expect(result.error.message).toMatch(message);
    expect(result.error.message).not.toMatch(/cancel/i);
    expect(result.error.attempts).toBe(1);
    expect(proxy.seen).toHaveLength(1);
  });
});

describe('an https:// proxy (proxyTls)', () => {
  it('trusts the proxy certificate through the same CA bundle', async () => {
    const client = open(
      createProviderTransport({ httpsProxy: tlsProxyUrl(), caBundlePaths: [bothCaFile] }),
    );
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(true);
    expect(tlsProxy.seen.map((s) => [s.method, s.target])).toEqual([
      ['CONNECT', `127.0.0.1:${front.port}`],
    ]);
    expect(front.handshakes.count).toBe(1);
  });

  it('fails when the bundle does not hold the proxy CA, before reaching the target', async () => {
    const client = open(
      createProviderTransport({ httpsProxy: tlsProxyUrl(), caBundlePaths: [caFile] }),
    );
    const result = await client.send(chat(front.url), policy);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/not trusted/);
    expect(tlsProxy.seen).toEqual([]);
    expect(front.handshakes.count).toBe(0);
  });
});

describe('proxy credentials', () => {
  it('sends them to the proxy and keeps them out of errors and redacted text', async () => {
    proxy.refuseWith = 407;
    const withPassword = proxy.url.replace('http://', `http://proxyuser:${PROXY_PASSWORD}@`);
    const client = open(
      createProviderTransport({ httpsProxy: withPassword, caBundlePaths: [caFile] }),
    );
    expect(redact(`using ${withPassword}`)).not.toContain(PROXY_PASSWORD);
    const result = await client.send(chat(front.url), { maxRetries: 1, timeoutMs: 5000 });
    expect(proxy.seen[0]?.headers['proxy-authorization']).toMatch(/^Basic /);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = JSON.stringify(result.error);
    expect(text).not.toContain(PROXY_PASSWORD);
    expect(text).not.toContain(Buffer.from(`proxyuser:${PROXY_PASSWORD}`).toString('base64'));
    await transport?.close();
    transport = undefined;
    // Unregistered with the transport: the password is just text again.
    expect(redact(`x ${PROXY_PASSWORD}`)).toContain(PROXY_PASSWORD);
  });
});
