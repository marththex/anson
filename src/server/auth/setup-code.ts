import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

/** Crockford base32: digits and letters without I, L, O and U. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;

/** A fresh code `XXXX-XXXX` from the system CSPRNG (`crypto.randomInt`, no modulo bias). */
export function generateSetupCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Upper-case, drop hyphens and spaces, and read the Crockford look-alikes (O, I, L) as digits. */
function canonical(input: string): string {
  return input.toUpperCase().replace(/[-\s]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * The one setup code of this process. It lives in memory only (a restart makes a new one), is
 * compared in constant time, and is gone once `clear()` runs (when the admin exists). The code is
 * never exposed except to the startup print: there is no getter besides `reveal()`, which only
 * `main.ts` calls once.
 */
export interface SetupCode {
  /** True while a code can still be used. */
  readonly active: boolean;
  /** Constant-time check. False for anything that is not the live code, and always false once cleared. */
  matches(input: unknown): boolean;
  /** Forgets the code for good. */
  clear(): void;
  /** The code as printed (`XXXX-XXXX`), or undefined once cleared. For the startup line only. */
  reveal(): string | undefined;
  toJSON(): string;
}

/** Holds `code` (default: a fresh one). Pass `null` for an instance that needs no code. */
export function createSetupCode(code: string | null = generateSetupCode()): SetupCode {
  let current: string | null = code;
  let currentDigest: Buffer | null = code === null ? null : digest(canonical(code));
  return {
    get active() {
      return current !== null;
    },
    matches(input) {
      // Both sides are hashed to 32 bytes, so the compare takes the same time whatever the input.
      const candidate = digest(typeof input === 'string' ? canonical(input.slice(0, 64)) : '');
      const equal = currentDigest !== null && timingSafeEqual(candidate, currentDigest);
      return equal && typeof input === 'string';
    },
    clear() {
      current = null;
      currentDigest = null;
    },
    reveal() {
      return current ?? undefined;
    },
    toJSON() {
      return '[redacted]';
    },
  };
}
