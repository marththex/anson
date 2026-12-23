import { itemKey, parseItemKey } from './keys.js';

describe('item keys', () => {
  it('joins the board key and the number', () => {
    expect(itemKey('ANS', 12)).toBe('ANS-12');
    expect(itemKey('AB', 1)).toBe('AB-1');
  });

  it('refuses a number below 1 or a fraction', () => {
    expect(() => itemKey('ANS', 0)).toThrow();
    expect(() => itemKey('ANS', 1.5)).toThrow();
  });

  it('parses what itemKey writes', () => {
    expect(parseItemKey(itemKey('ANS', 345))).toEqual({ boardKey: 'ANS', number: 345 });
  });

  it('rejects text that is not a key', () => {
    for (const bad of [
      '',
      'ANS',
      'ANS-0',
      'ANS-01',
      'ans-1',
      'A-1',
      'ANSONAB-1',
      'ANS-1x',
      'ANS--1',
    ]) {
      expect(parseItemKey(bad)).toBeNull();
    }
  });
});
