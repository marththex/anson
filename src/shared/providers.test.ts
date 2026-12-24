import {
  OLLAMA_PRESET,
  PROVIDER_DEFAULTS,
  checkExtraHeaders,
  checkProviderPath,
  findCredentialKey,
  looksLikeCredentialKey,
  scanExtraBody,
  EXTRA_BODY_MAX_DEPTH,
  mapAllTiersToModel,
  normalizeBaseUrl,
  providerCreateSchema,
  providerPatchSchema,
  tiersPutSchema,
} from './providers.js';

const ID = '3c1b9d1e-7a0e-4a52-9d8f-111111111111';

describe('normalizeBaseUrl', () => {
  it.each([
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['HTTPS://API.Example.COM/V1/', 'https://api.example.com/V1'],
    ['  http://Host.Example/v1///  ', 'http://host.example/v1'],
    ['https://example.com', 'https://example.com'],
    ['https://example.com/', 'https://example.com'],
    ['http://[::1]:8080/v1', 'http://[::1]:8080/v1'],
    ['https://example.com:443/v1', 'https://example.com/v1'],
    ['https://example.com/@scope/v1', 'https://example.com/@scope/v1'],
  ])('stores %s as %s', (input, expected) => {
    expect(normalizeBaseUrl(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ['', 'empty'],
    ['not a url', 'no scheme'],
    ['localhost:11434/v1', 'no scheme'],
    ['ftp://example.com/v1', 'scheme'],
    ['file:///etc/passwd', 'scheme'],
    ['javascript:alert(1)', 'scheme'],
    ['http://', 'no host'],
    ['http:///v1', 'empty host (the path would become the host)'],
    ['http:\\\\h/v1', 'backslashes instead of slashes'],
    ['https://example.com/v1/..;key=1', 'matrix credential parameter'],
    ['https://example.com/v1;token=1', 'matrix credential parameter in the middle'],
    ['https://example.com/v1/../v2', 'dot segment'],
    ['https://example.com/v1/%2e%2e/v2', 'encoded dot segment'],
    ['https://example.com/./v1', 'single dot segment'],
    ['https://user@example.com/v1', 'user name'],
    ['https://user:pass@example.com/v1', 'user and password'],
    ['https://:pass@example.com/v1', 'password only'],
    ['https://example.com@evil.example/v1', 'userinfo that looks like a host'],
    ['https://example.com/v1?key=abc', 'query'],
    ['https://example.com/v1?', 'empty query'],
    ['https://example.com/v1#frag', 'fragment'],
    ['https://example.com/v 1', 'space'],
    [`https://example.com/${'a'.repeat(2100)}`, 'too long'],
  ])('rejects %s (%s)', (input) => {
    expect(normalizeBaseUrl(input).ok).toBe(false);
  });

  it('does not quote the rejected URL', () => {
    const result = normalizeBaseUrl('https://user:topsecret@example.com/v1');
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('topsecret');
  });
});

describe('checkProviderPath', () => {
  it.each([
    '',
    '/chat/completions',
    '/responses',
    '/openai/deployments/d/chat/completions?api-version=2024-10-21',
    '/v1/chat?api-version=2024-10-21&flavor=x',
  ])('accepts %j', (path) => {
    expect(checkProviderPath(path).ok).toBe(true);
  });

  it.each([
    ['no leading slash', 'chat/completions'],
    ['api key', '/chat?api_key=abc'],
    ['key', '/chat?key=abc'],
    ['token', '/chat?access_token=abc'],
    ['upper case', '/chat?KEY=abc'],
    ['percent-encoded name', '/chat?%6Bey=abc'],
    ['double-encoded name', '/chat?%256Bey=abc'],
    ['encoded dash', '/chat?api%2Dkey=abc'],
    ['plus-separated', '/chat?a=1&+key=abc'],
    ['semicolon separator', '/chat?api-version=1;key=abc'],
    ['matrix parameter', '/chat;key=abc/x'],
    ['signature', '/chat?signature=abc'],
    ['sig', '/chat?sig=abc'],
    ['code', '/chat?code=abc'],
    ['password', '/chat?pwd=abc'],
    ['auth', '/chat?authorization=abc'],
    ['name without a value', '/chat?apikey'],
    ['fragment', '/chat#x'],
    ['space', '/chat x'],
    ['too long', `/${'a'.repeat(501)}`],
  ])('rejects %s', (_name, path) => {
    expect(checkProviderPath(path).ok).toBe(false);
  });
});

describe('extra_body credential keys', () => {
  it.each([
    'api_key',
    'apiKey',
    'API-KEY',
    'key',
    'Key',
    'token',
    'accessToken',
    'access_token',
    'secret',
    'client_secret',
    'password',
    'Authorization',
    'bearer',
    'x-api-key',
    'auth',
    'accesstoken',
    'ACCESSTOKEN',
    'secretkey',
    'bearertoken',
    'clientsecret',
    'passwordhash',
    'password_hash',
    'privatekey',
    'apikey',
    'authtoken',
    'auth_token',
    'sessionToken',
    'refresh.token',
    'X_APIKEY',
    'refreshtoken',
    'idtoken',
    'id_token',
    'passwordHash',
    'password2',
    'prompt_cache_secret',
    'cache_key_secret',
    'stop_token_secret',
    'my_cache_key',
    'stop_token_value_key',
  ])('flags %s', (name) => {
    expect(looksLikeCredentialKey(name)).toBe(true);
  });

  it.each([
    'max_tokens',
    'budget_tokens',
    'top_k',
    'keep_alive',
    'temperature',
    'chat_template_kwargs',
    'enable_thinking',
    'monkey',
    'turkey',
    'options',
    'tokens',
    'token_limit',
    'num_predict',
    'max_completion_tokens',
    'stop',
    'tokenizer',
    'prompt_cache_key',
    'promptCacheKey',
    'cache_key',
    'partition_key',
    'routing_key',
    'idempotency_key',
    'stop_token',
    'stop_tokens',
    'eos_token',
    'bos_token',
    'pad_token',
    'max_new_tokens',
    'logit_bias',
    'top_p',
  ])('allows %s', (name) => {
    expect(looksLikeCredentialKey(name)).toBe(false);
  });

  it('finds a key at any depth, in arrays too, and names its path', () => {
    expect(findCredentialKey({ a: { b: { Token: 'x' } } })).toBe('a.b.Token');
    expect(findCredentialKey({ list: [{ ok: 1 }, { password: 'x' }] })).toBe('list[1].password');
    expect(findCredentialKey({ options: { top_k: 40 }, max_tokens: 5 })).toBeUndefined();
    expect(findCredentialKey('api_key')).toBeUndefined();
  });

  it('walks deep and wide values without recursion and stops at 16 levels', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(scanExtraBody({ a: deep })).toEqual({
      problem: 'depth',
      path: expect.stringMatching(/^/u) as string,
    });
    let ok: unknown = 'leaf';
    for (let i = 0; i < EXTRA_BODY_MAX_DEPTH; i++) ok = { a: ok };
    expect(scanExtraBody(ok)).toBeUndefined();
    expect(scanExtraBody({ x: ok })).toEqual({
      problem: 'depth',
      path: expect.stringMatching(/^/u) as string,
    });
  });

  it.each([
    ['NUL in a string', { a: 'x\u0000y' }],
    ['NUL in a key', { 'a\u0000': 1 }],
    ['lone high surrogate', { a: ['\ud800'] }],
    ['lone low surrogate', { a: { b: 'x\udc00' } }],
  ])('flags %s', (_name, value) => {
    expect(scanExtraBody(value)?.problem).toBe('chars');
  });

  it('accepts a valid surrogate pair', () => {
    expect(scanExtraBody({ a: 'ok \u{1F600}' })).toBeUndefined();
  });
});

describe('checkExtraHeaders', () => {
  it('accepts ordinary headers', () => {
    expect(checkExtraHeaders({ 'X-Org': 'org-1', 'api-key': 'abc' })).toEqual({
      ok: true,
      value: { 'X-Org': 'org-1', 'api-key': 'abc' },
    });
  });

  it.each([
    ['bad name', { 'bad name': 'v' }],
    ['line break', { 'X-A': 'a\r\nX-B: b' }],
    ['empty value', { 'X-A': '' }],
    ['padded value', { 'X-A': ' a' }],
    ['host', { Host: 'evil.example' }],
    ['content-length', { 'Content-Length': '1' }],
    ['content-type', { 'content-type': 'text/plain' }],
    ['transfer-encoding', { 'Transfer-Encoding': 'chunked' }],
    ['connection', { Connection: 'close' }],
    ['accept-encoding', { 'Accept-Encoding': 'br' }],
    ['value above Latin-1', { 'X-A': 'caf\u20ac' }],
    ['astral character', { 'X-A': 'a\u{1F600}' }],
    ['lone surrogate', { 'X-A': 'a\ud800' }],
    ['duplicate in another case', { 'X-A': 'a', 'x-a': 'b' }],
    ['too long', { 'X-A': 'a'.repeat(4097) }],
  ])('rejects %s', (_name, headers) => {
    expect(checkExtraHeaders(headers).ok).toBe(false);
  });

  it('rejects more than 20 headers', () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, 'v']));
    expect(checkExtraHeaders(many).ok).toBe(false);
  });
});

