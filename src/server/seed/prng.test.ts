import { createRng, hashSeed, mulberry32, seedFromInput } from './prng.js';

const take = (seed: string | number, n = 20): number[] => {
  const rng = createRng(seed);
  return Array.from({ length: n }, () => rng.int(0, 1_000_000));
};

describe('mulberry32', () => {
  it('repeats the same sequence for the same seed', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    expect(Array.from({ length: 10 }, a)).toEqual(Array.from({ length: 10 }, b));
  });

  it('gives floats in [0, 1) and spreads them', () => {
    const next = mulberry32(1);
    const values = Array.from({ length: 2000 }, next);
    expect(values.every((v) => v >= 0 && v < 1)).toBe(true);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
  });

  it('matches the published first value for seed 1', () => {
    // A fixed reference, so a change to the algorithm (which would change every seeded board) fails.
    expect(mulberry32(1)()).toBeCloseTo(0.6270739405881613, 12);
  });
});

describe('seedFromInput', () => {
  it('uses whole numbers as they are and hashes other text', () => {
    expect(seedFromInput('7')).toBe(7);
    expect(seedFromInput(7)).toBe(7);
    expect(seedFromInput('-1')).toBe(0xffffffff);
    expect(seedFromInput('demo')).toBe(hashSeed('demo'));
    expect(hashSeed('a')).not.toBe(hashSeed('b'));
  });
});

describe('createRng', () => {
  it('is deterministic per seed and differs between seeds', () => {
    expect(take(1)).toEqual(take(1));
    expect(take('1')).toEqual(take(1));
    expect(take(1)).not.toEqual(take(2));
    expect(take('alpha')).not.toEqual(take('beta'));
  });

  it('int covers both ends and stays in range', () => {
    const rng = createRng(3);
    const seen = new Set(Array.from({ length: 500 }, () => rng.int(2, 5)));
    expect([...seen].sort()).toEqual([2, 3, 4, 5]);
    expect(() => rng.int(5, 2)).toThrow(RangeError);
    expect(() => rng.int(1.5, 3)).toThrow(RangeError);
  });

  it('chance honours its extremes', () => {
    const rng = createRng(5);
    expect(Array.from({ length: 100 }, () => rng.chance(0)).some(Boolean)).toBe(false);
    expect(Array.from({ length: 100 }, () => rng.chance(1)).every(Boolean)).toBe(true);
  });

  it('pick and shuffle use every item and leave the input alone', () => {
    const rng = createRng(9);
    const items = [1, 2, 3, 4, 5, 6];
    const shuffled = rng.shuffle(items);
    expect(items).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...shuffled].sort()).toEqual(items);
    expect(items).toContain(rng.pick(items));
    expect(() => rng.pick([])).toThrow(RangeError);
  });

  it('weighted follows the weights', () => {
    const rng = createRng(11);
    const counts = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 3000; i += 1)
      counts[rng.weighted(['a', 'b', 'c'] as const, [1, 0, 3])] += 1;
    expect(counts.b).toBe(0);
    expect(counts.c).toBeGreaterThan(counts.a * 2);
    expect(() => rng.weighted(['a'], [0])).toThrow(RangeError);
    expect(() => rng.weighted(['a', 'b'], [1])).toThrow(RangeError);
  });
});
