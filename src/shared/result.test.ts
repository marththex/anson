import { ERROR_CODES, commandError, httpStatusFor, type ErrorCode } from './errors.js';
import { err, isErr, isOk, ok, type Result } from './result.js';

describe('Result', () => {
  it('wraps values and errors', () => {
    const good: Result<number> = ok(1);
    const bad: Result<number> = err(commandError('not_found', 'missing'));
    expect(good).toEqual({ ok: true, value: 1 });
    expect(isOk(good)).toBe(true);
    expect(isErr(good)).toBe(false);
    expect(isErr(bad)).toBe(true);
    if (!bad.ok) expect(bad.error.code).toBe('not_found');
  });
});

describe('httpStatusFor', () => {
  const expected: Record<ErrorCode, number> = {
    validation_failed: 422,
    unauthenticated: 401,
    csrf_failed: 403,
    forbidden: 403,
    not_found: 404,
    version_conflict: 409,
    key_taken: 409,
    invalid_state: 409,
    undo_conflict: 409,
    last_owner: 409,
    last_admin: 409,
    gone: 410,
    payload_too_large: 413,
    invalid_parent: 422,
    invalid_link: 422,
    rate_limited: 429,
    retro_full: 422,
    tools_unavailable: 409,
    autonomy_blocked: 409,
    paused: 409,
    budget_exceeded: 409,
    provider_error: 502,
    provider_timeout: 504,
    internal: 500,
  };

  it.each(Object.entries(expected))('maps %s to %i', (code, status) => {
    expect(httpStatusFor(code as ErrorCode)).toBe(status);
  });

  it('covers every error code and nothing else', () => {
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(expected).sort());
  });
});

describe('commandError', () => {
  it('keeps optional fields', () => {
    const e = commandError('validation_failed', 'bad', {
      fields: [{ path: 'a.b', message: 'required' }],
    });
    expect(e).toEqual({
      code: 'validation_failed',
      message: 'bad',
      fields: [{ path: 'a.b', message: 'required' }],
    });
    expect(commandError('rate_limited', 'slow', { retryAfterMs: 500 }).retryAfterMs).toBe(500);
  });
});
