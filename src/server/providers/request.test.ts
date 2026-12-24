import { randomBytes } from 'node:crypto';
import { encrypt } from '../security/crypto.js';
import { providerFixture, modelRequest } from '../../../test/support/provider-fixtures';
import {
  applyBodyOverrides,
  buildChatCompletionsBody,
  buildHeaders,
  buildUrl,
  credentialSecrets,
  decryptCredentials,
  reasoningText,
  tokenLimitFieldFor,
} from './request.js';
import type { BodyOptions, ModelRequest } from './types.js';

const OPTIONS: BodyOptions = {
  model: 'm1',
  stream: false,
  sendReasoningEffort: true,
  tokenLimitField: 'max_tokens',
  reasoningPassbackField: null,
};

function body(request: ModelRequest, options: Partial<BodyOptions> = {}): Record<string, unknown> {
  const built = buildChatCompletionsBody(request, { ...OPTIONS, ...options });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}

describe('buildUrl', () => {
  it.each([
    ['http://h/v1', '/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1/', '/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1///', 'chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1', '', 'http://h/v1/default'],
    ['http://h', '/x?api-version=2024-06-01', 'http://h/x?api-version=2024-06-01'],
  ])('%s + %s', (base, path, expected) => {
    expect(buildUrl(base, path, '/default')).toBe(expected);
  });
});

describe('buildChatCompletionsBody', () => {
  it('puts the system message first and always sends it', () => {
    const b = body(modelRequest());
    expect(b.messages).toEqual([
      { role: 'system', content: 'You are a test assistant.' },
      { role: 'user', content: 'hello there' },
    ]);
    expect(b).toMatchObject({ model: 'm1', max_tokens: 256, reasoning_effort: 'low' });
  });

  it.each(['', '   ', '\n\t'])('refuses an empty system prompt: %j', (system) => {
    const built = buildChatCompletionsBody(modelRequest({ system }), OPTIONS);
    expect(built.ok).toBe(false);
  });

  it('never sends store, user, prompt_cache_key, previous_response_id or a conversation id', () => {
    const b = body(modelRequest({ cacheKey: 'cache-1', stream: true }));
    for (const key of [
      'store',
      'user',
      'prompt_cache_key',
      'previous_response_id',
      'conversation',
      'conversation_id',
      'thread_id',
    ]) {
      expect(b).not.toHaveProperty(key);
    }
  });

  it('maps tools and a json_schema response format (strict)', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    const b = body(
      modelRequest({
        tools: [{ name: 'get_item', description: 'Get an item', parameters: schema }],
        responseSchema: { name: 'answer', schema },
      }),
    );
    expect(b.tools).toEqual([
      {
        type: 'function',
        function: { name: 'get_item', description: 'Get an item', parameters: schema },
      },
    ]);
    expect(b.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'answer', schema, strict: true },
    });
  });

  it('omits tools when there are none', () => {
    expect(body(modelRequest({ tools: [] }))).not.toHaveProperty('tools');
    expect(body(modelRequest())).not.toHaveProperty('response_format');
  });

  it('asks for stream usage only on a stream', () => {
    expect(body(modelRequest())).not.toHaveProperty('stream');
    expect(body(modelRequest())).not.toHaveProperty('stream_options');
    expect(body(modelRequest(), { stream: true })).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('leaves reasoning_effort out when the tier does not support it', () => {
    expect(body(modelRequest(), { sendReasoningEffort: false })).not.toHaveProperty(
      'reasoning_effort',
    );
    expect(body(modelRequest({ reasoningEffort: 'none' }))).toMatchObject({
      reasoning_effort: 'none',
    });
  });

  it('uses the token limit key it is given', () => {
    const b = body(modelRequest(), { tokenLimitField: 'max_completion_tokens' });
    expect(b).toMatchObject({ max_completion_tokens: 256 });
    expect(b).not.toHaveProperty('max_tokens');
  });

  it('maps assistant tool calls (parsed and raw arguments) and tool results', () => {
    const b = body(
      modelRequest({
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            text: '',
            toolCalls: [
              { id: 'c1', name: 'a', arguments: { x: 1 } },
              { id: 'c2', name: 'b', arguments: '{"broken' },
            ],
          },
          { role: 'tool', callId: 'c1', content: '{"ok":true}' },
          { role: 'assistant', text: 'done' },
        ],
      }),
    );
    expect(b.messages).toEqual([
      { role: 'system', content: 'You are a test assistant.' },
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'a', arguments: '{"x":1}' } },
          { id: 'c2', type: 'function', function: { name: 'b', arguments: '{"broken' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      { role: 'assistant', content: 'done' },
    ]);
  });

  describe('reasoning pass-back', () => {
    const history = modelRequest({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          text: 'a',
          reasoning: [
            { type: 'reasoning_text', text: 'first thought' },
            { type: 'reasoning', encrypted_content: 'opaque-responses-item' },
          ],
        },
        { role: 'assistant', text: 'no reasoning here' },
      ],
    });

    it('is off by default', () => {
      expect(JSON.stringify(body(history))).not.toContain('first thought');
      expect(JSON.stringify(body(history, { reasoningPassbackField: '' }))).not.toContain(
        'first thought',
      );
    });

    it('copies earlier reasoning text onto assistant messages when a field is set', () => {
      const b = body(history, { reasoningPassbackField: 'reasoning' });
      const messages = b.messages as Record<string, unknown>[];
      expect(messages[2]).toEqual({ role: 'assistant', content: 'a', reasoning: 'first thought' });
      expect(messages[3]).toEqual({ role: 'assistant', content: 'no reasoning here' });
      expect(JSON.stringify(b)).not.toContain('opaque-responses-item');
    });

    it.each(['role', 'content', 'tool_calls'])('never overwrites the message key %s', (field) => {
      const b = body(history, { reasoningPassbackField: field });
      const messages = b.messages as Record<string, unknown>[];
      expect(messages[2]).toEqual({ role: 'assistant', content: 'a' });
    });
  });
});

