import { APP_NAME, err, isOk, ok } from './index.js';

describe('shared Result helpers', () => {
  it('names the app', () => {
    expect(APP_NAME).toBe('Anson');
  });

  it('wraps a success value', () => {
    const result = ok(42);
    expect(result).toEqual({ ok: true, value: 42 });
    expect(isOk(result)).toBe(true);
  });

  it('wraps an expected error', () => {
    const result = err('not_found');
    expect(result).toEqual({ ok: false, error: 'not_found' });
    expect(isOk(result)).toBe(false);
  });
});
