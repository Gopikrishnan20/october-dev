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
  /**
   * Which proxies may set X-Forwarded-For. "false" (default) uses the socket address, so clients
   * can't spoof their IP to dodge rate limits. Behind a load balancer set a hop count ("1") or the
   * proxy addresses ("10.0.0.0/8,127.0.0.1").
   */
  TRUST_PROXY: z.string().default('false'),
  /** Per-IP limit per minute on sign-in, sign-up, resets and verification. */
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(10),
  /** Bearer token for GET /metrics. Unset = metrics endpoint disabled. */
  METRICS_TOKEN: z.string().min(16).optional(),
  /** Version number of CREDENTIAL_ENCRYPTION_KEY; bump when rotating. */
  CREDENTIAL_KEY_VERSION: z.coerce.number().int().min(1).default(1),
  /** Older keys still needed to decrypt during rotation: "1:<base64>,2:<base64>". */
  CREDENTIAL_PREVIOUS_KEYS: z.string().optional(),
  /** Namespace for the job queue and event channel, so environments can share one Redis safely. */
  REDIS_PREFIX: z.string().regex(/^[a-z0-9-]+$/).default('october'),
  /** Path shown to users for launching the October MCP server (built apps/mcp). */
  MCP_SERVER_PATH: z.string().default(resolve(process.cwd(), '../mcp/dist/index.js').split('\\').join('/')),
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
  for (const part of (parsed.data.CREDENTIAL_PREVIOUS_KEYS ?? '').split(',').filter(Boolean)) {
    const [v, k] = part.split(':');
    if (!v || !/^\d+$/.test(v) || !k || Buffer.from(k, 'base64').length !== 32) {
      throw new Error('CREDENTIAL_PREVIOUS_KEYS must look like "1:<32-byte base64>,2:<32-byte base64>"');
    }
  }
  if (key && Buffer.from(key, 'base64').length !== 32) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be 32 random bytes, base64-encoded');
  }
  return parsed.data;
}
