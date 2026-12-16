import { clearRegisteredSecrets, redact, REDACTED } from '../security/redact.js';
import { createPool } from './pool.js';

afterEach(() => {
  clearRegisteredSecrets();
});

describe('createPool', () => {
  it('registers the URL password, raw and decoded, with the redaction registry', async () => {
    const pool = createPool('postgres://anson_app:p%40ss-W0rd%2Fx@localhost:1/anson');
    try {
      expect(redact('connect failed for p%40ss-W0rd%2Fx')).toBe(`connect failed for ${REDACTED}`);
      expect(redact('password p@ss-W0rd/x rejected')).toBe(`password ${REDACTED} rejected`);
    } finally {
      await pool.end();
    }
  });

  it('accepts a URL without a password and an unparseable URL without throwing', async () => {
    const pools = [createPool('postgres://localhost:1/anson'), createPool('not a url')];
    expect(redact('nothing to hide')).toBe('nothing to hide');
    await Promise.all(pools.map((p) => p.end()));
  });
});
