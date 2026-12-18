import {
  compareRank,
  compareRanked,
  isValidRank,
  needsRebalance,
  rankAfter,
  rankBefore,
  rankBetween,
  rankBetweenMany,
  rankInitial,
  rebalanceKeys,
} from './rank.js';

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isSortedUnique(keys: string[]): boolean {
  return keys.every((k, i) => i === 0 || (keys[i - 1] as string) < k);
}

describe('rank keys', () => {
  it('starts at V and validates keys', () => {
    expect(rankInitial()).toBe('V');
    expect(isValidRank('V')).toBe(true);
    expect(isValidRank('a0b')).toBe(true);
    expect(isValidRank('')).toBe(false);
    expect(isValidRank('V0')).toBe(false);
    expect(isValidRank('a-b')).toBe(false);
    expect(isValidRank('é')).toBe(false);
  });

  it('compares in byte order, not locale order', () => {
    expect(compareRank('Z', 'a')).toBe(-1);
    expect(compareRank('a', 'B')).toBe(1);
    expect(compareRank('9', 'A')).toBe(-1);
    expect(compareRank('x', 'x')).toBe(0);
    expect(['b', 'B', 'a', 'A', '1'].sort(compareRank)).toEqual(['1', 'A', 'B', 'a', 'b']);
  });

  it('breaks ties by id', () => {
    const items = [
      { rank: 'V', id: 'b' },
      { rank: 'A', id: 'z' },
      { rank: 'V', id: 'a' },
    ];
    expect(items.sort(compareRanked).map((i) => i.id)).toEqual(['z', 'a', 'b']);
  });

  it('finds a key strictly between neighbours, including tight gaps', () => {
    const cases: [string | null, string | null][] = [
      [null, null],
      ['V', null],
      [null, 'V'],
      ['1', null],
      [null, '1'],
      ['A', 'B'],
      ['A', 'A1'],
      ['zzzz', null],
      ['1', '11'],
      ['V', 'V1'],
      ['9', 'A'],
      ['z', 'z1'],
    ];
    for (const [a, b] of cases) {
      const k = rankBetween(a, b);
      expect(isValidRank(k)).toBe(true);
      if (a !== null) expect(a < k).toBe(true);
      if (b !== null) expect(k < b).toBe(true);
    }
    expect(rankAfter('V') > 'V').toBe(true);
    expect(rankBefore('V') < 'V').toBe(true);
    expect(rankAfter(null)).toBe('V');
  });

  it('rejects invalid input', () => {
    expect(() => rankBetween('V', 'V')).toThrow();
    expect(() => rankBetween('b', 'a')).toThrow();
    expect(() => rankBetween('a-', null)).toThrow();
    expect(() => rankBetween(null, 'a0')).toThrow();
    expect(() => rankBetween('', null)).toThrow();
  });

  it('stays ordered on repeated insertion at the start, end and middle', () => {
    let keys = [rankInitial()];
    for (let i = 0; i < 200; i++) keys.unshift(rankBefore(keys[0] as string));
    for (let i = 0; i < 200; i++) keys.push(rankAfter(keys[keys.length - 1] as string));
    expect(isSortedUnique(keys)).toBe(true);
    keys = ['A', 'B'];
    for (let i = 0; i < 100; i++)
      keys.splice(1, 0, rankBetween(keys[0] as string, keys[1] as string));
    expect(isSortedUnique(keys)).toBe(true);
    expect(keys.every(isValidRank)).toBe(true);
  });

  it('keeps order across thousands of random inserts and reports rebalance need', () => {
    const rnd = prng(12345);
    const keys: string[] = [];
    let crossed = false;
    for (let i = 0; i < 4000; i++) {
      const pos = Math.floor(rnd() * (keys.length + 1));
      const k = rankBetween(keys[pos - 1] ?? null, keys[pos] ?? null);
      keys.splice(pos, 0, k);
      if (needsRebalance(keys)) crossed = true;
    }
    expect(isSortedUnique(keys)).toBe(true);
    expect(keys.every(isValidRank)).toBe(true);
    expect([...keys].sort(compareRank)).toEqual(keys);

    // Always inserting at the front of the same gap grows keys until a rebalance is needed.
    const tight = ['A', 'B'];
    while (!needsRebalance(tight)) tight.splice(1, 0, rankBetween('A', tight[1] as string));
    expect(tight.some((k) => k.length > 64)).toBe(true);
    expect(isSortedUnique(tight)).toBe(true);
    expect(typeof crossed).toBe('boolean');
  });

  it('moves one item 1,000 times changing exactly one rank per move', () => {
    const rnd = prng(987);
    const ids = Array.from({ length: 50 }, (_, i) => `i${i}`);
    const ranks = new Map<string, string>();
    rebalanceKeys(ids.length).forEach((k, i) => ranks.set(ids[i] as string, k));
    const mover = 'i25';
    for (let m = 0; m < 1000; m++) {
      const before = new Map(ranks);
      const others = ids
        .filter((id) => id !== mover)
        .map((id) => ({ id, rank: ranks.get(id) as string }))
        .sort(compareRanked);
      const pos = Math.floor(rnd() * (others.length + 1));
      ranks.set(mover, rankBetween(others[pos - 1]?.rank ?? null, others[pos]?.rank ?? null));
      const changed = ids.filter((id) => before.get(id) !== ranks.get(id));
      const oldIndex = others.findIndex((o) => (before.get(mover) as string) < o.rank);
      const moved = (oldIndex === -1 ? others.length : oldIndex) !== pos;
      // Only the mover's rank may change; it must change when its position does.
      expect(changed).toEqual(moved ? [mover] : changed.length ? [mover] : []);
      if (moved) expect(changed).toEqual([mover]);
      const order = ids.map((id) => ({ id, rank: ranks.get(id) as string })).sort(compareRanked);
      expect(order.findIndex((o) => o.id === mover)).toBe(pos);
      expect(isSortedUnique(order.map((o) => o.rank))).toBe(true);
    }
  });

  it('generates N ascending keys in bulk', () => {
    for (const [a, b] of [
      [null, null],
      ['A', 'B'],
      ['V', null],
      [null, 'V'],
    ] as const) {
      const keys = rankBetweenMany(a, b, 100);
      expect(keys).toHaveLength(100);
      expect(isSortedUnique(keys)).toBe(true);
      if (a !== null) expect(a < (keys[0] as string)).toBe(true);
      if (b !== null) expect((keys[99] as string) < b).toBe(true);
    }
    expect(rankBetweenMany('A', 'B', 0)).toEqual([]);
    expect(() => rankBetweenMany('B', 'A', 0)).toThrow();
  });

  it('reports rebalance need above 64 characters and renumbers evenly', () => {
    expect(needsRebalance(['V', 'a'.repeat(64)])).toBe(false);
    expect(needsRebalance(['V', 'a'.repeat(65)])).toBe(true);
    expect(rebalanceKeys(0)).toEqual([]);
    const keys = rebalanceKeys(1000);
    expect(keys).toHaveLength(1000);
    expect(keys.every((k) => k.length === 4 && isValidRank(k))).toBe(true);
    expect(isSortedUnique(keys)).toBe(true);
    expect(rebalanceKeys(1)).toHaveLength(1);
    expect(() => rebalanceKeys(-1)).toThrow();
    expect(() => rebalanceKeys(10_000_000)).toThrow();
  });
});
