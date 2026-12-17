import { hash } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  needsRehash,
  validatePassword,
  verifyDummy,
  verifyPassword,
} from './password.js';

describe('validatePassword', () => {
  it('accepts 10 to 128 characters and nothing else', () => {
    expect(validatePassword('a'.repeat(10)).ok).toBe(true);
    expect(validatePassword('a'.repeat(128)).ok).toBe(true);
    for (const bad of ['', 'a'.repeat(9), 'a'.repeat(129)]) {
      const result = validatePassword(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
        expect(result.error.fields?.[0]?.path).toBe('password');
        expect(JSON.stringify(result.error)).not.toContain(bad || 'never');
      }
    }
  });

  it('counts characters, not UTF-16 units', () => {
    expect(validatePassword('😀'.repeat(10)).ok).toBe(true);
    expect(validatePassword('😀'.repeat(9)).ok).toBe(false);
  });
});

describe('hashPassword and verifyPassword', () => {
  it('writes an Argon2id hash with the design parameters that verifies', async () => {
    const result = await hashPassword('correct horse battery');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(result.value).not.toContain('correct horse');
    expect(await verifyPassword(result.value, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(result.value, 'correct horse batterz')).toBe(false);
    expect(needsRehash(result.value)).toBe(false);
  });

  it('salts every hash', async () => {
    const a = await hashPassword('same password here');
    const b = await hashPassword('same password here');
    expect(a.ok && b.ok && a.value !== b.value).toBe(true);
  });

  it('refuses a password outside the length rule', async () => {
    const result = await hashPassword('short');
    expect(result.ok).toBe(false);
  });

  it('treats a malformed hash as no match', async () => {
    expect(await verifyPassword('not a hash', 'whatever password')).toBe(false);
  });
});

describe('needsRehash', () => {
  it('flags weaker parameters, another algorithm and garbage', async () => {
    const weak = await hash('some password value', {
      algorithm: 2 as Algorithm,
      memoryCost: 8192,
      timeCost: 1,
      parallelism: 1,
    });
    expect(needsRehash(weak)).toBe(true);
    const argon2i = await hash('some password value', { algorithm: 1 as Algorithm });
    expect(needsRehash(argon2i)).toBe(true);
    expect(needsRehash('garbage')).toBe(true);
  });
});

describe('the dummy hash', () => {
  it('is a current-parameter hash, so it costs the same as a real one', async () => {
    expect(needsRehash(DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await verifyDummy('anything at all')).toBe(false);
  });
});
