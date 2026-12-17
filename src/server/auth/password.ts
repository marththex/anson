import { hash, parseOptions, verify } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';
import { commandError, err, ok } from '../../shared/index.js';
import type { Result } from '../../shared/index.js';

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/** Argon2id with the design 6 parameters (OWASP minimum: 19 MiB, 2 passes, 1 lane). */
const ARGON2ID = 2 as Algorithm;
const MEMORY_COST = 19456;
const TIME_COST = 2;
const PARALLELISM = 1;

const HASH_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: MEMORY_COST,
  timeCost: TIME_COST,
  parallelism: PARALLELISM,
} as const;

/**
 * A valid hash (current parameters) of a random password nobody knows. Unknown users, the
 * Anson user and inactive users are verified against it, so every failed login costs one
 * Argon2id verification and the response time does not tell the cases apart.
 */
export const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$QgQbPL74eAxXICQKrwFGPg$kyRtOWYYYNlGIzL7Q0Qvd+Gyla0sfe+1rBRIKDw/CcM';

/** Checks the length rule only (10 to 128 characters, no composition rules). */
export function validatePassword(password: string): Result<string> {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    return err(
      commandError(
        'validation_failed',
        `The password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long.`,
        { fields: [{ path: 'password', message: 'Use 10 to 128 characters.' }] },
      ),
    );
  }
  return ok(password);
}

/** Hashes a password with Argon2id after the length check. The result is the encoded hash. */
export async function hashPassword(password: string): Promise<Result<string>> {
  const valid = validatePassword(password);
  if (!valid.ok) return valid;
  return ok(await hash(password, HASH_OPTIONS));
}

/** True when the password matches the encoded hash. A malformed hash is simply no match. */
export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(encodedHash, password);
  } catch {
    return false;
  }
}

/** True when a stored hash was made with other parameters than the current policy. */
export function needsRehash(encodedHash: string): boolean {
  try {
    const parsed = parseOptions(encodedHash);
    return (
      parsed.algorithm !== ARGON2ID ||
      parsed.memoryCost !== MEMORY_COST ||
      parsed.timeCost !== TIME_COST ||
      parsed.parallelism !== PARALLELISM
    );
  } catch {
    return true;
  }
}

/** The failed-login path for a user that cannot log in: same work as a wrong password. */
export async function verifyDummy(password: string): Promise<false> {
  await verifyPassword(DUMMY_PASSWORD_HASH, password);
  return false;
}
