/**
 * Re-encrypt stored provider credentials with the current CREDENTIAL_ENCRYPTION_KEY.
 *
 *   1. Set CREDENTIAL_PREVIOUS_KEYS="<oldVersion>:<oldKey>" and the new key + CREDENTIAL_KEY_VERSION.
 *   2. Deploy (new writes use the new key; old rows still decrypt).
 *   3. Run: pnpm --filter @october/api rotate-credentials
 *   4. When it reports 0 failures, remove the old key from CREDENTIAL_PREVIOUS_KEYS.
 */
import { PrismaClient } from '@prisma/client';
import { loadEnv } from '../env';
import { rotateCredentials } from '../ai/credentials';

const env = loadEnv();
const prisma = new PrismaClient();
try {
  const { rotated, failed } = await rotateCredentials(prisma, env);
  console.log(`Rotated ${rotated} credential(s) to key version ${env.CREDENTIAL_KEY_VERSION}.`);
  if (failed.length) {
    console.error(`${failed.length} credential(s) could not be decrypted with any configured key: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}
