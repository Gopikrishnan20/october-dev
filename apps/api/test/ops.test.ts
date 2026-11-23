import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTrustProxy } from '../src/app';
import { loadEnv } from '../src/env';
import { openApiKey, rotateCredentials, sealApiKey } from '../src/ai/credentials';
import { runMaintenance } from '../src/maintenance';
import { makeApp, signUp, uniqueEmail, type TestCtx } from './helpers';

const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('base64');
let root: string;
let ctx: TestCtx;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'october-ops-'));
  ctx = await makeApp({ CREDENTIAL_ENCRYPTION_KEY: K1, METRICS_TOKEN: 'metrics-token-1234567890', DATA_DIR: root });
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe('health, readiness and metrics', () => {
  it('serves liveness and readiness with dependency checks', async () => {
    expect((await ctx.app.inject({ url: '/health' })).json()).toEqual({ ok: true });
    const ready = await ctx.app.inject({ url: '/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ok: true, checks: { database: true, events: true } });
  });

  it('reports not-ready when a dependency is down', async () => {
    const original = ctx.app.deps.events.ping;
    ctx.app.deps.events.ping = async () => false;
    try {
      const r = await ctx.app.inject({ url: '/ready' });
      expect(r.statusCode).toBe(503);
      expect(r.json().checks.events).toBe(false);
    } finally {
      ctx.app.deps.events.ping = original;
    }
  });

  it('protects /metrics with a bearer token and exposes route-level histograms', async () => {
    expect((await ctx.app.inject({ url: '/metrics' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: '/metrics', headers: { authorization: 'Bearer wrong-token-000000000' } })).statusCode).toBe(401);
    await ctx.app.inject({ url: '/projects/abc' }); // 401, but still measured under its route template
    const ok = await ctx.app.inject({ url: '/metrics', headers: { authorization: 'Bearer metrics-token-1234567890' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('october_http_request_duration_seconds_bucket');
    expect(ok.body).toContain('route="/projects/:projectId"');
    expect(ok.body).not.toContain('route="/projects/abc"');

    const off = await makeApp({});
    try {
      expect((await off.app.inject({ url: '/metrics' })).statusCode).toBe(404);
    } finally {
      await off.app.close();
      await off.prisma.$disconnect();
    }
  });

  it('returns a request id on every response', async () => {
    const r = await ctx.app.inject({ url: '/health' });
    expect(r.headers['x-request-id']).toBeTruthy();
  });
});

describe('proxy trust and rate limiting', () => {
  it('parses TRUST_PROXY settings', () => {
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('10.0.0.0/8, 127.0.0.1')).toBe('10.0.0.0/8,127.0.0.1');
    const hops = parseTrustProxy('1') as (a: string, h: number) => boolean;
    expect([hops('x', 0), hops('x', 1)]).toEqual([true, false]);
  });

  it('ignores spoofed X-Forwarded-For by default, so attackers cannot dodge auth limits', async () => {
    const strict = await makeApp({}, { authRateLimitMax: 2 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await strict.app.inject({
          method: 'POST',
          url: '/auth/sign-in',
          payload: { email: 'a@b.test', password: 'nope' },
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
        });
        statuses.push(r.statusCode);
      }
      expect(statuses).toEqual([401, 401, 429]);
    } finally {
      await strict.app.close();
      await strict.prisma.$disconnect();
    }
  });

  it('honours X-Forwarded-For only from trusted proxies', async () => {
    const proxied = await makeApp({ TRUST_PROXY: '1' }, { authRateLimitMax: 2 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await proxied.app.inject({
          method: 'POST',
          url: '/auth/sign-in',
          payload: { email: 'a@b.test', password: 'nope' },
          headers: { 'x-forwarded-for': `198.51.100.${i}` },
        });
        statuses.push(r.statusCode);
      }
      expect(statuses).toEqual([401, 401, 401]); // three distinct client IPs
    } finally {
      await proxied.app.close();
      await proxied.prisma.$disconnect();
    }
  });
});

describe('production cookie', () => {
  it('uses a __Host- prefixed, Secure session cookie in production', async () => {
    const prod = await makeApp({ NODE_ENV: 'production', CREDENTIAL_ENCRYPTION_KEY: K1 });
    try {
      const r = await prod.app.inject({ method: 'POST', url: '/auth/sign-up', payload: { email: uniqueEmail('prod'), password: 'correct horse battery', name: 'P' } });
      expect(r.statusCode).toBe(201);
      const cookie = r.cookies.find((c) => c.name === '__Host-od_session');
      expect(cookie).toMatchObject({ secure: true, httpOnly: true, path: '/', sameSite: 'Lax' });
      expect(cookie?.domain).toBeUndefined();
    } finally {
      await prod.app.close();
      await prod.prisma.$disconnect();
    }
  });

  it('refuses dev-only switches in production', () => {
    const base = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x', CREDENTIAL_ENCRYPTION_KEY: K1 };
    expect(() => loadEnv({ ...base, ALLOW_LOCAL_GIT_REMOTES: '1' })).toThrow(/ALLOW_LOCAL_GIT_REMOTES/);
    expect(() => loadEnv({ ...base, OCTOBER_DEV_FAKE_PROVIDER: '1' })).toThrow(/OCTOBER_DEV_FAKE_PROVIDER/);
    expect(() => loadEnv({ ...base, CREDENTIAL_ENCRYPTION_KEY: undefined })).toThrow(/CREDENTIAL_ENCRYPTION_KEY/);
    expect(() => loadEnv({ ...base, CREDENTIAL_PREVIOUS_KEYS: 'nope' })).toThrow(/CREDENTIAL_PREVIOUS_KEYS/);
  });
});

describe('credential key rotation', () => {
  it('decrypts old rows during rotation, re-encrypts them, and reports unreadable ones', async () => {
    const u = await signUp(ctx.app, 'rotate');
    const v1 = { CREDENTIAL_ENCRYPTION_KEY: K1, CREDENTIAL_KEY_VERSION: 1, CREDENTIAL_PREVIOUS_KEYS: undefined };
    const ids: string[] = [];
    for (const secret of ['sk-one-1234567890', 'sk-two-1234567890']) {
      const id = `cred-${randomBytes(4).toString('hex')}`;
      const s = sealApiKey(v1, id, secret);
      await ctx.prisma.agentCredential.create({
        data: { id, userId: u.user.id, provider: 'anthropic', label: 'x', hint: 'x', ciphertext: new Uint8Array(s.ciphertext), iv: new Uint8Array(s.iv), authTag: new Uint8Array(s.authTag), keyVersion: s.keyVersion },
      });
      ids.push(id);
    }
    const v2 = { CREDENTIAL_ENCRYPTION_KEY: K2, CREDENTIAL_KEY_VERSION: 2, CREDENTIAL_PREVIOUS_KEYS: `1:${K1}` };
    // Mid-rotation: old rows still readable through the previous key.
    const row = await ctx.prisma.agentCredential.findUniqueOrThrow({ where: { id: ids[0]! } });
    expect(openApiKey(v2, row)).toBe('sk-one-1234567890');

    // Other test files share this database with rows under their own random keys, so only
    // assert about this test's rows.
    const res = await rotateCredentials(ctx.prisma, v2);
    expect(res.rotated).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect(res.failed).not.toContain(id);
    // After rotation the old key is no longer needed.
    const v2only = { ...v2, CREDENTIAL_PREVIOUS_KEYS: undefined };
    for (const [i, id] of ids.entries()) {
      const r = await ctx.prisma.agentCredential.findUniqueOrThrow({ where: { id } });
      expect(r.keyVersion).toBe(2);
      expect(openApiKey(v2only, r)).toBe(i === 0 ? 'sk-one-1234567890' : 'sk-two-1234567890');
    }
    // Running again is a no-op.
    expect((await rotateCredentials(ctx.prisma, v2)).rotated).toBe(0);

    // A row whose key is missing is reported, not silently dropped.
    const orphan = `cred-${randomBytes(4).toString('hex')}`;
    const s = sealApiKey({ CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'), CREDENTIAL_KEY_VERSION: 7, CREDENTIAL_PREVIOUS_KEYS: undefined }, orphan, 'x');
    await ctx.prisma.agentCredential.create({ data: { id: orphan, userId: u.user.id, provider: 'openai', label: 'o', hint: 'o', ciphertext: new Uint8Array(s.ciphertext), iv: new Uint8Array(s.iv), authTag: new Uint8Array(s.authTag), keyVersion: 7 } });
    expect((await rotateCredentials(ctx.prisma, v2)).failed).toContain(orphan);
    await ctx.prisma.agentCredential.delete({ where: { id: orphan } });
  });
});

describe('maintenance', () => {
  it('removes expired sessions, lapsed invitations, orphaned worktrees and stale scratch dirs', async () => {
    const u = await signUp(ctx.app, 'janitor');
    const expired = await ctx.prisma.session.create({ data: { tokenHash: randomBytes(16).toString('hex'), csrfToken: 'x', userId: u.user.id, expiresAt: new Date(Date.now() - 1000) } });
    const orgId = (await u.c.get('/orgs')).body.organizations[0].id;
    const projectId = (await u.c.post('/projects', { organizationId: orgId, name: 'J', slug: 'janitor' })).body.project.id;
    const inv = await ctx.prisma.invitation.create({ data: { projectId, email: 'late@example.test', role: 'VIEWER', tokenHash: randomBytes(16).toString('hex'), expiresAt: new Date(Date.now() - 1000) } });

    const orphanWt = join(root, 'worktrees', 'deleted-task-id');
    mkdirSync(orphanWt, { recursive: true });
    const oldScratch = join(root, 'sandbox', 'old-job');
    const freshScratch = join(root, 'sandbox', 'running-job');
    mkdirSync(oldScratch, { recursive: true });
    mkdirSync(freshScratch, { recursive: true });
    const threeHoursAgo = new Date(Date.now() - 3 * 3600_000);
    utimesSync(oldScratch, threeHoursAgo, threeHoursAgo);

    const report = await runMaintenance(ctx.app.engine.deps, ctx.app.engine.code);
    expect(report.sessions).toBeGreaterThanOrEqual(1);
    expect(report.invitations).toBeGreaterThanOrEqual(1);
    expect(report).toMatchObject({ worktrees: 1, scratch: 1 });
    expect(await ctx.prisma.session.findUnique({ where: { id: expired.id } })).toBeNull();
    expect((await ctx.prisma.invitation.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe('EXPIRED');
    expect(existsSync(orphanWt)).toBe(false);
    expect(existsSync(oldScratch)).toBe(false);
    expect(existsSync(freshScratch)).toBe(true);
    // The live session of the signed-in user survives.
    expect((await u.c.get('/auth/session')).status).toBe(200);
  });
});
