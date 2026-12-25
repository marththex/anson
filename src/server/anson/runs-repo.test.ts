import { jsonbSafe } from './runs-repo.js';

describe('jsonbSafe', () => {
  it('removes NUL characters and lone surrogates from strings and keys, at any depth', () => {
    const out = jsonbSafe({ 'k\u0000ey': ['a\u0000b', { n: 'x\ud800y' }], t: 'ok' });
    expect(out).toEqual({ key: ['ab', { n: 'xy' }], t: 'ok' });
  });

  it('keeps well-formed surrogate pairs and other values', () => {
    expect(jsonbSafe('face 😀')).toBe('face 😀');
    expect(jsonbSafe([1, true, null])).toEqual([1, true, null]);
    expect(jsonbSafe(5)).toBe(5);
  });

  it('keeps an own __proto__ key as data and does not touch the prototype', () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as unknown;
    const out = jsonbSafe(parsed) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['__proto__', 'a']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('stops copying past 64 levels', () => {
    let deep: unknown = 'leaf\u0000';
    for (let i = 0; i < 70; i++) deep = { next: deep };
    expect(() => jsonbSafe(deep)).not.toThrow();
  });
});
