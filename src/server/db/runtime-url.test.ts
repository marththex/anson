import { runtimeDatabaseUrl } from './runtime-url.js';

describe('runtimeDatabaseUrl', () => {
  it('keeps an explicit runtime URL that already has a password', () => {
    const url = new URL(
      runtimeDatabaseUrl('postgres://a:b@h/db', 'postgres://o:p@h/db', 'pw') ?? '',
    );
    expect(url.username).toBe('a');
    expect(url.password).toBe('b');
  });

  it('fills in the secrets-file password when the runtime URL has none', () => {
    const url = new URL(
      runtimeDatabaseUrl('postgres://anson_app@postgres:5432/anson', undefined, 'p@ss/w') ?? '',
    );
    expect(url.username).toBe('anson_app');
    expect(decodeURIComponent(url.password)).toBe('p@ss/w');
    expect(url.host).toBe('postgres:5432');
    expect(url.pathname).toBe('/anson');
  });

  it('defaults the user to anson_app when the runtime URL has neither user nor password', () => {
    const url = new URL(runtimeDatabaseUrl('postgres://h/db', undefined, 'pw') ?? '');
    expect(url.username).toBe('anson_app');
    expect(url.password).toBe('pw');
  });

  it('derives anson_app credentials from the owner URL', () => {
    const url = new URL(
      runtimeDatabaseUrl(undefined, 'postgres://owner:ownerpw@db:5432/anson', 'p@ss/w:rd') ?? '',
    );
    expect(decodeURIComponent(url.username)).toBe('anson_app');
    expect(decodeURIComponent(url.password)).toBe('p@ss/w:rd');
    expect(url.host).toBe('db:5432');
    expect(url.pathname).toBe('/anson');
  });

  it('returns undefined with no URL at all', () => {
    expect(runtimeDatabaseUrl(undefined, undefined, 'pw')).toBeUndefined();
  });
});
