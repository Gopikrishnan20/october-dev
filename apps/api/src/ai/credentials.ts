import type { AgentCredential, PrismaClient } from '@prisma/client';
import type { CredentialDto } from '@october/shared';
import type { Env } from '../env';
import { open, seal } from '../lib/crypto';
import { HttpError, notFound } from '../lib/errors';

export const KEY_VERSION = 1;

function key(env: Env): string {
  if (!env.CREDENTIAL_ENCRYPTION_KEY) {
    throw new HttpError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Credential storage is disabled: CREDENTIAL_ENCRYPTION_KEY is not set on the server');
  }
  return env.CREDENTIAL_ENCRYPTION_KEY;
}

export function assertEncryptionConfigured(env: Env) {
  key(env);
}

/** The credential id is bound as AAD, so a ciphertext copied onto another row fails to decrypt. */
export function sealApiKey(env: Env, credentialId: string, apiKey: string) {
  return seal(apiKey, key(env), `credential:${credentialId}:v${KEY_VERSION}`);
}

export function openApiKey(env: Env, row: Pick<AgentCredential, 'id' | 'ciphertext' | 'iv' | 'authTag' | 'keyVersion'>): string {
  try {
    return open(
      { ciphertext: Buffer.from(row.ciphertext), iv: Buffer.from(row.iv), authTag: Buffer.from(row.authTag) },
      key(env),
      `credential:${row.id}:v${row.keyVersion}`,
    );
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // Wrong key or tampered row. Never include details that could help an attacker.
    throw new HttpError(500, 'CREDENTIAL_UNREADABLE', 'This credential could not be decrypted. Remove it and add the key again.');
  }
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
