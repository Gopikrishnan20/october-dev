import type { AgentCredential, PrismaClient } from '@prisma/client';
import type { CredentialDto } from '@october/shared';
import type { Env } from '../env';
import { open, seal } from '../lib/crypto';
import { HttpError, notFound } from '../lib/errors';

type KeyEnv = Pick<Env, 'CREDENTIAL_ENCRYPTION_KEY' | 'CREDENTIAL_KEY_VERSION' | 'CREDENTIAL_PREVIOUS_KEYS'>;

function current(env: KeyEnv): { version: number; key: string } {
  if (!env.CREDENTIAL_ENCRYPTION_KEY) {
    throw new HttpError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Credential storage is disabled: CREDENTIAL_ENCRYPTION_KEY is not set on the server');
  }
  return { version: env.CREDENTIAL_KEY_VERSION, key: env.CREDENTIAL_ENCRYPTION_KEY };
}

/** Current key plus older keys kept only for decrypting rows not yet rotated. */
function keyring(env: KeyEnv): Map<number, string> {
  const ring = new Map<number, string>();
  for (const part of (env.CREDENTIAL_PREVIOUS_KEYS ?? '').split(',').filter(Boolean)) {
    const [v, k] = part.split(':');
    ring.set(Number(v), k!);
  }
  const cur = current(env);
  ring.set(cur.version, cur.key);
  return ring;
}

export function assertEncryptionConfigured(env: KeyEnv) {
  current(env);
}

const aad = (id: string, version: number) => `credential:${id}:v${version}`;

/**
 * AES-256-GCM with the current key. The credential id and key version are bound as
 * AAD, so a ciphertext copied onto another row (or relabelled) fails to decrypt.
 */
export function sealApiKey(env: KeyEnv, credentialId: string, apiKey: string) {
  const { version, key } = current(env);
  return { ...seal(apiKey, key, aad(credentialId, version)), keyVersion: version };
}

export function openApiKey(env: KeyEnv, row: Pick<AgentCredential, 'id' | 'ciphertext' | 'iv' | 'authTag' | 'keyVersion'>): string {
  try {
    const key = keyring(env).get(row.keyVersion);
    if (!key) throw new Error('unknown key version');
    return open({ ciphertext: Buffer.from(row.ciphertext), iv: Buffer.from(row.iv), authTag: Buffer.from(row.authTag) }, key, aad(row.id, row.keyVersion));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // Wrong key or tampered row. Never include details that could help an attacker.
    throw new HttpError(500, 'CREDENTIAL_UNREADABLE', 'This credential could not be decrypted. Remove it and add the key again.');
  }
}

/**
 * Re-encrypts every credential not on the current key version. Safe to run repeatedly;
 * each row is updated only if it still has the version that was read (no lost updates).
 */
export async function rotateCredentials(prisma: PrismaClient, env: KeyEnv): Promise<{ rotated: number; failed: string[] }> {
  const { version } = current(env);
  const rows = await prisma.agentCredential.findMany({ where: { keyVersion: { not: version } } });
  let rotated = 0;
  const failed: string[] = [];
  for (const row of rows) {
    try {
      const plain = openApiKey(env, row);
      const s = sealApiKey(env, row.id, plain);
      const res = await prisma.agentCredential.updateMany({
        where: { id: row.id, keyVersion: row.keyVersion },
        data: { ciphertext: new Uint8Array(s.ciphertext), iv: new Uint8Array(s.iv), authTag: new Uint8Array(s.authTag), keyVersion: s.keyVersion },
      });
      rotated += res.count;
    } catch {
      failed.push(row.id);
    }
  }
  return { rotated, failed };
}

/** Loads a credential only if it belongs to `userId` (404 otherwise — ids don't leak). */
export async function loadOwnCredential(prisma: PrismaClient, userId: string, credentialId: string) {
  const row = await prisma.agentCredential.findFirst({ where: { id: credentialId, userId } });
  if (!row) throw notFound('Credential');
  return row;
}

export function toCredentialDto(c: AgentCredential): CredentialDto {
  return {
    id: c.id,
    provider: c.provider,
    label: c.label,
    hint: c.hint,
    lastValidatedAt: c.lastValidatedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
  };
}
