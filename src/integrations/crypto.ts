import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Application-level encryption for `Integration.credentials` at rest. The database only ever
 * sees an opaque base64 envelope; the plaintext (a WordPress application password) never
 * reaches disk or logs.
 *
 * Envelope format: base64 of a JSON object `{ v: 1, iv, ct, tag }` where `iv` and `tag` are
 * hex. AES-256-GCM gives us authenticated encryption — a tampered ciphertext fails to
 * decrypt instead of silently returning bytes.
 *
 * The key comes from the `CREDENTIALS_ENCRYPTION_KEY` env var: 32 raw bytes, hex-encoded
 * (64 hex chars). Losing the key makes every stored secret unrecoverable by design.
 */

const VERSION = 1;

export function encryptCredentials(
  credentials: Record<string, unknown>,
  rawKey: string,
): string {
  const key = decodeKey(rawKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.from(
    JSON.stringify({ v: VERSION, iv: iv.toString('hex'), ct: ct.toString('base64'), tag: tag.toString('hex') }),
    'utf8',
  ).toString('base64');
}

export function decryptCredentials(envelope: string, rawKey: string): Record<string, unknown> {
  const key = decodeKey(rawKey);
  const parsed = JSON.parse(Buffer.from(envelope, 'base64').toString('utf8')) as {
    v: number;
    iv: string;
    ct: string;
    tag: string;
  };
  if (parsed.v !== VERSION) {
    throw new Error(`unsupported_credentials_envelope_version: ${parsed.v as number}`);
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'hex'));
  const pt = Buffer.concat([decipher.update(Buffer.from(parsed.ct, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8')) as Record<string, unknown>;
}

function decodeKey(rawKey: string): Buffer {
  const key = Buffer.from(rawKey, 'hex');
  if (key.length !== 32) {
    throw new Error('credentials_encryption_key_invalid: CREDENTIALS_ENCRYPTION_KEY must be 32 hex-encoded bytes');
  }
  return key;
}
