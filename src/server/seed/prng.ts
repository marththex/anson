/** Seeded random numbers for the demo data generator. Same seed, same sequence, on every host. */

export interface Rng {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [min, max], both included. */
  int(min: number, max: number): number;
  /** True with probability `p`. */
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  /** A new array in random order (Fisher-Yates); the input is left alone. */
  shuffle<T>(items: readonly T[]): T[];
  /** One of `items`, with probability proportional to its weight. */
  weighted<T>(items: readonly T[], weights: readonly number[]): T;
}

/** mulberry32: a small 32-bit generator with good spread. Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a, 32 bits: turns any text into a seed. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A whole number (also negative) is used as is, modulo 2^32; any other text is hashed. */
export function seedFromInput(value: string | number): number {
  if (typeof value === 'number') return Math.trunc(value) >>> 0;
  const trimmed = value.trim();
  if (/^-?\d{1,15}$/.test(trimmed)) return Number(trimmed) >>> 0;
  return hashSeed(trimmed);
}

export function createRng(seed: string | number): Rng {
  const raw = mulberry32(seedFromInput(seed));
  const rng: Rng = {
    next: raw,
    int(min, max) {
      if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
        throw new RangeError('rng.int needs integers with max >= min');
      }
      return min + Math.floor(raw() * (max - min + 1));
    },
    chance: (p) => raw() < p,
    pick(items) {
      if (items.length === 0) throw new RangeError('rng.pick needs a non-empty list');
      return items[Math.floor(raw() * items.length)] as (typeof items)[number];
    },
    shuffle(items) {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(raw() * (i + 1));
        [out[i], out[j]] = [out[j] as (typeof out)[number], out[i] as (typeof out)[number]];
      }
      return out;
    },
    weighted(items, weights) {
      if (items.length === 0 || items.length !== weights.length) {
        throw new RangeError('rng.weighted needs one weight per item');
      }
      const total = weights.reduce((a, b) => a + b, 0);
      if (!(total > 0)) throw new RangeError('rng.weighted needs a positive total weight');
      let x = raw() * total;
      for (const [i, w] of weights.entries()) {
        x -= w;
        if (x < 0) return items[i] as (typeof items)[number];
      }
      return items[items.length - 1] as (typeof items)[number];
    },
  };
  return rng;
}
