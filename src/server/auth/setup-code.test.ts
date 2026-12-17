import { randomInt, timingSafeEqual } from 'node:crypto';
import { createSetupCode, generateSetupCode } from './setup-code.js';

// Boundary spies: the real functions run, and the test sees that they were the ones used.
jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return {
    ...actual,
    randomInt: jest.fn(actual.randomInt),
    timingSafeEqual: jest.fn(actual.timingSafeEqual),
  };
});

const SHAPE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

describe('generateSetupCode', () => {
  it('makes XXXX-XXXX from the Crockford alphabet, drawn with crypto.randomInt over 32 symbols', () => {
    (randomInt as unknown as jest.Mock).mockClear();
    const code = generateSetupCode();
    expect(code).toMatch(SHAPE);
    expect(randomInt).toHaveBeenCalledTimes(8);
    for (const call of (randomInt as unknown as jest.Mock).mock.calls) expect(call).toEqual([32]);
  });

  it('never uses I, L, O or U and does not repeat across many codes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const code = generateSetupCode();
      expect(code).toMatch(SHAPE);
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(495);
  });
});

describe('createSetupCode', () => {
  it('accepts the live code in any case, with or without the hyphen, and Crockford look-alikes', () => {
    const code = createSetupCode('AB0K-1Z9X');
    expect(code.active).toBe(true);
    expect(code.matches('AB0K-1Z9X')).toBe(true);
    expect(code.matches('ab0k-1z9x')).toBe(true);
    expect(code.matches('ab0k1z9x')).toBe(true);
    expect(code.matches(' AB0K-1Z9X ')).toBe(true);
    expect(code.matches('ABOK-lZ9X')).toBe(true);
  });

  it('refuses anything else: near misses, other types, empty and very long input', () => {
    const code = createSetupCode('AB0K-1Z9X');
    for (const input of [
      'AB0K-1Z9Y',
      'AB0K-1Z9',
      'AB0K-1Z9XX',
      '',
      undefined,
      null,
      12345678,
      ['AB0K-1Z9X'],
      { toString: () => 'AB0K-1Z9X' },
      'AB0K-1Z9X'.repeat(1000),
    ]) {
      expect(code.matches(input)).toBe(false);
    }
  });

  it('compares with timingSafeEqual on fixed-size digests', () => {
    const code = createSetupCode('AB0K-1Z9X');
    (timingSafeEqual as unknown as jest.Mock).mockClear();
    code.matches('short');
    code.matches('a-much-longer-wrong-value');
    const calls = (timingSafeEqual as unknown as jest.Mock).mock.calls as [Buffer, Buffer][];
    expect(calls).toHaveLength(2);
    for (const [a, b] of calls) expect([a.length, b.length]).toEqual([32, 32]);
  });

  it('is gone after clear(), and a code of null never matches', () => {
    const code = createSetupCode('AB0K-1Z9X');
    code.clear();
    expect(code.active).toBe(false);
    expect(code.reveal()).toBeUndefined();
    expect(code.matches('AB0K-1Z9X')).toBe(false);
    const none = createSetupCode(null);
    expect(none.active).toBe(false);
    expect(none.matches('')).toBe(false);
    expect(none.matches(undefined)).toBe(false);
  });

  it('does not leak the code through JSON or inspection of the holder', () => {
    const code = createSetupCode('AB0K-1Z9X');
    expect(JSON.stringify({ code })).not.toContain('AB0K');
    expect(JSON.stringify(Object.keys(code))).not.toContain('AB0K');
  });

  it('makes a different code for each holder by default', () => {
    expect(createSetupCode().reveal()).not.toBe(createSetupCode().reveal());
  });
});
