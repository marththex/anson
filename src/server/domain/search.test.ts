import { MAX_QUERY_LENGTH, planSearch } from './search';

describe('planSearch', () => {
  it('has no filter for blank text', () => {
    expect(planSearch('', 'ANS')).toEqual({ kind: 'none' });
    expect(planSearch('   \t ', 'ANS')).toEqual({ kind: 'none' });
  });

  it('treats a key, a key start and bare digits as key searches, exact first, then text', () => {
    expect(planSearch('ANS-12', 'ANS')).toEqual({
      kind: 'key',
      exact: 'ans-12',
      prefix: 'ans-12%',
      tsquery: "ANS:* & (12:* | '-12':*)",
    });
    expect(planSearch(' ans-1 ', 'ANS')).toEqual({
      kind: 'key',
      exact: 'ans-1',
      prefix: 'ans-1%',
      tsquery: "ans:* & (1:* | '-1':*)",
    });
    expect(planSearch('ans-', 'ANS')).toEqual({
      kind: 'key',
      exact: 'ans-',
      prefix: 'ans-%',
      tsquery: 'ans:*',
    });
    expect(planSearch('12', 'ANS')).toEqual({
      kind: 'key',
      exact: 'ans-12',
      prefix: 'ans-12%',
      tsquery: "(12:* | '-12':*)",
    });
  });

  it('also searches key-shaped text as text (404, covid-19, utf-8)', () => {
    expect(planSearch('404', 'ANS')).toMatchObject({ kind: 'key', tsquery: "(404:* | '-404':*)" });
    expect(planSearch('covid-19', 'ANS')).toMatchObject({ tsquery: "covid:* & (19:* | '-19':*)" });
    expect(planSearch('utf-8', 'ANS')).toMatchObject({ tsquery: "utf:* & (8:* | '-8':*)" });
  });

  it('builds a prefix tsquery from letter and number tokens only', () => {
    expect(planSearch('auth flow', 'ANS')).toEqual({ kind: 'text', tsquery: 'auth:* & flow:*' });
    expect(planSearch('Ünïcode 42x', 'ANS')).toEqual({
      kind: 'text',
      tsquery: 'Ünïcode:* & 42x:*',
    });
  });

  it.each([
    "a' | b",
    'x & !y',
    '(a) <-> b',
    'foo:*bar',
    'back\\slash',
    "'; drop table items; --",
    'a\u0000b',
    '\ud800 lone \udfff',
    '"quoted phrase"',
    '*:*',
  ])('never lets operators through from %j', (hostile) => {
    const plan = planSearch(hostile, 'ANS');
    if (plan.kind === 'text') {
      // Every part is a bare token followed by `:*`, joined by ` & `: nothing else.
      // Each term is a bare token with :*, or for digits the same plus its signed form.
      const term = String.raw`(?:[\p{L}\p{N}]+:\*|\([0-9]+:\* \| '-[0-9]+':\*\))`;
      expect(plan.tsquery).toMatch(new RegExp(`^${term}( & ${term})*$`, 'u'));
    } else {
      expect(['none', 'nothing', 'key']).toContain(plan.kind);
    }
  });

  it('matches nothing when no token is left', () => {
    expect(planSearch('&|!():*<->', 'ANS')).toEqual({ kind: 'nothing' });
    expect(planSearch('\u0000\ud800', 'ANS')).toEqual({ kind: 'nothing' });
  });

  it('keeps at most 8 tokens of 40 characters', () => {
    const plan = planSearch(`${'a'.repeat(100)} b c d e f g h i j`, 'ANS');
    expect(plan.kind).toBe('text');
    if (plan.kind === 'text') {
      expect(plan.tsquery.split(' & ')).toHaveLength(8);
      expect(plan.tsquery.split(' & ')[0]).toBe(`${'a'.repeat(40)}:*`);
    }
  });

  it('never splits a surrogate pair when it clips a token', () => {
    const plan = planSearch('😀'.repeat(60) + 'x', 'ANS');
    // Emoji are not letters or numbers: nothing is searchable but the x.
    expect(plan).toEqual({ kind: 'text', tsquery: 'x:*' });
    const wide = planSearch('𝒜'.repeat(60), 'ANS');
    expect(wide.kind).toBe('text');
    if (wide.kind === 'text') expect(wide.tsquery).toBe(`${'𝒜'.repeat(40)}:*`);
  });

  it('exposes the length cap', () => {
    expect(MAX_QUERY_LENGTH).toBe(200);
  });
});
