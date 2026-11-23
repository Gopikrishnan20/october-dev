import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, makeApp, signUp, tokenFromMail, uniqueEmail, type TestCtx } from './helpers';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await makeApp();
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
});

describe('sign-up / sign-in', () => {
  it('creates an account, a personal workspace and a session', async () => {
    const { c, email } = await signUp(ctx.app, 'ada');
    const s = await c.get('/auth/session');
    expect(s.status).toBe(200);
    expect(s.body.user.email).toBe(email);
    expect(s.body.user.emailVerified).toBe(false);
    const orgs = await c.get('/orgs');
    expect(orgs.body.organizations).toHaveLength(1);
    expect(orgs.body.organizations[0].role).toBe('OWNER');
    // The password hash is never returned.
    expect(JSON.stringify(s.body)).not.toContain('argon2');
  });

  it('rejects duplicate emails and weak passwords', async () => {
    const { email } = await signUp(ctx.app, 'dup');
    const c = new Client(ctx.app);
    expect((await c.post('/auth/sign-up', { email, password: 'another password', name: 'x' })).status).toBe(409);
    const weak = await c.post('/auth/sign-up', { email: uniqueEmail('weak'), password: 'short', name: 'x' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('signs in with the right password only, with a generic error', async () => {
    const { email, password } = await signUp(ctx.app, 'bob');
    const c = new Client(ctx.app);
    const bad = await c.post('/auth/sign-in', { email, password: 'wrong password!' });
    expect(bad.status).toBe(401);
    const unknown = await c.post('/auth/sign-in', { email: uniqueEmail('ghost'), password: 'whatever pw' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe(bad.body.error.message);
    const ok = await c.post('/auth/sign-in', { email: email.toUpperCase(), password });
    expect(ok.status).toBe(200);
    expect((await c.get('/auth/session')).status).toBe(200);
  });

  it('signs out and invalidates the session server-side', async () => {
    const { c } = await signUp(ctx.app, 'out');
    const cookie = c.cookie;
    expect((await c.post('/auth/sign-out')).status).toBe(204);
    const replay = new Client(ctx.app);
    replay.cookie = cookie;
    expect((await replay.get('/auth/session')).status).toBe(401);
  });

  it('requires authentication for protected routes', async () => {
    const c = new Client(ctx.app);
    expect((await c.get('/projects')).status).toBe(401);
    expect((await c.get('/auth/session')).status).toBe(401);
  });
});

describe('CSRF and origin protection', () => {
  it('rejects authenticated mutations without the CSRF header', async () => {
    const { c } = await signUp(ctx.app, 'csrf');
    const csrf = c.csrf;
    c.csrf = '';
    expect((await c.patch('/me', { name: 'Hacked' })).status).toBe(403);
    c.csrf = 'not-the-token';
    expect((await c.patch('/me', { name: 'Hacked' })).status).toBe(403);
    c.csrf = csrf;
    expect((await c.patch('/me', { name: 'Legit' })).status).toBe(200);
  });

  it('rejects cross-origin mutations', async () => {
    const c = new Client(ctx.app);
    const res = await c.post('/auth/sign-in', { email: 'a@b.co', password: 'x' }, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });
});

describe('email verification', () => {
  it('verifies with a single-use token', async () => {
    const { c, email } = await signUp(ctx.app, 'verify');
    const token = tokenFromMail(ctx.mailer, email);
    expect((await c.post('/auth/verify-email', { token })).body.user.emailVerified).toBe(true);
    expect((await c.post('/auth/verify-email', { token })).status).toBe(400);
  });

  it('rejects garbage tokens', async () => {
    const c = new Client(ctx.app);
    expect((await c.post('/auth/verify-email', { token: 'x'.repeat(43) })).status).toBe(400);
  });
});

describe('password reset', () => {
  it('does not reveal whether an account exists', async () => {
    const c = new Client(ctx.app);
    const before = ctx.mailer.sent.length;
    expect((await c.post('/auth/password-reset/request', { email: uniqueEmail('nobody') })).status).toBe(202);
    expect(ctx.mailer.sent.length).toBe(before);
  });

  it('resets the password and revokes existing sessions', async () => {
    const { c, email } = await signUp(ctx.app, 'reset');
    const anon = new Client(ctx.app);
    await anon.post('/auth/password-reset/request', { email });
    const token = tokenFromMail(ctx.mailer, email);
    const res = await anon.post('/auth/password-reset/confirm', { token, password: 'brand new password' });
    expect(res.status).toBe(200);
    expect((await c.get('/auth/session')).status).toBe(401);
    expect((await anon.post('/auth/sign-in', { email, password: 'brand new password' })).status).toBe(200);
    expect((await anon.post('/auth/password-reset/confirm', { token, password: 'again new password' })).status).toBe(400);
  });

  it('change-password requires the current password and signs out other sessions', async () => {
    const { c, email, password } = await signUp(ctx.app, 'chpw');
    const other = new Client(ctx.app);
    await other.post('/auth/sign-in', { email, password });
    expect((await c.post('/me/password', { currentPassword: 'nope nope', newPassword: 'next password 1' })).status).toBe(401);
    expect((await c.post('/me/password', { currentPassword: password, newPassword: 'next password 1' })).status).toBe(200);
    expect((await c.get('/auth/session')).status).toBe(200);
    expect((await other.get('/auth/session')).status).toBe(401);
  });
});

describe('account deletion', () => {
  it('requires the password and removes the user', async () => {
    const { c, email, password } = await signUp(ctx.app, 'del');
    expect((await c.del('/me', { password: 'wrong one!!' })).status).toBe(401);
    expect((await c.del('/me', { password })).status).toBe(204);
    expect(await ctx.prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});

describe('rate limiting', () => {
  it('limits repeated sign-in attempts', async () => {
    const limited = await makeApp({}, { authRateLimitMax: 3 });
    try {
      const c = new Client(limited.app);
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await c.post('/auth/sign-in', { email: 'x@y.co', password: 'nope' })).status);
      expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
      expect(statuses[3]).toBe(429);
    } finally {
      await limited.app.close();
      await limited.prisma.$disconnect();
    }
  });
});

describe('OAuth (GitHub, provider HTTP mocked)', () => {
  const fakeFetch = (async (url: string | URL) => {
    const u = String(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
    if (u.includes('access_token')) return json({ access_token: 'gho_test' });
    if (u.endsWith('/user')) return json({ id: 4242, login: 'octo', name: 'Octo Cat', avatar_url: null });
    if (u.endsWith('/user/emails')) return json([{ email: 'octo@example.test', primary: true, verified: true }]);
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;

  it('hides providers that are not configured', async () => {
    const c = new Client(ctx.app);
    expect((await c.get('/auth/oauth/github/start')).status).toBe(404);
  });

  it('creates a verified user on callback with a valid state', async () => {
    const o = await makeApp({ GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret' }, { fetch: fakeFetch });
    try {
      const start = await o.app.inject({ method: 'GET', url: '/auth/oauth/github/start' });
      expect(start.statusCode).toBe(302);
      const state = start.cookies.find((c) => c.name === 'od_oauth_state')!.value;
      expect(new URL(start.headers.location as string).searchParams.get('state')).toBe(state);

      const bad = await o.app.inject({
        method: 'GET',
        url: `/auth/oauth/github/callback?code=abc&state=wrong`,
        cookies: { od_oauth_state: state },
      });
      expect(bad.statusCode).toBe(400);

      const cb = await o.app.inject({
        method: 'GET',
        url: `/auth/oauth/github/callback?code=abc&state=${state}`,
        cookies: { od_oauth_state: state },
      });
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toBe('http://localhost:3000/dashboard');
      expect(cb.cookies.find((c) => c.name === 'od_session')?.value).toBeTruthy();
      const user = await o.prisma.user.findUnique({ where: { email: 'octo@example.test' }, include: { accounts: true } });
      expect(user?.emailVerifiedAt).not.toBeNull();
      expect(user?.accounts[0]?.providerAccountId).toBe('4242');
    } finally {
      await o.app.close();
      await o.prisma.$disconnect();
    }
  });
});
