import { X509Certificate } from 'node:crypto';
import { createTestPki, derInteger, randomSerial } from './test-pki';

describe('test PKI', () => {
  it('encodes integers in minimal DER form', () => {
    const encode = (...bytes: number[]): number[] => [...derInteger(Buffer.from(bytes))];
    expect(encode(0x7f)).toEqual([0x02, 1, 0x7f]);
    expect(encode(0x80)).toEqual([0x02, 2, 0x00, 0x80]);
    expect(encode(0x00, 0x7f)).toEqual([0x02, 1, 0x7f]);
    expect(encode(0x00, 0x00, 0x90, 0x01)).toEqual([0x02, 3, 0x00, 0x90, 0x01]);
    expect(encode(0x00)).toEqual([0x02, 1, 0x00]);
  });

  it('draws serials that are positive and need no padding', () => {
    for (let i = 0; i < 5000; i++) {
      const first = randomSerial()[0] ?? 0;
      expect(first).toBeGreaterThanOrEqual(0x40);
      expect(first).toBeLessThan(0x80);
    }
  });

  it('builds certificates that always parse and chain, over many runs', () => {
    for (let i = 0; i < 200; i++) {
      const pki = createTestPki();
      const ca = new X509Certificate(pki.caCertPem);
      const leaf = new X509Certificate(pki.serverCertPem);
      expect(leaf.verify(ca.publicKey)).toBe(true);
      expect(leaf.issuer).toBe(ca.subject);
    }
  });

  it('is valid from a day ago, so a skewed clock still accepts it', () => {
    const leaf = new X509Certificate(createTestPki().serverCertPem);
    const now = Date.now();
    expect(Date.parse(leaf.validFrom)).toBeLessThan(now - 23 * 3600 * 1000);
    expect(Date.parse(leaf.validTo)).toBeGreaterThan(now + 20 * 24 * 3600 * 1000);
  });
});
