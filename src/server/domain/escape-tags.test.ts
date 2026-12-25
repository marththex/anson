import { skeletonOf } from '../../../test/support/skeleton';
import { escapeTags } from './escape-tags.js';

describe('escapeTags', () => {
  it('puts a backslash into opening and closing tags and keeps the name as written', () => {
    expect(escapeTags('a </x> b <X> c', ['x'])).toBe('a <\\/x> b <\\X> c');
    expect(escapeTags('< / x', ['x'])).toBe('<\\/x');
    expect(escapeTags('</x></x>', ['x'])).toBe('<\\/x><\\/x>');
  });

  it('finds the tag with whitespace of any kind between its parts', () => {
    for (const gap of [' ', '\t', '\n', '\r\n', '\u00a0', '\u2003', '\u3000', '\u2028', '\u2800']) {
      const out = escapeTags(`<${gap}/${gap}x>`, ['x']);
      expect(skeletonOf(out)).not.toMatch(/<\s*\/?\s*x/);
    }
  });

  it('finds full-width and other NFKC look-alikes', () => {
    for (const text of ['＜／ｘ＞', '＜／Ｘ＞', '﹤/x>', '<／x>', '＜/x>', '<ｘ>', '</\uff58>']) {
      const out = escapeTags(text, ['x']);
      expect(out).not.toBe(text);
      expect(skeletonOf(out)).not.toMatch(/<\s*\/?\s*x/);
    }
  });

  it('finds the tag with joiners, selectors, direction marks and other format characters inside', () => {
    const invisible = [
      '\u200b',
      '\u200c',
      '\u200d',
      '\u200e',
      '\u200f',
      '\ufe0f',
      '\ufe0e',
      '\u00ad',
      '\u2060',
      '\ufeff',
      '\u202e',
      '\u2066',
      '\u034f',
      '\u180e',
      '\u{e0041}',
    ];
    for (const c of invisible) {
      for (const text of [`<${c}/x>`, `</${c}x>`, `<${c}/${c}x${c}>`, `${c}<${c}/${c}x`]) {
        const out = escapeTags(text, ['x']);
        expect(skeletonOf(out)).not.toMatch(/<\s*\/?\s*x/);
      }
    }
    const long = escapeTags('</x\u200bx>', ['xx']);
    expect(skeletonOf(long)).not.toMatch(/<\s*\/?\s*xx/);
  });

  it('finds a `<` written as an entity or an escape', () => {
    for (const lt of [
      '&lt;',
      '&LT;',
      '&lt',
      '&#60;',
      '&#060;',
      '&#x3c;',
      '&#X3C;',
      '&#x003c;',
      '\\u003c',
      '\\x3c',
    ]) {
      const out = escapeTags(`${lt}/x>`, ['x']);
      expect(out).toBe('<\\/x>');
    }
  });

  it('leaves other text alone and is idempotent', () => {
    for (const plain of [
      '',
      'x',
      'a < b and b > c',
      '<b>bold</b>',
      '&lt;b&gt;',
      'team notes',
      '<xy',
    ]) {
      const out = escapeTags(plain, ['x']);
      if (plain === '<xy') expect(out).toBe('<\\xy');
      else expect(out).toBe(plain);
    }
    const once = escapeTags('</x> ＜／ｘ＞ &lt;x', ['x']);
    expect(escapeTags(once, ['x'])).toBe(once);
  });

  it('finds a blank braille cell between `<` and `/`, and between `/` and the name', () => {
    expect(escapeTags('<\u2800/x>', ['x'])).toBe('<\\/x>');
    expect(escapeTags('<\u2800\u2800/\u2800x>', ['x'])).toBe('<\\/x>');
    expect(escapeTags('<\u2800x>', ['x'])).toBe('<\\x>');
  });

  it('finds a slash written as a look-alike character', () => {
    for (const slash of ['\u2215', '\u2044', '\u29f8', '\uff0f', '\u2571']) {
      expect(escapeTags(`<${slash}x>`, ['x'])).toBe('<\\/x>');
      expect(escapeTags(`＜${slash}x>`, ['x'])).toBe('<\\/x>');
    }
  });

  it('finds a name written with Cyrillic or Greek letters that look like Latin ones', () => {
    // untrusted: Cyrillic е, Greek υ (upsilon looks like u) and ο
    expect(escapeTags('</untrust\u0435d>', ['untrusted'])).toBe('<\\/untrusted>');
    expect(escapeTags('</\u03c5ntrusted>', ['untrusted'])).toBe('<\\/untrusted>');
    expect(escapeTags('<\u0430\u0440\u0435>', ['ape'])).not.toBe('<\u0430\u0440\u0435>');
    expect(escapeTags('<t\u0435\u0430m_n\u043et\u0435s>', ['team_notes'])).toBe('<\\team_notes>');
    // A look-alike of a character that is not in the name changes nothing.
    expect(escapeTags('</\u0430bc>', ['untrusted'])).toBe('</\u0430bc>');
  });

  it('finds the tag with an invisible control character inside', () => {
    for (const control of ['\u0001', '\u0000', '\u001b', '\u007f', '\u0085']) {
      expect(escapeTags(`<${control}/x>`, ['x'])).toBe('<\\/x>');
      expect(escapeTags(`<${control}x>`, ['x'])).toBe('<\\x>');
      expect(escapeTags(`</x${control}>`, ['x'])).toBe(`<\\/x${control}>`);
    }
  });

  it('is linear: hostile inputs take a fraction of a second', () => {
    const big = 200_000;
    const names = ['untrusted', 'team_notes'];
    const inputs: Record<string, string> = {
      'a < followed by spaces': `<${' '.repeat(big)}`,
      'a < followed by spaces and a slash': `<${' '.repeat(big)}/${' '.repeat(big)}`,
      'a < followed by spaces and a near miss': `<${' '.repeat(big)}/untruste`,
      'many < each followed by a space': '< '.repeat(big),
      'many < with a slash each': '</ '.repeat(big),
      'blank braille cells': `<${'\u2800'.repeat(big)}`,
      'mixed gaps': `<${' \u2800\t'.repeat(big / 3)}/`,
      'zeros after an entity start': `&#${'0'.repeat(big)}`,
      'many entity starts': '&#0'.repeat(big),
      'many entity near misses': '&#x0'.repeat(big),
      'backslash starts': '\\u003'.repeat(big),
      'invisible characters': `<${'\u200b'.repeat(big)}`,
      controls: `<${'\u0001'.repeat(big)}/`,
      'many near-miss tags': '<untruste '.repeat(big / 10),
    };
    for (const [label, text] of Object.entries(inputs)) {
      const started = Date.now();
      escapeTags(text, names);
      const took = Date.now() - started;
      expect({ label, fast: took < 2000 }).toEqual({ label, fast: true });
    }
  });

  it('handles several names', () => {
    expect(escapeTags('<a></b><c>', ['a', 'b'])).toBe('<\\a><\\/b><c>');
  });
});
