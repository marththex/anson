import { inspect } from 'node:util';

const MASK = '[redacted]';

/**
 * Holds one secret string. Serializing, stringifying or inspecting it gives `[redacted]`; the
 * value comes out only through `reveal()`, so every use of it is visible in code review.
 */
export class SecretValue {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return MASK;
  }

  toString(): string {
    return MASK;
  }

  [Symbol.toPrimitive](): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}
