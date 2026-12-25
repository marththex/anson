import { cutUnits } from './text-cut.js';

describe('cutUnits', () => {
  it('cuts at a unit count and leaves short text alone', () => {
    expect(cutUnits('abcdef', 3)).toBe('abc');
    expect(cutUnits('abc', 3)).toBe('abc');
    expect(cutUnits('abc', 10)).toBe('abc');
    expect(cutUnits('abc', 0)).toBe('');
  });

  it('never ends between the two halves of a surrogate pair', () => {
    const text = `ab\u{1F600}cd`;
    expect(cutUnits(text, 3)).toBe('ab');
    expect(cutUnits(text, 4)).toBe('ab\u{1F600}');
    expect(cutUnits(text, 2)).toBe('ab');
    expect(cutUnits('\u{1F600}x', 1)).toBe('');
    expect(cutUnits('\u{1F600}x', 2)).toBe('\u{1F600}');
  });

  it('does not touch a lone surrogate that was already in the text', () => {
    expect(cutUnits('a\ud83dbcd', 2)).toBe('a\ud83d');
  });
});