describe('reasoningText', () => {
  it('joins text items and ignores everything else', () => {
    expect(reasoningText(undefined)).toBe('');
    expect(
      reasoningText([
        'plain',
        { type: 'reasoning_text', text: 'two' },
        { type: 'reasoning', text: 'not ours' },
        7,
        null,
      ]),
    ).toBe('plain\ntwo');
  });
});

describe('applyBodyOverrides', () => {
  it('merges extra_body over the built body, then removes omit_fields last', () => {
    const built = { model: 'm', max_tokens: 5, reasoning_effort: 'low', stream: true };
    const out = applyBodyOverrides(
      built,
      { max_tokens: 99, top_k: 40, store: false, chat_template_kwargs: { enable_thinking: false } },
      ['stream', 'store', 'nothing_here'],
    );
    expect(out).toEqual({
      model: 'm',
      max_tokens: 99,
      reasoning_effort: 'low',
      top_k: 40,
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('removes a field that extra_body supplied (omission is applied after the merge)', () => {
    expect(applyBodyOverrides({ a: 1 }, { b: 2 }, ['b'])).toEqual({ a: 1 });
  });

  it('merges shallowly: a nested object from extra_body replaces the built one', () => {
    expect(applyBodyOverrides({ o: { a: 1, b: 2 } }, { o: { c: 3 } }, [])).toEqual({ o: { c: 3 } });
  });

  it('keeps a __proto__ key from stored JSON as plain data', () => {
    const extra = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    const out = applyBodyOverrides({ a: 1 }, extra, []);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('does not change its inputs', () => {
    const built = { a: 1 };
    applyBodyOverrides(built, { b: 2 }, ['a']);
    expect(built).toEqual({ a: 1 });
  });
});

describe('tokenLimitFieldFor', () => {
  it.each([
    ['neither set', [], {}, 'max_tokens'],
    ['an unrelated omit', ['store'], {}, 'max_tokens'],
    ['omit_fields removes max_tokens', ['max_tokens'], {}, 'max_completion_tokens'],
    ['omit_fields removes both', ['max_tokens', 'max_completion_tokens'], {}, 'max_tokens'],
    [
      'extra_body sets max_completion_tokens',
      [],
      { max_completion_tokens: 4096 },
      'max_completion_tokens',
    ],
    ['extra_body sets max_tokens', [], { max_tokens: 100 }, 'max_tokens'],
    ['extra_body sets both', [], { max_tokens: 1, max_completion_tokens: 2 }, 'max_tokens'],
  ])('%s -> %s', (_name, omit, extra, expected) => {
    expect(tokenLimitFieldFor(omit, extra)).toBe(expected);
  });

  it('never leaves both keys in the final body', () => {
    for (const [omit, extra] of [
      [[], {}],
      [['max_tokens'], {}],
      [[], { max_completion_tokens: 4096 }],
    ] as const) {
      const built = body(modelRequest(), { tokenLimitField: tokenLimitFieldFor(omit, extra) });
      const final = applyBodyOverrides(built, extra, omit);
      expect(Object.keys(final).filter((k) => k.startsWith('max_'))).toHaveLength(1);
    }
    const viaExtra = applyBodyOverrides(
      body(modelRequest(), { tokenLimitField: 'max_completion_tokens' }),
      { max_completion_tokens: 4096 },
      [],
    );
    expect(viaExtra.max_completion_tokens).toBe(4096);
  });
});

describe('buildHeaders (auth table)', () => {
  const KEY = 'sk-live-ABCDEF0123456789';
  const base = { accept: 'json' as const, extraHeaders: {} };

  it.each([
    [
      'Bearer',
      { authHeader: 'Authorization', authScheme: 'Bearer' },
      ['Authorization', `Bearer ${KEY}`],
    ],
    [
      'a custom scheme',
      { authHeader: 'Authorization', authScheme: 'Token' },
      ['Authorization', `Token ${KEY}`],
    ],
    [
      'an empty scheme (raw key)',
      { authHeader: 'Authorization', authScheme: '' },
      ['Authorization', KEY],
    ],
    ['a custom header name', { authHeader: 'api-key', authScheme: '' }, ['api-key', KEY]],
    [
      'a custom header with a scheme',
      { authHeader: 'X-Auth', authScheme: 'Key' },
      ['X-Auth', `Key ${KEY}`],
    ],
  ])('%s', (_name, auth, [name, value]) => {
    const headers = buildHeaders({ ...base, ...auth, secret: KEY });
    expect(headers[name as string]).toBe(value);
    expect(headers).toMatchObject({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    const authNames = Object.keys(headers).filter((n) => !['Content-Type', 'Accept'].includes(n));
    expect(authNames).toEqual([name]);
  });

  it.each([undefined, ''])('sends no auth header without a key (%j)', (secret) => {
    const headers = buildHeaders({
      ...base,
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      secret,
    });
    expect(Object.keys(headers).sort()).toEqual(['Accept', 'Content-Type']);
  });

  it('asks for an event stream when streaming', () => {
    const headers = buildHeaders({
      ...base,
      accept: 'stream',
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      secret: KEY,
    });
    expect(headers.Accept).toBe('text/event-stream');
  });

  it('lets extra headers win over built-in ones whatever the letter case', () => {
    const headers = buildHeaders({
      accept: 'json',
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      secret: KEY,
      extraHeaders: {
        authorization: 'Custom override',
        accept: 'application/vnd.x+json',
        'X-Org': 'o1',
      },
    });
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      accept: 'application/vnd.x+json',
      authorization: 'Custom override',
      'X-Org': 'o1',
    });
  });
});

describe('decryptCredentials', () => {
  it('opens the key and the extra headers at call time', () => {
    const fx = providerFixture('http://h', {
      secret: 'the-key-0123456789',
      extraHeaders: { 'X-Org': 'org-123456', 'X-Project': 'proj-9' },
    });
    const opened = decryptCredentials(fx.config.provider, fx.key);
    expect(opened).toEqual({
      ok: true,
      value: {
        secret: 'the-key-0123456789',
        extraHeaders: { 'X-Org': 'org-123456', 'X-Project': 'proj-9' },
      },
    });
    if (!opened.ok) return;
    expect(credentialSecrets(opened.value)).toEqual(['the-key-0123456789', 'org-123456', 'proj-9']);
  });

  it('accepts bytea as bytes and a provider with neither value', () => {
    const fx = providerFixture('http://h', { secret: 'bytes-key-0123456789' });
    const text = fx.config.provider.secretEnc as string;
    const asBytes = decryptCredentials(
      { secretEnc: Buffer.from(text, 'ascii'), extraHeadersEnc: null },
      fx.key,
    );
    expect(asBytes).toMatchObject({ ok: true, value: { secret: 'bytes-key-0123456789' } });
    expect(decryptCredentials({ secretEnc: null, extraHeadersEnc: null }, fx.key)).toEqual({
      ok: true,
      value: { secret: undefined, extraHeaders: {} },
    });
    expect(credentialSecrets({ secret: undefined, extraHeaders: {} })).toEqual([]);
  });

  it('fails with a message that holds no value or reason for a wrong key or bad payload', () => {
    const fx = providerFixture('http://h', { secret: 'wrong-key-secret-0123' });
    const wrong = decryptCredentials(fx.config.provider, randomBytes(32));
    expect(wrong.ok).toBe(false);
    if (wrong.ok) return;
    expect(wrong.error.code).toBe('provider_error');
    expect(JSON.stringify(wrong.error)).not.toContain('wrong-key-secret-0123');
    const sealedJson = (plain: string): string => {
      const r = encrypt(plain, fx.key);
      if (!r.ok) throw new Error('encrypt');
      return r.value;
    };
    for (const plain of ['not json', '["array"]', '{"X":1}']) {
      const bad = decryptCredentials(
        { secretEnc: null, extraHeadersEnc: sealedJson(plain) },
        fx.key,
      );
      expect(bad.ok).toBe(false);
    }
  });
});
