/**
 * Throwaway certificate authority and server certificate for tests, built with `node:crypto` only
 * (no openssl binary, which a Windows host may lack). Test infrastructure: keys exist only in
 * memory (or in a temp file a test writes), are never reused, and nothing here trusts anything
 * outside the test that asked for it.
 *
 * Node cannot create X.509 certificates, so the DER is assembled by hand: ECDSA P-256 keys,
 * `ecdsa-with-SHA256` signatures, a CA certificate and a leaf certificate for `localhost` and
 * `127.0.0.1` signed by it.
 */
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

const TAG = {
  integer: 0x02,
  bitString: 0x03,
  octetString: 0x04,
  oid: 0x06,
  utf8String: 0x0c,
  utcTime: 0x17,
  sequence: 0x30,
  set: 0x31,
  boolean: 0x01,
} as const;

function lengthBytes(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthBytes(body.length), body]);
}

/** A non-negative INTEGER in minimal DER form: no redundant leading zero, a 0x00 only when the top bit is set. */
export function derInteger(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const bytes = value.subarray(start);
  const first = bytes[0] ?? 0;
  return der(TAG.integer, first >= 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let n = part >> 7; n > 0; n >>= 7) chunk.unshift((n & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return der(TAG.oid, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0');
  const text = `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return der(TAG.utcTime, Buffer.from(text, 'ascii'));
}

const OID_COMMON_NAME = '2.5.4.3';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_KEY_USAGE = '2.5.29.15';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

function name(commonName: string): Buffer {
  return der(
    TAG.sequence,
    der(
      TAG.set,
      der(TAG.sequence, derOid(OID_COMMON_NAME), der(TAG.utf8String, Buffer.from(commonName))),
    ),
  );
}

function extension(oid: string, critical: boolean, value: Buffer): Buffer {
  return der(
    TAG.sequence,
    derOid(oid),
    ...(critical ? [der(TAG.boolean, Buffer.from([0xff]))] : []),
    der(TAG.octetString, value),
  );
}

/** keyUsage bit string: `bits` is the value of the first octet (digitalSignature 0x80, keyCertSign 0x04). */
function keyUsage(bits: number, unused: number): Buffer {
  return extension(OID_KEY_USAGE, true, der(TAG.bitString, Buffer.from([unused, bits])));
}

/** 16 random bytes with the first one in 0x40..0x7f: positive and never needing a leading zero. */
export function randomSerial(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] ?? 0) & 0x3f) | 0x40;
  return bytes;
}

interface CertificateParts {
  issuer: string;
  subject: string;
  subjectPublicKey: KeyObject;
  issuerPrivateKey: KeyObject;
  extensions: Buffer[];
  notBefore: Date;
  notAfter: Date;
}

function certificate(parts: CertificateParts): X509Certificate {
  const signatureAlgorithm = der(TAG.sequence, derOid(OID_ECDSA_SHA256));
  const tbs = der(
    TAG.sequence,
    der(0xa0, derInteger(Buffer.from([2]))),
    derInteger(randomSerial()),
    signatureAlgorithm,
    name(parts.issuer),
    der(TAG.sequence, derUtcTime(parts.notBefore), derUtcTime(parts.notAfter)),
    name(parts.subject),
    parts.subjectPublicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(TAG.sequence, ...parts.extensions)),
  );
  const signature = sign('sha256', tbs, parts.issuerPrivateKey);
  const full = der(
    TAG.sequence,
    tbs,
    signatureAlgorithm,
    der(TAG.bitString, Buffer.concat([Buffer.from([0]), signature])),
  );
  return new X509Certificate(full);
}

export interface TestPki {
  /** PEM of the CA certificate: what a client trusts (`ANSON_CA_BUNDLE`). */
  caCertPem: string;
  /** PEM leaf certificate for `localhost` / `127.0.0.1`, signed by the CA. */
  serverCertPem: string;
  /** PEM private key of the leaf, for `https.createServer`. */
  serverKeyPem: string;
}

/** A fresh CA and a leaf certificate valid for `localhost`, `127.0.0.1` and `::1`. */
export function createTestPki(): TestPki {
  const day = 24 * 60 * 60 * 1000;
  const notBefore = new Date(Date.now() - day);
  const notAfter = new Date(Date.now() + 30 * day);
  // A random name per CA: two CAs with one name in a trust store confuse the issuer lookup.
  const caName = `Anson Test CA ${randomBytes(4).toString('hex')}`;
  const ca = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const leaf = generateKeyPairSync('ec', { namedCurve: 'P-256' });

  const caCert = certificate({
    issuer: caName,
    subject: caName,
    subjectPublicKey: ca.publicKey,
    issuerPrivateKey: ca.privateKey,
    notBefore,
    notAfter,
    extensions: [
      extension(
        OID_BASIC_CONSTRAINTS,
        true,
        der(TAG.sequence, der(TAG.boolean, Buffer.from([0xff]))),
      ),
      keyUsage(0x04, 2),
    ],
  });

  const dnsName = (host: string): Buffer => der(0x82, Buffer.from(host, 'ascii'));
  const ipAddress = (bytes: number[]): Buffer => der(0x87, Buffer.from(bytes));
  const ipv6Loopback = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
  const leafCert = certificate({
    issuer: caName,
    subject: 'localhost',
    subjectPublicKey: leaf.publicKey,
    issuerPrivateKey: ca.privateKey,
    notBefore,
    notAfter,
    extensions: [
      extension(OID_BASIC_CONSTRAINTS, true, der(TAG.sequence)),
      keyUsage(0x80, 7),
      extension(OID_EXT_KEY_USAGE, false, der(TAG.sequence, derOid(OID_SERVER_AUTH))),
      extension(
        OID_SUBJECT_ALT_NAME,
        false,
        der(TAG.sequence, dnsName('localhost'), ipAddress([127, 0, 0, 1]), ipAddress(ipv6Loopback)),
      ),
    ],
  });

  // Make sure the pair really chains before a test relies on it.
  if (!leafCert.verify(ca.publicKey)) {
    throw new Error('test PKI: generated certificate does not chain to the generated CA');
  }

  return {
    caCertPem: caCert.toString(),
    serverCertPem: leafCert.toString(),
    serverKeyPem: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
