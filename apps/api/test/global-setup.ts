import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';

const BASE = process.env.TEST_DATABASE_BASE_URL ?? 'postgresql://october:october@localhost:5432';
export const TEST_DB_URL = `${BASE}/october_test?schema=public`;

export default async function setup() {
  const admin = new PrismaClient({ datasourceUrl: `${BASE}/october?schema=public` });
  try {
    const exists = await admin.$queryRaw<unknown[]>`SELECT 1 FROM pg_database WHERE datname = 'october_test'`;
    if (exists.length === 0) await admin.$executeRawUnsafe('CREATE DATABASE october_test');
  } finally {
    await admin.$disconnect();
  }
  execSync('pnpm exec prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: TEST_DB_URL },
    stdio: 'pipe',
  });
  const db = new PrismaClient({ datasourceUrl: TEST_DB_URL });
  try {
    const tables = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    if (tables.length) {
      await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
    }
  } finally {
    await db.$disconnect();
  }
  process.env.DATABASE_URL = TEST_DB_URL;
}
