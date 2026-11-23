import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashPassword, maskSecret, open, seal, verifyPassword } from '../src/lib/crypto';

const KEY = randomBytes(32).toString('base64');

describe('credential encryption (AES-256-GCM)', () => {
  it('round-trips', () => {
    const s = seal('sk-ant-secret-1234', KEY, 'cred_1');
    expect(s.ciphertext.toString('utf8')).not.toContain('secret');
    expect(open(s, KEY, 'cred_1')).toBe('sk-ant-secret-1234');
  });
  it('fails on tampering, wrong key, or swapped record (AAD)', () => {
    const s = seal('sk-live', KEY, 'cred_1');
    expect(() => open(s, KEY, 'cred_2')).toThrow();
    expect(() => open(s, randomBytes(32).toString('base64'), 'cred_1')).toThrow();
    const tampered = { ...s, ciphertext: Buffer.from(s.ciphertext) };
    tampered.ciphertext[0] = tampered.ciphertext[0]! ^ 1;
    expect(() => open(tampered, KEY, 'cred_1')).toThrow();
  });
  it('rejects malformed keys', () => {
    expect(() => seal('x', 'short', 'a')).toThrow(/32 bytes/);
  });
  it('masks secrets', () => {
    expect(maskSecret('sk-abcdefgh1234')).toBe('sk-…1234');
  });
});

describe('password hashing', () => {
  it('verifies argon2id hashes', async () => {
    const h = await hashPassword('correct horse');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'correct horse')).toBe(true);
    expect(await verifyPassword(h, 'wrong')).toBe(false);
    expect(await verifyPassword('garbage', 'x')).toBe(false);
  });
});
