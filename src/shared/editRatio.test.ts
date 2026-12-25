import {
  MAX_EDIT_TEXT_LENGTH,
  draftText,
  editDistance,
  editFraction,
  editRatio,
} from './editRatio.js';

/** The textbook two-row dynamic program over code points: the oracle for the bit-parallel one. */
function naive(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= y.length; j += 1) {
      row[j] = Math.min(
        (prev[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (prev[j - 1] as number) + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
    }
    prev = row;
  }
  return prev[y.length] as number;
}

/** A small deterministic generator, so a failure repeats. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomText(rand: () => number, length: number, alphabet: string[]): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(rand() * alphabet.length)];
  return out;
}

describe('editRatio, fixed cases', () => {
  it.each([
    ['kitten', 'sitting', 3, 7],
    ['flaw', 'lawn', 2, 4],
    ['abc', 'abc', 0, 3],
    ['abc', '', 3, 3],
    ['', 'abc', 3, 3],
    ['abc', 'xyz', 3, 3],
    ['Saturday', 'Sunday', 3, 8],
    ['intention', 'execution', 5, 9],
  ])('%s -> %s is %i over %i', (a, b, distance, length) => {
    expect(editFraction(a, b)).toEqual({ distance, length });
    expect(editDistance(a, b)).toBe(distance);
    expect(editRatio(a, b)).toBeCloseTo(distance / length, 12);
  });

  it('is 0 for two empty texts, never NaN', () => {
    expect(editRatio('', '')).toBe(0);
    expect(editFraction('', '')).toEqual({ distance: 0, length: 0 });
    expect(editRatio({ title: '' }, { title: '' })).toBe(0);
  });

  it('is 1 when nothing is shared and 0 when the texts are equal', () => {
    expect(editRatio('abcd', 'wxyz')).toBe(1);
    expect(editRatio('same text', 'same text')).toBe(0);
    expect(editRatio('', 'abc')).toBe(1);
    expect(editRatio('abc', '')).toBe(1);
  });

  it('divides by the longer text, whichever side it is', () => {
    expect(editRatio('abcd', 'abcdefgh')).toBe(0.5);
    expect(editRatio('abcdefgh', 'abcd')).toBe(0.5);
  });

  it('is symmetric', () => {
    const rand = lcg(7);
    for (let i = 0; i < 40; i += 1) {
      const a = randomText(rand, Math.floor(rand() * 90), ['a', 'b', 'c']);
      const b = randomText(rand, Math.floor(rand() * 90), ['a', 'b', 'c']);
      expect(editDistance(a, b)).toBe(editDistance(b, a));
    }
  });
});

describe('editRatio, code points', () => {
  it('counts a character outside the BMP as one, not two UTF-16 units', () => {
    expect(editFraction('😀', '😁')).toEqual({ distance: 1, length: 1 });
    expect(editFraction('a😀b', 'axb')).toEqual({ distance: 1, length: 3 });
    expect(editFraction('😀😀😀', '😀😀')).toEqual({ distance: 1, length: 3 });
    expect(editRatio('😀', '')).toBe(1);
  });

  it('compares what is written, without normalising it', () => {
    // "é" as one code point against "e" plus a combining accent: two code points, one edit apart.
    expect(editFraction('\u00e9', 'e\u0301')).toEqual({ distance: 2, length: 2 });
    expect(editDistance('日本語のテキスト', '日本語の文章')).toBe(
      naive('日本語のテキスト', '日本語の文章'),
    );
  });

  it('takes a lone surrogate as a symbol of its own', () => {
    expect(editFraction('a\ud800b', 'a\udc00b')).toEqual({ distance: 1, length: 3 });
  });
});

describe('editRatio, joined draft text', () => {
  it('joins the title, the description and the criteria with newlines', () => {
    expect(draftText({ title: 'T', description: 'D', criteria: ['a', 'b'] })).toBe('T\nD\na\nb');
    expect(draftText({ title: 'T' })).toBe('T\n\n');
    expect(draftText({ title: 'T', description: null, criteria: null })).toBe('T\n\n');
    expect(draftText({ title: 'T', description: '', criteria: [] })).toBe('T\n\n');
  });

  it('takes one distance over the whole text, so a long description outweighs a short title', () => {
    const description = 'x'.repeat(98);
    // Title changes by 1 of 98 + 1 + 2 separators = 101 code points.
    expect(editFraction({ title: 'a', description }, { title: 'b', description })).toEqual({
      distance: 1,
      length: 101,
    });
  });

  it('does not count the separators as edits', () => {
    expect(
      editRatio(
        { title: 'Same', description: 'Same', criteria: ['one', 'two'] },
        { title: 'Same', description: 'Same', criteria: ['one', 'two'] },
      ),
    ).toBe(0);
    // No description on one side, the same title and criteria: the missing text is the only edit.
    expect(
      editFraction(
        { title: 'T', criteria: ['c'] },
        { title: 'T', description: 'dd', criteria: ['c'] },
      ),
    ).toEqual({ distance: 2, length: 6 });
  });

  it('treats a missing description and an empty one alike', () => {
    expect(editRatio({ title: 'T' }, { title: 'T', description: '', criteria: [] })).toBe(0);
  });

  it('accepts a string on one side and a draft on the other', () => {
    expect(editRatio('T\nD\nc', { title: 'T', description: 'D', criteria: ['c'] })).toBe(0);
  });
});

describe('editRatio, against the textbook algorithm', () => {
  it('agrees on random texts of every length around the 32-row block edges', () => {
    const rand = lcg(42);
    const alphabets = [['a', 'b'], ['a', 'b', 'c', 'd'], 'abcdefghijklmnopqrstuvwxyz'.split('')];
    for (const alphabet of alphabets) {
      for (const length of [1, 2, 31, 32, 33, 63, 64, 65, 95, 96, 97, 130]) {
        for (let round = 0; round < 6; round += 1) {
          const a = randomText(rand, length, alphabet);
          const b = randomText(rand, Math.max(1, length + Math.floor(rand() * 21) - 10), alphabet);
          expect([a, b, editDistance(a, b)]).toEqual([a, b, naive(a, b)]);
        }
      }
    }
  });

  it('agrees on edited copies of one text (insert, delete, replace at random places)', () => {
    const rand = lcg(99);
    const base = randomText(rand, 300, 'abcdefghij '.split(''));
    for (let round = 0; round < 40; round += 1) {
      const chars = [...base];
      const edits = 1 + Math.floor(rand() * 25);
      for (let e = 0; e < edits; e += 1) {
        const at = Math.floor(rand() * chars.length);
        const kind = Math.floor(rand() * 3);
        if (kind === 0) chars.splice(at, 1);
        else if (kind === 1) chars.splice(at, 0, 'XYZ'[Math.floor(rand() * 3)] as string);
        else chars[at] = 'Q';
      }
      const edited = chars.join('');
      expect(editDistance(base, edited)).toBe(naive(base, edited));
    }
  });

  it('agrees on many different symbols (the sparse match masks) and on code points', () => {
    const rand = lcg(5);
    const wide = Array.from({ length: 300 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    wide.push('😀', '😁', '𠀀');
    for (let round = 0; round < 12; round += 1) {
      const a = randomText(rand, 70 + Math.floor(rand() * 60), wide);
      const b = randomText(rand, 70 + Math.floor(rand() * 60), wide);
      expect(editDistance(a, b)).toBe(naive(a, b));
    }
  });

  it('agrees when the text with the longer side is the first or the second argument', () => {
    const a = 'the quick brown fox jumps over the lazy dog '.repeat(5);
    const b = 'a quick brown dog jumps over the lazy fox '.repeat(2);
    expect(editDistance(a, b)).toBe(naive(a, b));
    expect(editDistance(b, a)).toBe(naive(b, a));
  });
});

describe('editRatio, long texts', () => {
  const rand = lcg(2026);

  it('handles 40,000-character descriptions that differ in a few places, fast', () => {
    const base = randomText(rand, 40_000, 'abcdefghijklmnopqrstuvwxyz     '.split(''));
    const chars = [...base];
    for (let i = 0; i < 20; i += 1) chars[Math.floor(rand() * chars.length)] = '#';
    const edited = chars.join('');
    const started = Date.now();
    const distance = editDistance(base, edited);
    // Generous: the suites run in parallel on a busy machine. Standalone this takes milliseconds;
    // a plain table of 40,000 x 40,000 cells is 1.6 billion steps.
    expect(Date.now() - started).toBeLessThan(15_000);
    // At most the 20 replaced places (fewer when two land on one character).
    expect(distance).toBeGreaterThan(0);
    expect(distance).toBeLessThanOrEqual(20);
  }, 60_000);

  it('handles two 40,000-character texts that share almost nothing, fast', () => {
    const a = randomText(rand, 40_000, 'abcdefgh'.split(''));
    const b = randomText(rand, 40_000, 'stuvwxyz'.split(''));
    const started = Date.now();
    expect(editFraction(a, b)).toEqual({ distance: 40_000, length: 40_000 });
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it('matches the textbook algorithm on a long text with a moved paragraph', () => {
    const para = randomText(rand, 400, 'abcdefghij '.split(''));
    const head = randomText(rand, 600, 'klmnopqrst '.split(''));
    const tail = randomText(rand, 600, 'uvwxyz '.split(''));
    const a = `${head}${para}${tail}`;
    const b = `${para}${head}${tail}`;
    expect(editDistance(a, b)).toBe(naive(a, b));
  });

  it('cuts each text to the bound and divides by the longer cut text', () => {
    const long = 'a'.repeat(MAX_EDIT_TEXT_LENGTH + 5_000);
    expect(editFraction(long, long)).toEqual({ distance: 0, length: MAX_EDIT_TEXT_LENGTH });
    // The part beyond the bound is not looked at at all.
    expect(editFraction(long, `${'a'.repeat(MAX_EDIT_TEXT_LENGTH)}b`)).toEqual({
      distance: 0,
      length: MAX_EDIT_TEXT_LENGTH,
    });
  });
});