describe('providerCreateSchema', () => {
  const base = {
    name: 'Local',
    apiFormat: 'chat_completions',
    baseUrl: 'HTTP://Localhost:11434/v1/',
  };

  it('normalises the URL and leaves the defaults to the service', () => {
    const parsed = providerCreateSchema.parse(base);
    expect(parsed.baseUrl).toBe('http://localhost:11434/v1');
    expect(parsed.kind).toBe('llm');
    expect(parsed.path).toBeUndefined();
    expect(parsed.timeoutMs).toBeUndefined();
  });

  it('documents the defaults', () => {
    expect(PROVIDER_DEFAULTS).toEqual({
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      timeoutMs: 120000,
      maxRetries: 2,
      streamFormat: 'auto',
    });
  });

  it('refuses unknown keys, a bad format and a bad bound', () => {
    expect(providerCreateSchema.safeParse({ ...base, plaintextKey: 'x' }).success).toBe(false);
    expect(providerCreateSchema.safeParse({ ...base, apiFormat: 'other' }).success).toBe(false);
    expect(providerCreateSchema.safeParse({ ...base, timeoutMs: 10 }).success).toBe(false);
    expect(providerCreateSchema.safeParse({ ...base, maxRetries: 11 }).success).toBe(false);
    expect(providerCreateSchema.safeParse({ ...base, name: '  ' }).success).toBe(false);
  });

  it('points a credential in extra_body at the field and at the encrypted fields', () => {
    const result = providerCreateSchema.safeParse({
      ...base,
      extraBody: { options: { api_key: 'sk-1' } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues[0];
      // Only the field: a pasted secret can sit in a key, so the path names no key.
      expect(issue?.path).toEqual(['extraBody']);
      expect(issue?.message).toContain('Extra headers');
      expect(issue?.message).toContain('API key');
      expect(issue?.message).toContain('not secret');
    }
  });

  it('turns a URL, path or header problem into a field issue without the value', () => {
    const result = providerCreateSchema.safeParse({
      ...base,
      baseUrl: 'https://u:topsecret@example.com/v1',
      path: '/x?api_key=topsecret',
      extraHeaders: { 'bad name': 'topsecret' },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.path[0]).sort()).toEqual([
        'baseUrl',
        'extraHeaders',
        'path',
      ]);
      expect(JSON.stringify(result.error.issues.map((i) => i.message))).not.toContain('topsecret');
    }
  });

  it.each([
    ['NUL in extraBody', { extraBody: { a: '\u0000' } }],
    ['lone surrogate in extraBody', { extraBody: { a: '\ud800' } }],
    ['NUL in omitFields', { omitFields: ['a\u0000b'] }],
    ['lone surrogate in omitFields', { omitFields: ['a\ud800'] }],
    ['NUL in the passback field', { reasoningPassbackField: 'a\u0000' }],
    ['lone surrogate in the name', { name: 'a\ud800' }],
    ['reserved authHeader Content-Length', { authHeader: 'Content-Length' }],
    ['reserved authHeader Host', { authHeader: 'host' }],
    ['reserved authHeader Content-Type', { authHeader: 'Content-Type' }],
    ['concatenated credential key', { extraBody: { options: { ACCESSTOKEN: 'x' } } }],
  ])('refuses %s', (_name, extra) => {
    expect(providerCreateSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });

  it('refuses a very deep extraBody without overflowing the stack', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 50_000; i++) deep = [deep];
    const result = providerCreateSchema.safeParse({ ...base, extraBody: { a: deep } });
    expect(result.success).toBe(false);
  });

  it('accepts a regular authHeader such as X-Api-Key', () => {
    expect(providerCreateSchema.safeParse({ ...base, authHeader: 'X-Api-Key' }).success).toBe(true);
  });

  it('trims a pasted key and refuses an empty or multi-line one', () => {
    expect(providerCreateSchema.parse({ ...base, secret: '  sk-abc\n' }).secret).toBe('sk-abc');
    expect(providerCreateSchema.safeParse({ ...base, secret: '   ' }).success).toBe(false);
    expect(providerCreateSchema.safeParse({ ...base, secret: 'a\nb' }).success).toBe(false);
  });
});

