import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { commandError, err, ok, type CommandError, type Result } from '../../shared/index.js';

/** Version slot of the stored format; a future key rotation adds `v2` and keeps `v1` readable. */
export const ENCRYPTION_VERSION = 'v1';
export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

const ALGORITHM = 'aes-256-gcm';
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;

// Fixed texts only: errors here must never quote the key, the plaintext or the payload.
const BAD_KEY = 'Encryption key must be 32 bytes.';
const BAD_PAYLOAD = 'Encrypted value is malformed or could not be authenticated.';

function failure(message: string): CommandError {
  return commandError('internal', message);
}

/** Decodes a base64 or base64url string to exactly `KEY_BYTES` bytes. Never echoes the input. */
export function decodeEncryptionKey(encoded: string): Result<Buffer> {
  const trimmed = encoded.trim();
  const encoding = BASE64.test(trimmed) ? 'base64' : BASE64URL.test(trimmed) ? 'base64url' : null;
  if (encoding === null) return err(failure(BAD_KEY));
  const key = Buffer.from(trimmed, encoding);
  return key.length === KEY_BYTES ? ok(key) : err(failure(BAD_KEY));
}

/** A fresh random key, base64 encoded (the form stored in `secrets.json`). */
export function generateEncryptionKey(): string {
  return randomBytes(KEY_BYTES).toString('base64');
}

/** Encrypts to `v1:<iv>:<ciphertext>:<tag>` (base64 parts) with a new random 96-bit IV. */
export function encrypt(plaintext: string, key: Uint8Array): Result<string> {
  if (key.length !== KEY_BYTES) return err(failure(BAD_KEY));
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ok(
    [
      ENCRYPTION_VERSION,
      iv.toString('base64'),
      ciphertext.toString('base64'),
      tag.toString('base64'),
    ].join(':'),
  );
}

/**
 * Decrypts a value from `encrypt`. Unknown version, malformed parts, a wrong key and any change to
 * the IV, ciphertext or tag all return the same error; nothing is thrown for bad input.
 */
export function decrypt(payload: string, key: Uint8Array): Result<string> {
  if (key.length !== KEY_BYTES) return err(failure(BAD_KEY));
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_VERSION) return err(failure(BAD_PAYLOAD));
  const [, ivText, ciphertextText, tagText] = parts as [string, string, string, string];
  if (![ivText, ciphertextText, tagText].every((p) => BASE64.test(p))) {
    return err(failure(BAD_PAYLOAD));
  }
  const iv = Buffer.from(ivText, 'base64');
  const ciphertext = Buffer.from(ciphertextText, 'base64');
  const tag = Buffer.from(tagText, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return err(failure(BAD_PAYLOAD));
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return ok(plaintext.toString('utf8'));
  } catch {
    // Authentication failure. The Node error text is dropped on purpose.
    return err(failure(BAD_PAYLOAD));
  }
}
