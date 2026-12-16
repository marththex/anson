import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect, promisify } from 'node:util';
import { fakeClock } from '../../shared/index.js';
import { parseConfig } from '../config.js';
import { REDACTED_HEADERS } from '../logging.js';
import { KEY_BYTES, decodeEncryptionKey, decrypt, encrypt } from './crypto.js';
import {
  MASKED_HEADER_NAMES,
  MAX_REDACT_LENGTH,
  REDACTED,
  clearRegisteredSecrets,
  redact,
  redactDeep,
  redactError,
  redactHeaders,
  registerSecret,
} from './redact.js';
import { SECRETS_FILE, Secrets, ensureSecrets } from './secrets.js';

const execFileAsync = promisify(execFile);
const IS_POSIX = process.platform !== 'win32';

const tempDirs: string[] = [];

async function tempDataDir(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anson-secrets-'));
  tempDirs.push(root);
  // A directory that does not exist yet, as on a first start.
  return path.join(root, 'data');
}

function must<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`expected ok result: ${JSON.stringify(result.error)}`);
  return result.value;
}

afterEach(() => {
  clearRegisteredSecrets();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('ensureSecrets', () => {
  it('creates secrets.json on first start with a valid key and password', async () => {
    const dir = await tempDataDir();
    const secrets = must(await ensureSecrets(dir, {}, fakeClock('2026-12-16T10:00:00Z')));
    expect(secrets.created).toBe(true);
    expect(secrets.encryptionKey).toHaveLength(KEY_BYTES);
    expect(secrets.appDbPassword).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const file = JSON.parse(await fs.readFile(path.join(dir, SECRETS_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(file['version']).toBe(1);
    expect(file['createdAt']).toBe('2026-12-16T10:00:00.000Z');
    expect(must(decodeEncryptionKey(String(file['encryptionKey'])))).toEqual(secrets.encryptionKey);
    expect(file['appDbPassword']).toBe(secrets.appDbPassword);
  });

  it('leaves no temp file behind', async () => {
    const dir = await tempDataDir();
    must(await ensureSecrets(dir, {}));
    expect(await fs.readdir(dir)).toEqual([SECRETS_FILE]);
  });

  (IS_POSIX ? it : it.skip)('creates the file with mode 0600 on POSIX', async () => {
    const dir = await tempDataDir();
    must(await ensureSecrets(dir, {}));
    const mode = (await fs.stat(path.join(dir, SECRETS_FILE))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  (IS_POSIX ? it : it.skip)('tightens an existing file that is too open', async () => {
    const dir = await tempDataDir();
    must(await ensureSecrets(dir, {}));
    const file = path.join(dir, SECRETS_FILE);
    await fs.chmod(file, 0o644);
    must(await ensureSecrets(dir, {}));
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  (IS_POSIX ? it.skip : it)(
    'on Windows only checks that the file exists and is readable (POSIX modes do not apply)',
    async () => {
      const dir = await tempDataDir();
      must(await ensureSecrets(dir, {}));
      await expect(fs.access(path.join(dir, SECRETS_FILE))).resolves.toBeUndefined();
    },
  );

  it('never overwrites an existing file: a second start returns the same secrets', async () => {
    const dir = await tempDataDir();
    const first = must(await ensureSecrets(dir, {}));
    const before = await fs.readFile(path.join(dir, SECRETS_FILE), 'utf8');
    const second = must(await ensureSecrets(dir, {}));
    expect(second.created).toBe(false);
    expect(second.encryptionKey).toEqual(first.encryptionKey);
    expect(second.appDbPassword).toBe(first.appDbPassword);
    expect(await fs.readFile(path.join(dir, SECRETS_FILE), 'utf8')).toBe(before);
  });

  it('with several simultaneous first starts, one creates the file and all read the same secrets', async () => {
    const dir = await tempDataDir();
    const results = await Promise.all(Array.from({ length: 12 }, () => ensureSecrets(dir, {})));
    const all = results.map(must);
    expect(all.filter((s) => s.created)).toHaveLength(1);
    const keys = new Set(all.map((s) => s.encryptionKey.toString('base64')));
    const passwords = new Set(all.map((s) => s.appDbPassword));
    expect(keys.size).toBe(1);
    expect(passwords.size).toBe(1);
    expect(await fs.readdir(dir)).toEqual([SECRETS_FILE]);
  });

  it('with simultaneous first starts in separate processes, one creates and all agree', async () => {
    const dir = await tempDataDir();
    const moduleUrl = new URL(
      `file:///${path
        .resolve(process.cwd(), 'src/server/security/secrets.ts')
        .replace(/\\/g, '/')}`,
    ).href;
    const script =
      `import { ensureSecrets } from ${JSON.stringify(moduleUrl)};` +
      `const r = await ensureSecrets(${JSON.stringify(dir)}, {});` +
      'if (!r.ok) { process.stdout.write(JSON.stringify({ ok: false })); process.exit(1); }' +
      'process.stdout.write(JSON.stringify({ ok: true, created: r.value.created,' +
      " key: r.value.encryptionKey.toString('base64'), pw: r.value.appDbPassword }));";
    const run = async (): Promise<{ ok: boolean; created: boolean; key: string; pw: string }> => {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: process.cwd(),
          env: { ...process.env, ANSON_ENCRYPTION_KEY: '', ANSON_DB_PASSWORD: '' },
        },
      );
      return JSON.parse(stdout) as { ok: boolean; created: boolean; key: string; pw: string };
    };
    const outputs = await Promise.all([run(), run(), run(), run()]);
    expect(outputs.every((o) => o.ok)).toBe(true);
    expect(outputs.filter((o) => o.created)).toHaveLength(1);
    expect(new Set(outputs.map((o) => o.key)).size).toBe(1);
    expect(new Set(outputs.map((o) => o.pw)).size).toBe(1);
    expect(await fs.readdir(dir)).toEqual([SECRETS_FILE]);
  }, 60_000);

  it('lets env vars override the file values', async () => {
    const dir = await tempDataDir();
    const fromFile = must(await ensureSecrets(dir, {}));
    const envKey = randomBytes(KEY_BYTES).toString('base64');
    const secrets = must(
      await ensureSecrets(dir, {
        ANSON_ENCRYPTION_KEY: envKey,
        ANSON_DB_PASSWORD: 'env-password-1',
      }),
    );
    expect(secrets.encryptionKey.toString('base64')).toBe(envKey);
    expect(secrets.appDbPassword).toBe('env-password-1');

    const keyOnly = must(await ensureSecrets(dir, { ANSON_ENCRYPTION_KEY: envKey }));
    expect(keyOnly.encryptionKey.toString('base64')).toBe(envKey);
    expect(keyOnly.appDbPassword).toBe(fromFile.appDbPassword);

    const passwordOnly = must(await ensureSecrets(dir, { ANSON_DB_PASSWORD: 'env-password-2' }));
    expect(passwordOnly.encryptionKey).toEqual(fromFile.encryptionKey);
    expect(passwordOnly.appDbPassword).toBe('env-password-2');
  });

  it('does not touch the data directory when both env vars are set', async () => {
    const dir = await tempDataDir();
    const secrets = must(
      await ensureSecrets(dir, {
        ANSON_ENCRYPTION_KEY: randomBytes(KEY_BYTES).toString('base64'),
        ANSON_DB_PASSWORD: 'env-password-3',
      }),
    );
    expect(secrets.created).toBe(false);
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats empty env values as unset', async () => {
    const dir = await tempDataDir();
    const secrets = must(
      await ensureSecrets(dir, { ANSON_ENCRYPTION_KEY: '', ANSON_DB_PASSWORD: '' }),
    );
    expect(secrets.created).toBe(true);
  });

  it('rejects an invalid ANSON_ENCRYPTION_KEY without echoing it', async () => {
    const dir = await tempDataDir();
    const bad = 'not-a-valid-key-SENTINEL';
    const result = await ensureSecrets(dir, {
      ANSON_ENCRYPTION_KEY: bad,
      ANSON_DB_PASSWORD: 'pw-12345',
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
    expect(JSON.stringify(result)).not.toContain('pw-12345');
  });

  describe('corrupt or partial files', () => {
    const cases: [string, string][] = [
      ['empty', ''],
      ['truncated JSON', '{ "version": 1, "encryptionKey": "AAAA'],
      ['not an object', '[]'],
      ['null', 'null'],
      [
        'wrong version',
        JSON.stringify({ version: 2, encryptionKey: 'x', appDbPassword: 'y', createdAt: 'z' }),
      ],
      [
        'missing password',
        JSON.stringify({
          version: 1,
          encryptionKey: randomBytes(KEY_BYTES).toString('base64'),
          createdAt: 'z',
        }),
      ],
      [
        'short key',
        JSON.stringify({
          version: 1,
          encryptionKey: randomBytes(8).toString('base64'),
          appDbPassword: 'pw-123456',
          createdAt: 'z',
        }),
      ],
    ];

    it.each(cases)('returns an error and leaves the file untouched: %s', async (_name, content) => {
      const dir = await tempDataDir();
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, SECRETS_FILE);
      await fs.writeFile(file, content, { mode: 0o600 });

      const result = await ensureSecrets(dir, {});
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.error.message).toContain('corrupt');
      expect(await fs.readFile(file, 'utf8')).toBe(content);
      expect(await fs.readdir(dir)).toEqual([SECRETS_FILE]);
    });

    it('reports an unreadable path (a directory named secrets.json) as an error', async () => {
      const dir = await tempDataDir();
      await fs.mkdir(path.join(dir, SECRETS_FILE), { recursive: true });
      const result = await ensureSecrets(dir, {});
      expect(result.ok).toBe(false);
    });

    it('reports a data dir that is a file as an error', async () => {
      const dir = await tempDataDir();
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await fs.writeFile(dir, 'x');
      const result = await ensureSecrets(dir, {});
      expect(result.ok).toBe(false);
    });

    it('does not put the corrupt file content into the error', async () => {
      const dir = await tempDataDir();
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, SECRETS_FILE), '{"encryptionKey":"LEAKME-1234');
      const result = await ensureSecrets(dir, {});
      expect(JSON.stringify(result)).not.toContain('LEAKME');
    });
  });

  it('uses the stored key for encrypt and decrypt across restarts', async () => {
    const dir = await tempDataDir();
    const first = must(await ensureSecrets(dir, {}));
    const sealed = must(encrypt('provider-secret', first.encryptionKey));
    const second = must(await ensureSecrets(dir, {}));
    expect(must(decrypt(sealed, second.encryptionKey))).toBe('provider-secret');
  });
});

describe('secret exposure', () => {
  it('shows no secret in JSON, inspect or string forms of Secrets', async () => {
    const dir = await tempDataDir();
    const secrets = must(await ensureSecrets(dir, {}));
    const keyText = secrets.encryptionKey.toString('base64');
    const forms = [
      JSON.stringify(secrets),
      inspect(secrets, { depth: 5 }),
      JSON.stringify({ wrapped: secrets }),
      JSON.stringify(Object.entries(secrets)),
    ];
    for (const form of forms) {
      expect(form).not.toContain(keyText);
      expect(form).not.toContain(secrets.appDbPassword);
    }
    expect(secrets).toBeInstanceOf(Secrets);
  });

  it('shows no secret in error objects or config errors', async () => {
    const dir = await tempDataDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, SECRETS_FILE), '{"appDbPassword":"hunter2-SECRET"');
    const failed = await ensureSecrets(dir, {});
    expect(JSON.stringify(failed)).not.toContain('hunter2');

    const config = parseConfig(
      {
        ANSON_ENCRYPTION_KEY: 'enc-key-SECRET-value',
        ANSON_DB_PASSWORD: 'db-pass-SECRET-value',
        PORT: 'not-a-port',
      },
      { cwd: dir },
    );
    expect(config.ok).toBe(false);
    expect(JSON.stringify(config)).not.toContain('SECRET');
  });

  it('registers the key and password so redact removes them from text', async () => {
    const dir = await tempDataDir();
    const secrets = must(await ensureSecrets(dir, {}));
    const keyText = secrets.encryptionKey.toString('base64');
    const text = `failed with key ${keyText} and password ${secrets.appDbPassword}`;
    expect(redact(text)).toBe(`failed with key ${REDACTED} and password ${REDACTED}`);
  });
});

describe('secrets file hygiene', () => {
  it('removes stale temp files left by a crash and keeps fresh ones', async () => {
    const dir = await tempDataDir();
    await fs.mkdir(dir, { recursive: true });
    const stale = path.join(dir, `.${SECRETS_FILE}.99999.deadbeef.tmp`);
    const fresh = path.join(dir, `.${SECRETS_FILE}.99998.cafebabe.tmp`);
    const other = path.join(dir, 'keep.tmp');
    for (const f of [stale, fresh, other]) await fs.writeFile(f, 'x');
    const old = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(stale, old, old);
    await fs.utimes(other, old, old);

    must(await ensureSecrets(dir, {}));
    expect((await fs.readdir(dir)).sort()).toEqual(
      [`.${SECRETS_FILE}.99998.cafebabe.tmp`, 'keep.tmp', SECRETS_FILE].sort(),
    );

    // Also swept on a later start, when the file already exists.
    await fs.writeFile(stale, 'x');
    await fs.utimes(stale, old, old);
    must(await ensureSecrets(dir, {}));
    await expect(fs.stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports hard-link failure with the errno and mentions the env alternative', async () => {
    const dir = await tempDataDir();
    const spy = jest
      .spyOn(fs, 'link')
      .mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'EPERM' }));
    try {
      const result = await ensureSecrets(dir, {});
      expect(result.ok).toBe(false);
      const message = result.ok ? '' : result.error.message;
      expect(message).toContain('EPERM');
      expect(message).toContain('ANSON_ENCRYPTION_KEY');
    } finally {
      spy.mockRestore();
    }
    await expect(fs.stat(path.join(dir, SECRETS_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('registers the base64url form of the key for redaction too', async () => {
    const dir = await tempDataDir();
    const secrets = must(await ensureSecrets(dir, {}));
    expect(redact(secrets.encryptionKey.toString('base64url'))).toBe(REDACTED);
  });
});

describe('redact', () => {
  it('replaces registered secret values everywhere they appear', () => {
    registerSecret('sk-live-ABCDEF');
    expect(redact('a sk-live-ABCDEF b sk-live-ABCDEF')).toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it('removes the longer secret first when one contains another', () => {
    registerSecret('abcd');
    registerSecret('abcd-efgh');
    expect(redact('x abcd-efgh y')).toBe(`x ${REDACTED} y`);
  });

  it('treats secret text literally, not as a pattern', () => {
    registerSecret('a.b*c(d');
    expect(redact('a.b*c(d and axbbc(d')).toBe(`${REDACTED} and axbbc(d`);
  });

  it('stops redacting after unregister, and counts duplicate registrations', () => {
    const first = registerSecret('token-value-1');
    const second = registerSecret('token-value-1');
    first();
    first();
    expect(redact('token-value-1')).toBe(REDACTED);
    second();
    expect(redact('token-value-1')).toBe('token-value-1');
  });

  it('ignores empty and very short values so ordinary text is not mangled', () => {
    registerSecret('');
    registerSecret('ab');
    registerSecret(undefined);
    expect(redact('abab and more')).toBe('abab and more');
  });

  it('masks every listed header value, in any case', () => {
    const text = [
      'Authorization: Bearer sk-abc.def',
      'proxy-authorization: Basic dXNlcjpwYXNz',
      'X-Api-Key: key-12345',
      'API-KEY: key-67890',
      'Cookie: sid=abc; theme=dark',
      'Set-Cookie: sid=abc; HttpOnly; Secure',
      'Accept: application/json',
    ].join('\n');
    const out = redact(text);
    expect(out.split('\n')).toEqual([
      `Authorization: ${REDACTED}`,
      `proxy-authorization: ${REDACTED}`,
      `X-Api-Key: ${REDACTED}`,
      `API-KEY: ${REDACTED}`,
      `Cookie: ${REDACTED}`,
      `Set-Cookie: ${REDACTED}`,
      'Accept: application/json',
    ]);
  });

  it('masks quoted JSON header values and keeps the rest of the document', () => {
    const out = redact('{"headers":{"authorization":"Bearer sk-1","x-api-key":"k2"},"status":401}');
    expect(out).toBe(
      `{"headers":{"authorization":"${REDACTED}","x-api-key":"${REDACTED}"},"status":401}`,
    );
    expect(JSON.parse(out) as unknown).toMatchObject({ status: 401 });
  });

  it('covers every header pino redacts (consistent with REDACT_PATHS)', () => {
    for (const header of REDACTED_HEADERS) {
      expect(MASKED_HEADER_NAMES).toContain(header);
      expect(redact(`${header}: value-123`)).toBe(`${header}: ${REDACTED}`);
    }
    expect(MASKED_HEADER_NAMES).toContain('api-key');
  });

  it('leaves text without secrets unchanged', () => {
    const text = 'Sprint 12 planning: 5 stories, 21 points.';
    expect(redact(text)).toBe(text);
  });

  it('redactHeaders masks listed headers and keeps others', () => {
    expect(
      redactHeaders({ Authorization: 'Bearer x', 'X-Request-Id': 'r1', 'set-cookie': ['a=1'] }),
    ).toEqual({ Authorization: REDACTED, 'X-Request-Id': 'r1', 'set-cookie': REDACTED });
  });

  it('redactError redacts the message and handles non-errors', () => {
    registerSecret('hunter2-secret');
    expect(redactError(new TypeError('bad value hunter2-secret'))).toBe(
      `TypeError: bad value ${REDACTED}`,
    );
    expect(redactError('plain hunter2-secret')).toBe(`plain ${REDACTED}`);
    expect(redactError({ secret: 'hunter2-secret' })).toBe('Unknown error');
  });

  describe('adversarial input runs in linear time', () => {
    const SIZE = 200_000;
    const slash = '\\';
    const cases: [string, string][] = [
      ['escaped quote then backslashes', `authorization:${slash}"${slash.repeat(SIZE)}`],
      ['quote then backslashes', `authorization:"${slash.repeat(SIZE)}`],
      ['only backslashes', slash.repeat(SIZE)],
      ['repeated escaped openers', `cookie: ${slash}"`.repeat(SIZE / 10)],
      ['repeated unterminated arrays', 'cookie:['.repeat(SIZE / 8)],
      ['repeated unterminated quotes', 'x-api-key:"'.repeat(SIZE / 11)],
      ['repeated unterminated single quotes', "api-key:'".repeat(SIZE / 9)],
      ['repeated pairs', '"cookie","'.repeat(SIZE / 10)],
      ['names with long whitespace', `set-cookie${' '.repeat(SIZE)}`],
      ['array of quotes', `cookie:[${'"'.repeat(SIZE)}`],
      ['array with escapes', `set-cookie: [${slash}${'"a'.repeat(SIZE / 2)}`],
      ['one very long line of names', 'authorization='.repeat(SIZE / 14)],
    ];

    it.each(cases)('%s', (_name, input) => {
      expect(input.length).toBeGreaterThanOrEqual(SIZE - 100);
      const started = performance.now();
      const out = redact(input);
      const elapsed = performance.now() - started;
      expect(out.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(100);
    });
  });

  it('drops everything beyond the length cap and marks the cut', () => {
    const secret = 'sk-cap-secret-1';
    const registered = registerSecret(secret);
    const out = redact(`${'a'.repeat(MAX_REDACT_LENGTH)}${secret}`);
    registered();
    expect(out.endsWith('[truncated]')).toBe(true);
    expect(out).not.toContain(secret);
    expect(out.length).toBe(MAX_REDACT_LENGTH + '[truncated]'.length);
  });

  it('still masks the value after a long escape run that is properly closed', () => {
    const out = redact(`{"authorization":"Bearer ${'a'.repeat(5000)}","z":1}`);
    expect(out).toBe(`{"authorization":"${REDACTED}","z":1}`);
  });

  it('masks every cookie in a multi-line pretty-printed set-cookie array', () => {
    const text = JSON.stringify(
      { headers: { 'set-cookie': ['sid=abc123', 'x=zzz; Path=/'] } },
      null,
      2,
    );
    const out = redact(text);
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('zzz');
    expect(out).toContain(REDACTED);
  });

  it('masks header values in JSON that is escaped inside a JSON string', () => {
    const inner = JSON.stringify({ headers: { authorization: 'Bearer abc123', accept: 'json' } });
    const out = redact(JSON.stringify({ body: inner }));
    expect(out).not.toContain('abc123');
    expect(out).toContain('accept');
    expect((JSON.parse(out) as { body: string }).body).toContain(REDACTED);
  });

  it('masks a quoted value that contains an escaped quote', () => {
    const out = redact('{"Authorization":"Bearer a\\"b-rest","z":1}');
    expect(out).toBe(`{"Authorization":"${REDACTED}","z":1}`);
  });

  it('masks rawHeaders name/value pairs in text and in objects', () => {
    const raw = ['Host', 'example.com', 'Authorization', 'Bearer abc123', 'Cookie', 'sid=zzz'];
    const text = redact(JSON.stringify(raw));
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('zzz');
    expect(text).toContain('example.com');
    const deep = JSON.stringify(redactDeep({ rawHeaders: raw }));
    expect(deep).not.toContain('abc123');
    expect(deep).not.toContain('zzz');
    expect(deep).toContain('example.com');
  });

  it('redactDeep masks apiKey and api_key keys, drops Buffers and keeps shared references', () => {
    const shared = { n: 1 };
    const out = redactDeep({
      apiKey: 'k1',
      nested: { api_key: 'k2', 'Api-Key': 'k3', encryptionKey: 'k4' },
      raw: randomBytes(32),
      bytes: new Uint8Array([7, 7, 7]),
      a: shared,
      b: shared,
    });
    const text = JSON.stringify(out);
    for (const leaked of ['k1', 'k2', 'k3', 'k4']) expect(text).not.toContain(`"${leaked}"`);
    expect(out).toMatchObject({ raw: '[binary]', bytes: '[binary]', a: { n: 1 }, b: { n: 1 } });
  });

  it('redactDeep masks secret keys and strings at depth, and survives cycles', () => {
    registerSecret('sk-registered-1');
    const cyclic: Record<string, unknown> = { note: 'uses sk-registered-1' };
    cyclic['self'] = cyclic;
    const out = redactDeep({
      provider: { secret: 'abc', password: 'p', token: 't', name: 'openai' },
      headers: { Authorization: 'Bearer z', accept: 'json' },
      list: ['sk-registered-1', 3, null],
      error: new Error('failed: sk-registered-1'),
      cyclic,
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('sk-registered-1');
    expect(text).not.toContain('Bearer z');
    expect(out).toMatchObject({
      provider: { secret: REDACTED, password: REDACTED, token: REDACTED, name: 'openai' },
      headers: { Authorization: REDACTED, accept: 'json' },
      cyclic: { self: '[circular]' },
    });
  });
});
