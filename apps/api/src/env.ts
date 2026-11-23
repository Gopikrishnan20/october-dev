import { resolve } from 'node:path';
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional(),
  CREDENTIAL_ENCRYPTION_KEY: z.string().optional(),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('October Dev <no-reply@localhost>'),
  GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  /** Public URL of the API, used for OAuth redirect URIs. */
  API_PUBLIC_URL: z.string().url().optional(),
  /** Dev/test only: keys starting with "fake-" use a local echo provider. */
  OCTOBER_DEV_FAKE_PROVIDER: z.enum(['0', '1']).default('0'),
  /** inline: the API process also runs agent tasks; external: run `worker` separately. */
  WORKER_MODE: z.enum(['inline', 'external']).default('inline'),
  /** Where repository mirrors, task worktrees and sandbox scratch copies live. */
  DATA_DIR: z.string().default(resolve(process.cwd(), '.data')),
  /** Dev/test only: allow plain git remotes (file paths, local servers) instead of GitHub. */
  ALLOW_LOCAL_GIT_REMOTES: z.enum(['0', '1']).default('0'),
  GITHUB_APP_ID: z.string().optional(),
  /** PEM private key; literal "
" sequences are accepted for single-line env files. */
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  SANDBOX_ENABLED: z.enum(['0', '1']).default('1'),
  SANDBOX_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(600_000),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Treat empty strings from .env files as unset.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.OCTOBER_DEV_FAKE_PROVIDER === '1') {
    throw new Error('OCTOBER_DEV_FAKE_PROVIDER must not be enabled in production');
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.ALLOW_LOCAL_GIT_REMOTES === '1') {
    throw new Error('ALLOW_LOCAL_GIT_REMOTES must not be enabled in production');
  }
  const key = parsed.data.CREDENTIAL_ENCRYPTION_KEY;
  if (parsed.data.NODE_ENV === 'production' && !key) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY is required in production');
  }
  if (key && Buffer.from(key, 'base64').length !== 32) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be 32 random bytes, base64-encoded');
  }
  return parsed.data;
}