describe('providerPatchSchema', () => {
  it('needs at least one change', () => {
    expect(providerPatchSchema.safeParse({}).success).toBe(false);
    expect(providerPatchSchema.safeParse({ name: 'New' }).success).toBe(true);
  });

  it('takes null to clear a secret or the headers, and a bool to archive', () => {
    expect(providerPatchSchema.parse({ secret: null }).secret).toBeNull();
    expect(providerPatchSchema.parse({ extraHeaders: null }).extraHeaders).toBeNull();
    expect(providerPatchSchema.parse({ archived: true }).archived).toBe(true);
  });

  it('normalises and checks like create', () => {
    expect(providerPatchSchema.parse({ baseUrl: 'HTTPS://X.example/v1/' }).baseUrl).toBe(
      'https://x.example/v1',
    );
    expect(providerPatchSchema.safeParse({ baseUrl: 'https://u:p@x.example' }).success).toBe(false);
    expect(providerPatchSchema.safeParse({ path: '/x?%6Bey=1' }).success).toBe(false);
    expect(providerPatchSchema.safeParse({ extraBody: { token: 1 } }).success).toBe(false);
  });
});

describe('tiersPutSchema and the Ollama preset', () => {
  it('the preset is data: URL, format, effort none and window 32768', () => {
    expect(OLLAMA_PRESET.provider).toMatchObject({
      baseUrl: 'http://localhost:11434/v1',
      apiFormat: 'chat_completions',
    });
    expect(OLLAMA_PRESET.tiers.reasoningEffort).toBe('none');
    expect(OLLAMA_PRESET.tiers.contextWindow).toBe(32768);
    // The preset passes the same checks as a form.
    expect(
      providerCreateSchema.safeParse({
        name: OLLAMA_PRESET.provider.name,
        apiFormat: OLLAMA_PRESET.provider.apiFormat,
        baseUrl: OLLAMA_PRESET.provider.baseUrl,
        path: OLLAMA_PRESET.provider.path,
      }).success,
    ).toBe(true);
  });

  it('maps all three tiers to one model in one call, with a body the PUT accepts', () => {
    const mapping = mapAllTiersToModel(ID, 'qwen3:14b');
    expect(mapping.map((m) => m.tier)).toEqual(['triage', 'writer', 'planner']);
    for (const entry of mapping) {
      expect(entry).toMatchObject({
        providerId: ID,
        model: 'qwen3:14b',
        reasoningEffort: 'none',
        contextWindow: 32768,
      });
    }
    expect(tiersPutSchema.safeParse({ tiers: mapping }).success).toBe(true);
  });

  it('needs all three tiers, each once', () => {
    const [a, b, c] = mapAllTiersToModel(ID, 'm');
    expect(tiersPutSchema.safeParse({ tiers: [a, b] }).success).toBe(false);
    expect(tiersPutSchema.safeParse({ tiers: [a, a, c] }).success).toBe(false);
    expect(tiersPutSchema.safeParse({ tiers: [a, b, c, a] }).success).toBe(false);
    expect(tiersPutSchema.safeParse({ tiers: [a, b, { ...c, providerId: 'x' }] }).success).toBe(
      false,
    );
  });
});
