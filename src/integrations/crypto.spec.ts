import { describe, expect, it } from 'vitest';
import { decryptCredentials, encryptCredentials } from './crypto.js';

// 32 raw bytes hex-encoded, as the env var will carry it.
const KEY = Buffer.alloc(32, 7).toString('hex');

describe('credentials encryption (credentials at rest, S1)', () => {
  it('round-trips a credentials payload', () => {
    const credentials = { mode: 'app-password', username: 'oli', appPassword: 'wp-secret-123' };
    const encrypted = encryptCredentials(credentials, KEY);
    expect(encrypted).not.toContain('wp-secret-123');
    expect(decryptCredentials(encrypted, KEY)).toEqual(credentials);
  });

  it('produces a different ciphertext every time (random IV)', () => {
    const credentials = { mode: 'app-password', username: 'oli', appPassword: 'same' };
    const a = encryptCredentials(credentials, KEY);
    const b = encryptCredentials(credentials, KEY);
    expect(a).not.toBe(b);
    expect(decryptCredentials(b, KEY)).toEqual(credentials);
  });

  it('fails authentication when the ciphertext was tampered with', () => {
    const encrypted = encryptCredentials({ mode: 'app-password' }, KEY);
    const raw = JSON.parse(Buffer.from(encrypted, 'base64').toString('binary'));
    raw.ct = Buffer.from('garbage').toString('binary');
    const tampered = Buffer.from(JSON.stringify(raw), 'binary').toString('base64');
    expect(() => decryptCredentials(tampered, KEY)).toThrow();
  });

  it('rejects a key of the wrong size', () => {
    expect(() => encryptCredentials({}, 'deadbeef')).toThrow();
    expect(() => decryptCredentials('AAAA', 'deadbeef')).toThrow();
  });
});
