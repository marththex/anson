import path from 'node:path';
import { ConfigError, loadConfig, parseConfig } from './config.js';

const CWD = path.resolve('work');

function parse(env: Record<string, string>) {
  return parseConfig(env, { cwd: CWD });
}

function good(env: Record<string, string> = {}) {
  const r = parse(env);
  if (!r.ok) throw r.error;
  return r.value;
}

describe('parseConfig defaults', () => {
  it('uses bare-host defaults', () => {
    const c = good();
    expect(c.port).toBe(3000);
    expect(c.host).toBe('127.0.0.1');
    expect(c.publicUrl).toBe('http://localhost:3000');
    expect(c.cookieSecure).toBe('auto');
    expect(c.worker).toBe(true);
    expect(c.logLevel).toBe('info');
    expect(c.allowedHosts).toEqual([]);
    expect(c.trustProxy).toEqual([]);
    expect(c.dataDir).toBe(path.resolve(CWD, '.anson-dev'));
  });

  it('uses container defaults when NODE_ENV is production', () => {
    const c = good({ NODE_ENV: 'production' });
    expect(c.host).toBe('0.0.0.0');
    expect(c.dataDir).toBe(path.resolve(CWD, '/data'));
  });

  it('lets explicit HOST and data dir win', () => {
    const c = good({ NODE_ENV: 'production', HOST: '10.0.0.5', ANSON_DATA_DIR: 'var/anson' });
    expect(c.host).toBe('10.0.0.5');
    expect(c.dataDir).toBe(path.resolve(CWD, 'var/anson'));
  });

  it('derives the public URL from PORT and trims trailing slashes', () => {
    expect(good({ PORT: '8080' }).publicUrl).toBe('http://localhost:8080');
    expect(good({ ANSON_PUBLIC_URL: 'https://a.example.com/' }).publicUrl).toBe(
      'https://a.example.com',
    );
  });

  it('resolves relative paths against process.cwd() by default', () => {
    const r = parseConfig({});
    expect(r.ok && r.value.dataDir).toBe(path.resolve(process.cwd(), '.anson-dev'));
  });

  it('omits unset optional values and treats empty strings as unset', () => {
    const c = good({ DATABASE_URL: '', CHROMIUM_PATH: '/usr/bin/chromium' });
    expect('databaseUrl' in c).toBe(false);
    expect(c.chromiumPath).toBe('/usr/bin/chromium');
  });

  it('treats empty-string variables (Compose ${VAR:-}) exactly like unset ones', () => {
    const empty: Record<string, string> = {};
    for (const k of [
      'PORT',
      'HOST',
      'NODE_ENV',
      'DATABASE_URL',
      'ANSON_DATABASE_URL',
      'ANSON_DATA_DIR',
      'ANSON_PUBLIC_URL',
      'ANSON_ENCRYPTION_KEY',
      'ANSON_DB_PASSWORD',
      'ANSON_COOKIE_SECURE',
      'ANSON_WORKER',
      'ANSON_CA_BUNDLE',
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'NO_PROXY',
      'CHROMIUM_PATH',
      'LOG_LEVEL',
      'ANSON_ALLOWED_HOSTS',
      'ANSON_TRUST_PROXY',
      'ANSON_DOMAIN',
      'ANSON_SETUP_CODE',
      'ANSON_SETUP_CODE_FILE',
    ]) {
      empty[k] = '';
    }
    expect(good(empty)).toEqual(good({}));
    expect(good({ ...empty, NODE_ENV: 'production' }).host).toBe('0.0.0.0');
  });

  it('passes through database and secret overrides', () => {
    const c = good({
      DATABASE_URL: 'postgres://owner@localhost/anson',
      ANSON_DB_PASSWORD: 'pw',
      ANSON_ENCRYPTION_KEY: 'key',
    });
    expect(c.databaseUrl).toBe('postgres://owner@localhost/anson');
    expect(c.dbPassword).toBe('pw');
    expect(c.encryptionKey).toBe('key');
  });
});

describe('parseConfig lists and enums', () => {
  it('parses trust proxy IPs and CIDRs', () => {
    const c = good({ ANSON_TRUST_PROXY: '172.30.77.10, 10.0.0.0/8,::1,fd00::/8' });
    expect(c.trustProxy).toEqual(['172.30.77.10', '10.0.0.0/8', '::1', 'fd00::/8']);
  });

  it.each(['example.com', '10.0.0.0/33', '1.2.3.4/x', '300.1.1.1'])(
    'rejects trust proxy entry %s',
    (v) => {
      expect(parse({ ANSON_TRUST_PROXY: v }).ok).toBe(false);
    },
  );

  it('parses allowed hosts, lowercased', () => {
    expect(good({ ANSON_ALLOWED_HOSTS: 'Anson.Lan, board.example.com' }).allowedHosts).toEqual([
      'anson.lan',
      'board.example.com',
    ]);
    expect(parse({ ANSON_ALLOWED_HOSTS: 'host:3000' }).ok).toBe(false);
  });

  it('accepts always|auto|never for cookie secure', () => {
    for (const v of ['always', 'auto', 'never'] as const) {
      expect(good({ ANSON_COOKIE_SECURE: v }).cookieSecure).toBe(v);
    }
    expect(parse({ ANSON_COOKIE_SECURE: 'sometimes' }).ok).toBe(false);
  });

  it('parses the worker flag', () => {
    expect(good({ ANSON_WORKER: '0' }).worker).toBe(false);
    expect(good({ ANSON_WORKER: '1' }).worker).toBe(true);
    expect(parse({ ANSON_WORKER: 'maybe' }).ok).toBe(false);
  });
});

describe('parseConfig failures', () => {
  it('reports every problem in one readable list', () => {
    const r = parse({ PORT: '99999', LOG_LEVEL: 'loud', ANSON_COOKIE_SECURE: 'x' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.problems.map((p) => p.path).sort()).toEqual([
      'ANSON_COOKIE_SECURE',
      'LOG_LEVEL',
      'PORT',
    ]);
    expect(r.error.message).toContain('Invalid configuration');
    expect(r.error.message).toContain('PORT:');
  });

  it('never echoes secret or credential values in errors', () => {
    const secret = 'sup3r-s3cret-pw';
    const r = parse({
      DATABASE_URL: `mysql://user:${secret}@db/anson`,
      ANSON_DATABASE_URL: `not a url ${secret}`,
      ANSON_PUBLIC_URL: `ftp://${secret}.example.com`,
      LOG_LEVEL: secret,
      PORT: secret,
      ANSON_TRUST_PROXY: secret,
      ANSON_ALLOWED_HOSTS: `${secret}!`,
      ANSON_ENCRYPTION_KEY: secret,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.problems.length).toBe(7);
    expect(JSON.stringify(r.error.problems)).not.toContain(secret);
    expect(r.error.message).not.toContain(secret);
  });

  it('loadConfig throws a ConfigError and otherwise returns the config', () => {
    expect(() => loadConfig({ PORT: '0' })).toThrow(ConfigError);
    expect(loadConfig({ PORT: '4000' }).port).toBe(4000);
  });
});
