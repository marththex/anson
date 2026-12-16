import { randomBytes } from 'node:crypto';
import {
  ENCRYPTION_VERSION,
  IV_BYTES,
  KEY_BYTES,
  decodeEncryptionKey,
  decrypt,
  encrypt,
  generateEncryptionKey,
} from './crypto.js';

const key = randomBytes(KEY_BYTES);
const PLAINTEXT = 'sk-provider-SECRET-value ünïcode ✓';

function must<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error('expected ok result');
  return result.value;
}

describe('encrypt and decrypt', () => {
  it('round-trips text, including empty and unicode', () => {
    for (const text of [PLAINTEXT, '', 'a'.repeat(10_000)]) {
      const sealed = must(encrypt(text, key));
      expect(must(decrypt(sealed, key))).toBe(text);
    }
  });

  it('uses the format v1:<iv>:<ciphertext>:<tag> with a 12-byte IV', () => {
    const sealed = must(encrypt(PLAINTEXT, key));
    const parts = sealed.split(':');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe(ENCRYPTION_VERSION);
    expect(Buffer.from(parts[1] ?? '', 'base64')).toHaveLength(IV_BYTES);
    expect(Buffer.from(parts[3] ?? '', 'base64')).toHaveLength(16);
    expect(sealed).not.toContain(PLAINTEXT);
  });

  it('uses a different random nonce for every encryption', () => {
    const sealed = Array.from({ length: 500 }, () => must(encrypt(PLAINTEXT, key)));
    const ivs = new Set(sealed.map((s) => s.split(':')[1]));
    expect(ivs.size).toBe(sealed.length);
    expect(new Set(sealed).size).toBe(sealed.length);
  });

  it('fails with a Result error when the ciphertext, tag or IV is changed', () => {
    const [version, iv, ciphertext, tag] = must(encrypt(PLAINTEXT, key)).split(':') as [
      string,
      string,
      string,
      string,
    ];
    const flip = (b64: string): string => {
      const bytes = Buffer.from(b64, 'base64');
      bytes[0] = (bytes[0] ?? 0) ^ 0x01;
      return bytes.toString('base64');
    };
    const tampered = [
      [version, iv, flip(ciphertext), tag],
      [version, iv, ciphertext, flip(tag)],
      [version, flip(iv), ciphertext, tag],
    ].map((p) => p.join(':'));
    for (const payload of tampered) {
      const result = decrypt(payload, key);
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.error.code).toBe('internal');
    }
  });

  it('fails with the wrong key', () => {
    const sealed = must(encrypt(PLAINTEXT, key));
    expect(decrypt(sealed, randomBytes(KEY_BYTES)).ok).toBe(false);
  });

  it('fails on truncated, empty, extended and malformed input without throwing', () => {
    const sealed = must(encrypt(PLAINTEXT, key));
    const parts = sealed.split(':');
    const bad = [
      '',
      'v1',
      'v1:::',
      sealed.slice(0, sealed.length - 6),
      sealed.slice(0, sealed.lastIndexOf(':')),
      `${sealed}:extra`,
      `v2:${parts.slice(1).join(':')}`,
      `${parts[0]}:!!!:${parts[2]}:${parts[3]}`,
      `${parts[0]}:${parts[1]}:${parts[2]}:${Buffer.alloc(8).toString('base64')}`,
      `${parts[0]}:${Buffer.alloc(8).toString('base64')}:${parts[2]}:${parts[3]}`,
      'not an encrypted value at all',
    ];
    for (const payload of bad) {
      expect(() => decrypt(payload, key)).not.toThrow();
      expect(decrypt(payload, key).ok).toBe(false);
    }
  });

  it('rejects keys that are not 32 bytes as a Result error', () => {
    expect(encrypt(PLAINTEXT, Buffer.alloc(16)).ok).toBe(false);
    expect(decrypt('v1:a:b:c', Buffer.alloc(31)).ok).toBe(false);
  });

  it('never puts the key, the plaintext or the payload in an error', () => {
    const sealed = must(encrypt(PLAINTEXT, key));
    const wrong = randomBytes(KEY_BYTES);
    const results = [
      decrypt(sealed, wrong),
      decrypt(`${sealed}x`, key),
      encrypt(PLAINTEXT, Buffer.alloc(5)),
      decodeEncryptionKey(key.toString('base64').slice(0, 20)),
    ];
    for (const result of results) {
      expect(result.ok).toBe(false);
      const text = JSON.stringify(result);
      expect(text).not.toContain(PLAINTEXT);
      expect(text).not.toContain(key.toString('base64'));
      expect(text).not.toContain(wrong.toString('base64'));
      expect(text).not.toContain(sealed);
    }
  });
});

describe('decodeEncryptionKey and generateEncryptionKey', () => {
  it('accepts base64 and base64url for 32 bytes', () => {
    expect(must(decodeEncryptionKey(key.toString('base64'))).equals(key)).toBe(true);
    expect(must(decodeEncryptionKey(key.toString('base64url'))).equals(key)).toBe(true);
    expect(must(decodeEncryptionKey(` ${key.toString('base64')}\n`)).equals(key)).toBe(true);
  });

  it('rejects wrong lengths and non-base64 text', () => {
    for (const text of [
      '',
      'short',
      randomBytes(31).toString('base64'),
      randomBytes(33).toString('base64'),
      `${'*'.repeat(43)}=`,
    ]) {
      expect(decodeEncryptionKey(text).ok).toBe(false);
    }
  });

  it('generates distinct valid keys', () => {
    const a = generateEncryptionKey();
    const b = generateEncryptionKey();
    expect(a).not.toBe(b);
    expect(must(decodeEncryptionKey(a))).toHaveLength(KEY_BYTES);
  });
});
