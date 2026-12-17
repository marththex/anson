import Fastify from 'fastify';
import { createOriginPolicy, registerHostRule } from './origin.js';
import type { RequestOriginInfo } from './origin.js';

const policy = createOriginPolicy({
  publicUrl: 'https://anson.example.com',
  allowedHosts: ['anson.lan', 'Pod-One'],
});

describe('Host allow-list', () => {
  it.each<[string | undefined, boolean]>([
    ['anson.example.com', true],
    ['anson.example.com:8443', true],
    ['ANSON.EXAMPLE.COM', true],
    ['anson.lan', true],
    ['anson.lan:3000', true],
    ['pod-one:3000', true],
    ['localhost', true],
    ['localhost:3000', true],
    ['127.0.0.1:3000', true],
    ['[::1]:3000', true],
    ['[::1]', true],
    ['evil.com', false],
    ['evil.com:3000', false],
    ['anson.example.com.evil.com', false],
    ['evilanson.lan', false],
    ['192.168.1.5:3000', false],
    ['0.0.0.0:3000', false],
    ['anson.lan@evil.com', false],
    ['evil.com/anson.lan', false],
    ['anson.lan evil.com', false],
    ['anson.lan\\evil.com', false],
    ['127.1:3000', true], // URL normalises loopback spellings to 127.0.0.1
    ['', false],
    [undefined, false],
  ])('Host %j allowed: %s', (host, allowed) => {
    expect(policy.isHostAllowed(host)).toBe(allowed);
  });
});

describe('Origin rule', () => {
  const lan: RequestOriginInfo = { protocol: 'http', host: 'anson.lan:3000' };
  const localhost: RequestOriginInfo = { protocol: 'http', host: 'localhost:3000' };
  const loopbackIp: RequestOriginInfo = { protocol: 'http', host: '127.0.0.1:3000' };
  const defaultPort: RequestOriginInfo = { protocol: 'http', host: 'localhost' };
  const secure: RequestOriginInfo = { protocol: 'https', host: 'anson.example.com' };

  it.each<[string, RequestOriginInfo, string | undefined, boolean]>([
    // The request's own origin: scheme, host and port all match.
    ['own origin', lan, 'http://anson.lan:3000', true],
    ['own origin, host case', lan, 'http://ANSON.LAN:3000', true],
    ['other scheme', lan, 'https://anson.lan:3000', false],
    ['missing port', lan, 'http://anson.lan', false],
    ['other port', lan, 'http://anson.lan:3001', false],
    ['other host', lan, 'http://evil.com:3000', false],
    ['suffix host', lan, 'http://anson.lan.evil.com:3000', false],
    // The configured public origin, from any request host.
    ['public origin', lan, 'https://anson.example.com', true],
    ['public origin, explicit default port', lan, 'https://anson.example.com:443', true],
    ['public origin, other port', lan, 'https://anson.example.com:8443', false],
    ['public origin, other scheme', lan, 'http://anson.example.com', false],
    // Loopback aliases need a loopback request and the same port and scheme.
    ['localhost to localhost', localhost, 'http://localhost:3000', true],
    ['127.0.0.1 alias of localhost', localhost, 'http://127.0.0.1:3000', true],
    ['[::1] alias of localhost', localhost, 'http://[::1]:3000', true],
    ['localhost alias of 127.0.0.1', loopbackIp, 'http://localhost:3000', true],
    ['alias on another port', localhost, 'http://127.0.0.1:3001', false],
    ['alias without port', localhost, 'http://127.0.0.1', false],
    ['alias on another scheme', localhost, 'https://127.0.0.1:3000', false],
    ['alias of a LAN host', lan, 'http://localhost:3000', false],
    ['default ports are equal', defaultPort, 'http://127.0.0.1:80', true],
    ['default port implied', defaultPort, 'http://127.0.0.1', true],
    ['default port against explicit', defaultPort, 'http://127.0.0.1:3000', false],
    ['https own origin with default port', secure, 'https://anson.example.com:443', true],
    // Malformed or non-origin values.
    ['absent', lan, undefined, false],
    ['null', lan, 'null', false],
    ['empty', lan, '', false],
    ['not a URL', lan, 'anson.lan:3000', false],
    ['path', lan, 'http://anson.lan:3000/x', false],
    ['credentials', lan, 'http://user@anson.lan:3000', false],
    ['query', lan, 'http://anson.lan:3000?x=1', false],
    ['empty query', lan, 'http://anson.lan:3000?', false],
    ['empty fragment', lan, 'http://anson.lan:3000#', false],
    ['other protocol', lan, 'ftp://anson.lan:3000', false],
    ['file protocol', lan, 'file:///etc/passwd', false],
  ])('%s: Origin %j is %s', (_name, request, origin, allowed) => {
    expect(policy.isOriginAllowed(origin, request)).toBe(allowed);
  });

  it('rejects a malformed Host on the request', () => {
    expect(policy.isOriginAllowed('http://a.b', { protocol: 'http', host: 'a b' })).toBe(false);
    expect(policy.isOriginAllowed('http://a.b', { protocol: 'http', host: undefined })).toBe(false);
  });

  it('still honours the public origin when the Host is unusable', () => {
    expect(
      policy.isOriginAllowed('https://anson.example.com', { protocol: 'http', host: undefined }),
    ).toBe(true);
  });
});

describe('Host rule hook', () => {
  async function statusFor(method: 'GET' | 'HEAD' | 'POST', url: string, host: string) {
    const app = Fastify();
    registerHostRule(app, policy);
    app.route({
      method: ['GET', 'HEAD', 'POST'],
      url: '/api/health',
      handler: () => ({ ok: true }),
    });
    app.route({
      method: ['GET', 'HEAD', 'POST'],
      url: '/api/other',
      handler: () => ({ ok: true }),
    });
    app.route({ method: 'GET', url: '/', handler: () => 'page' });
    const res = await app.inject({ method, url, headers: { host } });
    await app.close();
    return res;
  }

  it('returns 403 forbidden for an unknown Host', async () => {
    const res = await statusFor('GET', '/api/other', 'evil.com');
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('forbidden');
  });

  it('applies to pages as well as the API', async () => {
    expect((await statusFor('GET', '/', 'evil.com')).statusCode).toBe(403);
    expect((await statusFor('GET', '/', 'anson.lan:3000')).statusCode).toBe(200);
  });

  it('lets GET and HEAD /api/health through by any Host, query string included', async () => {
    expect((await statusFor('GET', '/api/health', '10.42.0.7:3000')).statusCode).toBe(200);
    expect((await statusFor('GET', '/api/health?x=1', 'pod-9')).statusCode).toBe(200);
    expect((await statusFor('HEAD', '/api/health', 'pod-9')).statusCode).toBe(200);
  });

  it('does not exempt other methods or other paths', async () => {
    expect((await statusFor('POST', '/api/health', 'pod-9')).statusCode).toBe(403);
    expect((await statusFor('GET', '/api/health/x', 'pod-9')).statusCode).toBe(403);
  });
});
