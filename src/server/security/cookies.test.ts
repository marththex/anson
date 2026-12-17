import Fastify from 'fastify';
import {
  SECURE_SESSION_COOKIE,
  SESSION_COOKIE,
  clearSessionCookies,
  cookieSecure,
  readSessionCookie,
  sessionCookieName,
  sessionSetCookies,
} from './cookies.js';
import type { CookieRequest } from './cookies.js';

function req(protocol: string, host: string): CookieRequest {
  return { protocol, host } as CookieRequest;
}

describe('cookieSecure (auto)', () => {
  it.each<[string, string, string, boolean]>([
    ['https', 'https', 'anson.example.com', true],
    ['https on localhost', 'https', 'localhost:3000', true],
    ['http on localhost', 'http', 'localhost:3000', false],
    ['http on 127.0.0.1', 'http', '127.0.0.1:3000', false],
    ['http on [::1]', 'http', '[::1]:3000', false],
    ['http on localhost without port', 'http', 'localhost', false],
    ['http on a LAN name', 'http', 'anson.lan:3000', true],
    ['http on a LAN address', 'http', '192.168.1.5:3000', true],
    ['http on a public name', 'http', 'anson.example.com', true],
    ['http on a name that merely starts with localhost', 'http', 'localhost.evil.com', true],
  ])('%s', (_name, protocol, host, expected) => {
    expect(cookieSecure(req(protocol, host))).toBe(expected);
  });

  it('always and never force the answer', () => {
    expect(cookieSecure(req('http', 'localhost:3000'), 'always')).toBe(true);
    expect(cookieSecure(req('https', 'a.example'), 'never')).toBe(false);
  });
});

describe('cookieSecure behind a proxy', () => {
  async function observe(trustProxy: string[] | undefined, remoteAddress: string, host: string) {
    const app = Fastify(trustProxy ? { trustProxy } : {});
    app.get('/', (request) => ({ secure: cookieSecure(request), protocol: request.protocol }));
    const res = await app.inject({
      url: '/',
      headers: { host, 'x-forwarded-proto': 'https' },
      remoteAddress,
    });
    await app.close();
    return res.json<{ secure: boolean; protocol: string }>();
  }

  it('is Secure for proxied https from a trusted proxy, even on a loopback name', async () => {
    expect(await observe(['10.0.0.2'], '10.0.0.2', 'localhost:3000')).toEqual({
      secure: true,
      protocol: 'https',
    });
  });

  it('ignores X-Forwarded-Proto from an address that is not a trusted proxy', async () => {
    expect(await observe(['10.0.0.2'], '10.0.0.9', 'localhost:3000')).toEqual({
      secure: false,
      protocol: 'http',
    });
    expect(await observe(undefined, '10.0.0.2', 'localhost:3000')).toEqual({
      secure: false,
      protocol: 'http',
    });
  });

  it('stays Secure for a LAN name whatever the proxy claims', async () => {
    expect((await observe(undefined, '10.0.0.2', 'anson.lan:3000')).secure).toBe(true);
  });
});

describe('cookie names', () => {
  it('uses the __Host- name only when Secure', () => {
    expect(sessionCookieName(true)).toBe('__Host-anson_sid');
    expect(sessionCookieName(false)).toBe('anson_sid');
  });

  it('reads both names and prefers the __Host- one', () => {
    expect(readSessionCookie(`${SESSION_COOKIE}=plain`)).toBe('plain');
    expect(readSessionCookie(`${SECURE_SESSION_COOKIE}=host`)).toBe('host');
    expect(readSessionCookie(`${SESSION_COOKIE}=plain; ${SECURE_SESSION_COOKIE}=host`)).toBe(
      'host',
    );
    expect(readSessionCookie(`${SECURE_SESSION_COOKIE}=host; ${SESSION_COOKIE}=plain`)).toBe(
      'host',
    );
  });

  it('takes the first value of a repeated name and tolerates quotes and bad escapes', () => {
    expect(readSessionCookie(`${SESSION_COOKIE}=one; ${SESSION_COOKIE}=two`)).toBe('one');
    expect(readSessionCookie(`${SESSION_COOKIE}="quoted"`)).toBe('quoted');
    expect(readSessionCookie(`junk; ${SESSION_COOKIE}=%E0%A4%A`)).toBe('%E0%A4%A');
  });

  it('returns undefined when there is no usable cookie', () => {
    expect(readSessionCookie(undefined)).toBeUndefined();
    expect(readSessionCookie('')).toBeUndefined();
    expect(readSessionCookie('other=1')).toBeUndefined();
    expect(readSessionCookie(`${SESSION_COOKIE}=`)).toBeUndefined();
  });
});

describe('Set-Cookie values', () => {
  it('sets a Secure __Host- cookie and expires the plain one', () => {
    const [live, stale] = sessionSetCookies('tok', { secure: true, maxAgeSeconds: 100 });
    expect(live).toBe('__Host-anson_sid=tok; Max-Age=100; Path=/; HttpOnly; Secure; SameSite=Lax');
    expect(stale).toMatch(/^anson_sid=; Max-Age=0; Path=\/; Expires=.*; HttpOnly; SameSite=Lax$/);
    expect(stale).not.toContain('Secure');
  });

  it('sets a plain cookie over http loopback and expires the __Host- one', () => {
    const [live, stale] = sessionSetCookies('tok', { secure: false, maxAgeSeconds: 100 });
    expect(live).toBe('anson_sid=tok; Max-Age=100; Path=/; HttpOnly; SameSite=Lax');
    expect(stale).toMatch(/^__Host-anson_sid=; Max-Age=0; Path=\/; .*; HttpOnly; Secure;/);
  });

  it('never sets a Domain, which the __Host- prefix forbids', () => {
    for (const secure of [true, false]) {
      const values = sessionSetCookies('t', { secure, maxAgeSeconds: 1 }).join('\n');
      expect(values).not.toMatch(/Domain/i);
    }
  });

  it('refuses a token with characters that need escaping', () => {
    expect(() => sessionSetCookies('a;b', { secure: true, maxAgeSeconds: 1 })).toThrow();
    expect(() =>
      sessionSetCookies('a\r\nSet-Cookie: x=1', { secure: true, maxAgeSeconds: 1 }),
    ).toThrow();
  });

  it('clears both names', () => {
    const cleared = clearSessionCookies();
    expect(cleared).toHaveLength(2);
    expect(cleared.every((c) => c.includes('Max-Age=0'))).toBe(true);
    expect(cleared.some((c) => c.startsWith('__Host-anson_sid='))).toBe(true);
    expect(cleared.some((c) => c.startsWith('anson_sid='))).toBe(true);
  });
});
