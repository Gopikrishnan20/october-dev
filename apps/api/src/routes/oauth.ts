import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newToken, safeEqual } from '../lib/crypto';
import { badRequest, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';
import { startSession } from '../auth/session';
import { createUserWithWorkspace } from './auth';

const STATE_COOKIE = 'od_oauth_state';

interface Profile {
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  name: string;
  avatarUrl: string | null;
}

interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  scope: string;
  exchange(code: string, redirectUri: string): Promise<Profile>;
}

function providers(app: FastifyInstance): Record<string, ProviderConfig | null> {
  const { env, fetch } = app.deps;

  const github: ProviderConfig | null =
    env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET
      ? {
          clientId: env.GITHUB_OAUTH_CLIENT_ID,
          clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
          authorizeUrl: 'https://github.com/login/oauth/authorize',
          scope: 'read:user user:email',
          async exchange(code, redirectUri) {
            const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
              method: 'POST',
              headers: { accept: 'application/json', 'content-type': 'application/json' },
              body: JSON.stringify({ client_id: this.clientId, client_secret: this.clientSecret, code, redirect_uri: redirectUri }),
            });
            const tok = z.object({ access_token: z.string() }).parse(await tokenRes.json());
            const h = { authorization: `Bearer ${tok.access_token}`, accept: 'application/vnd.github+json', 'user-agent': 'october-dev' };
            const u = z
              .object({ id: z.number(), login: z.string(), name: z.string().nullable(), avatar_url: z.string().nullable() })
              .parse(await (await fetch('https://api.github.com/user', { headers: h })).json());
            const emails = z
              .array(z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }))
              .parse(await (await fetch('https://api.github.com/user/emails', { headers: h })).json());
            const primary = emails.find((e) => e.primary) ?? emails[0];
            if (!primary) throw badRequest('Your GitHub account has no email address');
            return {
              providerAccountId: String(u.id),
              email: primary.email.toLowerCase(),
              emailVerified: primary.verified,
              name: u.name ?? u.login,
              avatarUrl: u.avatar_url,
            };
          },
        }
      : null;

  const google: ProviderConfig | null =
    env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET
      ? {
          clientId: env.GOOGLE_OAUTH_CLIENT_ID,
          clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
          authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
          scope: 'openid email profile',
          async exchange(code, redirectUri) {
            const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                client_id: this.clientId,
                client_secret: this.clientSecret,
                code,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code',
              }),
            });
            const tok = z.object({ access_token: z.string() }).parse(await tokenRes.json());
            const u = z
              .object({
                sub: z.string(),
                email: z.string(),
                email_verified: z.boolean(),
                name: z.string().optional(),
                picture: z.string().optional(),
              })
              .parse(
                await (
                  await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
                    headers: { authorization: `Bearer ${tok.access_token}` },
                  })
                ).json(),
              );
            return {
              providerAccountId: u.sub,
              email: u.email.toLowerCase(),
              emailVerified: u.email_verified,
              name: u.name ?? u.email.split('@')[0] ?? 'User',
              avatarUrl: u.picture ?? null,
            };
          },
        }
      : null;

  return { github, google };
}

export async function oauthRoutes(app: FastifyInstance) {
  const { prisma, env } = app.deps;
  const redirectUri = (provider: string) =>
    `${env.API_PUBLIC_URL ?? `${env.WEB_ORIGIN}/api`}/auth/oauth/${provider}/callback`;

  app.get('/auth/oauth/:provider/start', async (req, reply) => {
    const { provider } = parse(z.object({ provider: z.string() }), req.params);
    const cfg = providers(app)[provider];
    if (!cfg) throw notFound('OAuth provider');
    const state = newToken();
    reply.setCookie(STATE_COOKIE, state, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: env.NODE_ENV === 'production',
      maxAge: 600,
    });
    const url = new URL(cfg.authorizeUrl);
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', redirectUri(provider));
    url.searchParams.set('scope', cfg.scope);
    url.searchParams.set('state', state);
    url.searchParams.set('response_type', 'code');
    return reply.redirect(url.toString());
  });

  app.get('/auth/oauth/:provider/callback', async (req, reply) => {
    const { provider } = parse(z.object({ provider: z.string() }), req.params);
    const q = parse(z.object({ code: z.string().min(1), state: z.string().min(1) }), req.query);
    const cfg = providers(app)[provider];
    if (!cfg) throw notFound('OAuth provider');
    const expected = req.cookies[STATE_COOKIE];
    reply.clearCookie(STATE_COOKIE, { path: '/' });
    if (!expected || !safeEqual(expected, q.state)) throw badRequest('OAuth state mismatch — please try again');

    const profile = await cfg.exchange(q.code, redirectUri(provider));

    const linked = await prisma.account.findUnique({
      where: { provider_providerAccountId: { provider, providerAccountId: profile.providerAccountId } },
      include: { user: true },
    });
    let user = linked?.user ?? null;
    if (!user) {
      const byEmail = await prisma.user.findUnique({ where: { email: profile.email } });
      if (byEmail) {
        // Only auto-link to an existing account when the provider vouches for the email.
        if (!profile.emailVerified) {
          throw badRequest('That email is already registered. Sign in with your password, then connect this provider.');
        }
        user = byEmail;
      } else {
        user = await prisma.$transaction((tx) =>
          createUserWithWorkspace(tx, {
            email: profile.email,
            name: profile.name,
            passwordHash: null,
            emailVerifiedAt: profile.emailVerified ? new Date() : null,
            avatarUrl: profile.avatarUrl,
          }),
        );
      }
      await prisma.account.create({ data: { userId: user.id, provider, providerAccountId: profile.providerAccountId } });
      await audit(prisma, { action: 'user.oauth_linked', actorUserId: user.id, metadata: { provider } });
    }
    await startSession(app, req, reply, user);
    await audit(prisma, { action: 'user.signed_in', actorUserId: user.id, ip: req.ip, metadata: { provider } });
    return reply.redirect(`${env.WEB_ORIGIN}/dashboard`);
  });
}
