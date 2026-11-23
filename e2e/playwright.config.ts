import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

// Written by prepare.mjs: a fresh database for this run.
const runFile = join(import.meta.dirname, '.tmp', 'e2e.json');
const run = existsSync(runFile) ? (JSON.parse(readFileSync(runFile, 'utf8')) as { databaseUrl: string }) : null;

export const E2E = {
  apiPort: 4100,
  webPort: 3100,
  databaseUrl: run?.databaseUrl ?? 'postgresql://unset/run-pnpm-test-to-prepare',
  remote: join(import.meta.dirname, '.tmp', 'shop.git').replace(/\\/g, '/'),
};

const root = join(import.meta.dirname, '..');
const web = `http://localhost:${E2E.webPort}`;

// A dedicated stack: own ports, own database, own Redis namespace, production web build.
const apiEnv = {
  NODE_ENV: 'development',
  API_PORT: String(E2E.apiPort),
  WEB_ORIGIN: web,
  DATABASE_URL: E2E.databaseUrl,
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
  REDIS_PREFIX: 'e2e',
  CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  OCTOBER_DEV_FAKE_PROVIDER: '1',
  ALLOW_LOCAL_GIT_REMOTES: '1',
  DATA_DIR: join(import.meta.dirname, '.tmp', 'data'),
  AUTH_RATE_LIMIT_MAX: '1000',
  SANDBOX_ENABLED: '0',
};

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: web,
    // Uses the locally installed Chrome; no browser download.
    channel: process.env.E2E_BROWSER_CHANNEL ?? 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'pnpm --filter @october/api exec tsx src/server.ts',
      cwd: root,
      url: `http://localhost:${E2E.apiPort}/ready`,
      env: apiEnv,
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `pnpm --filter @october/web exec next build && pnpm --filter @october/web exec next start -p ${E2E.webPort}`,
      cwd: root,
      url: web,
      env: {
        NEXT_DIST_DIR: '.next-e2e',
        API_URL: `http://localhost:${E2E.apiPort}`,
        NEXT_PUBLIC_WS_URL: `ws://localhost:${E2E.apiPort}/ws`,
        NEXT_TELEMETRY_DISABLED: '1',
      },
      timeout: 300_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
