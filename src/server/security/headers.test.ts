import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { CSP_HEADER, HSTS_VALUE, registerSecurityHeaders } from './headers.js';

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; " +
  "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/** helmet joins directives with ';' alone; the design text uses '; '. Same policy. */
function normalized(header: string | string[] | undefined): string {
  return String(header)
    .split(';')
    .map((d) => d.trim())
    .join('; ');
}

function build(trustProxy?: string[]): FastifyInstance {
  const app = Fastify(trustProxy ? { trustProxy } : {});
  registerSecurityHeaders(app);
  app.get('/page', () => 'hello');
  return app;
}

describe('security headers', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('sets the design CSP exactly', async () => {
    app = build();
    const res = await app.inject({ url: '/page' });
    expect(CSP_HEADER).toBe(EXPECTED_CSP);
    expect(normalized(res.headers['content-security-policy'])).toBe(EXPECTED_CSP);
  });

  it('sets the other headers of REQ-SEC-02', async () => {
    app = build();
    const res = await app.inject({ url: '/page' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('same-origin');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('adds the headers to 404 responses too', async () => {
    app = build();
    const res = await app.inject({ url: '/missing' });
    expect(res.statusCode).toBe(404);
    expect(normalized(res.headers['content-security-policy'])).toBe(EXPECTED_CSP);
  });

  it('does not enable CORS', async () => {
    app = build();
    const res = await app.inject({ url: '/page', headers: { origin: 'http://evil.com' } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/page',
      headers: { origin: 'http://evil.com', 'access-control-request-method': 'POST' },
    });
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sends no HSTS over plain http', async () => {
    app = build();
    const res = await app.inject({ url: '/page', headers: { 'x-forwarded-proto': 'https' } });
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });

  it('sends HSTS when a trusted proxy reports https', async () => {
    app = build(['10.0.0.2']);
    const res = await app.inject({
      url: '/page',
      headers: { 'x-forwarded-proto': 'https' },
      remoteAddress: '10.0.0.2',
    });
    expect(res.headers['strict-transport-security']).toBe(HSTS_VALUE);
  });

  it('ignores a forwarded https claim from an untrusted address', async () => {
    app = build(['10.0.0.2']);
    const res = await app.inject({
      url: '/page',
      headers: { 'x-forwarded-proto': 'https' },
      remoteAddress: '10.0.0.9',
    });
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });
});
