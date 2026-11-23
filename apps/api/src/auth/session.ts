import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from '@prisma/client';
import type { SessionDto, UserDto } from '@october/shared';
import { newToken, safeEqual, sha256 } from '../lib/crypto';
import { forbidden, unauthorized } from '../lib/errors';
import type { AuthContext } from '../types';

/** `__Host-` binds the cookie to this exact origin over HTTPS (no Domain, Path=/, Secure). */
export function sessionCookieName(env: { NODE_ENV: string }): string {
  return env.NODE_ENV === 'production' ? '__Host-od_session' : 'od_session';
}
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function toUserDto(u: User): UserDto {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    avatarUrl: u.avatarUrl,
    emailVerified: u.emailVerifiedAt !== null,
    createdAt: u.createdAt.toISOString(),
  };
}

export function oauthProviders(app: FastifyInstance): Array<'github' | 'google'> {
  const e = app.deps.env;
  const out: Array<'github' | 'google'> = [];
  if (e.GITHUB_OAUTH_CLIENT_ID && e.GITHUB_OAUTH_CLIENT_SECRET) out.push('github');
  if (e.GOOGLE_OAUTH_CLIENT_ID && e.GOOGLE_OAUTH_CLIENT_SECRET) out.push('google');
  return out;
}

export function sessionDto(app: FastifyInstance, auth: AuthContext): SessionDto {
  return { user: toUserDto(auth.user), csrfToken: auth.session.csrfToken, oauthProviders: oauthProviders(app) };
}

export async function startSession(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, user: User): Promise<AuthContext> {
  const token = newToken();
  const session = await app.deps.prisma.session.create({
    data: {
      tokenHash: sha256(token),
      csrfToken: newToken(),
      userId: user.id,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      ip: req.ip,
      userAgent: req.headers['user-agent']?.slice(0, 300) ?? null,
    },
  });
  reply.setCookie(sessionCookieName(app.deps.env), token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: app.deps.env.NODE_ENV === 'production',
    maxAge: SESSION_TTL_MS / 1000,
  });
  const auth = { user, session };
  req.auth = auth;
  return auth;
}

export async function endSession(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
  if (req.auth) await app.deps.prisma.session.deleteMany({ where: { id: req.auth.session.id } });
  reply.clearCookie(sessionCookieName(app.deps.env), { path: '/', secure: app.deps.env.NODE_ENV === 'production' });
  req.auth = null;
}

export function requireUser(req: FastifyRequest): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/** Resolves the session cookie on every request and enforces Origin + CSRF on mutations. */
export function registerSessionHooks(app: FastifyInstance) {
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (req) => {
    const token = req.cookies[sessionCookieName(app.deps.env)];
    if (!token) return;
    const session = await app.deps.prisma.session.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: true },
    });
    if (!session) return;
    if (session.expiresAt.getTime() < Date.now()) {
      await app.deps.prisma.session.deleteMany({ where: { id: session.id } });
      return;
    }
    if (Date.now() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await app.deps.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
    }
    const { user, ...s } = session;
    req.auth = { user, session: s };
  });

  app.addHook('preHandler', async (req) => {
    if (!MUTATING.has(req.method)) return;
    // Browsers always send Origin on cross-site mutations; reject foreign origins outright.
    const origin = req.headers.origin;
    if (origin && origin !== app.deps.env.WEB_ORIGIN) throw forbidden('Cross-origin request rejected');
    // Double-submit CSRF token for authenticated mutations.
    if (req.auth) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || !safeEqual(header, req.auth.session.csrfToken)) {
        throw forbidden('Missing or invalid CSRF token');
      }
    }
  });
}
