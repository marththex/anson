import { errorInSuccessfulReply, failureKind, hasTransientCode, modelError } from './errors.js';

describe('hasTransientCode', () => {
  it('is true for the codes that clear with time, in the error object or on the body', () => {
    for (const code of [
      'server_error',
      'rate_limit',
      'rate_limit_exceeded',
      'overloaded',
      'service_unavailable',
      'Server_Error',
    ]) {
      expect([code, hasTransientCode(JSON.stringify({ error: { code } }))]).toEqual([code, true]);
    }
    expect(hasTransientCode(JSON.stringify({ error: { type: 'overloaded_error' } }))).toBe(true);
    expect(hasTransientCode(JSON.stringify({ code: 'server_error' }))).toBe(true);
  });

  it('is false for other codes, for wording in a message, and for text that is no JSON', () => {
    expect(hasTransientCode(JSON.stringify({ error: { code: 'invalid_prompt' } }))).toBe(false);
    expect(
      hasTransientCode(
        JSON.stringify({ error: { message: 'this was a server_error', code: 'x' } }),
      ),
    ).toBe(false);
    expect(hasTransientCode('server_error')).toBe(false);
    expect(hasTransientCode('')).toBe(false);
    expect(hasTransientCode('null')).toBe(false);
    expect(hasTransientCode(JSON.stringify({ error: 'server_error' }))).toBe(false);
  });
});

describe('errorInSuccessfulReply and the transient flag', () => {
  it('flags a provider error with a transient code, and nothing else', () => {
    const flagged = errorInSuccessfulReply(
      JSON.stringify({ error: { code: 'server_error', message: 'try later' } }),
    );
    expect(flagged).toMatchObject({ code: 'provider_error', transient: true });
    const plain = errorInSuccessfulReply(
      JSON.stringify({ error: { code: 'invalid_prompt', message: 'bad' } }),
    );
    expect(plain.transient).toBeUndefined();
    const auth = errorInSuccessfulReply(
      JSON.stringify({ error: { code: 'server_error', message: 'invalid api key' } }),
    );
    expect(auth.code).toBe('provider_auth');
    expect(auth.transient).toBeUndefined();
  });

  it('carries the flag through modelError and never on a cancel', () => {
    expect(modelError('provider_error', 'x', { transient: true }).transient).toBe(true);
    expect(modelError('provider_error', 'x').transient).toBeUndefined();
    const cancelled = modelError('provider_error', 'x', { cancelled: true });
    expect(failureKind(cancelled)).toBe('cancelled');
    expect(cancelled.transient).toBeUndefined();
  });
});
