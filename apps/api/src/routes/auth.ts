import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import type { Prisma, TokenKind, User } from '@prisma/client';
import {
  ChangePasswordInput,
  DeleteAccountInput,
  RequestPasswordResetInput,
  ResetPasswordInput,
  SignInInput,
  SignUpInput,
  UpdateProfileInput,
  VerifyEmailInput,
} from '@october/shared';
import { burnPasswordCheck, hashPassword, newToken, sha256, verifyPassword } from '../lib/crypto';
import { HttpError, badRequest, conflict, parse, unauthorized } from '../lib/errors';
import { audit } from '../lib/audit';
import { endSession, oauthProviders, requireUser, sessionCookieName, sessionDto, startSession, toUserDto } from '../auth/session';

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

export function slugBase(input: string): string {
  const s = input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36);
  return s.length >= 2 ? s : 'workspace';
}

/** Every new user gets a personal organization so they can create projects immediately. */
export async function createUserWithWorkspace(
  tx: Prisma.TransactionClient,
  data: { email: string; name: string; passwordHash: string | null; emailVerifiedAt: Date | null; avatarUrl?: string | null },
): Promise<User> {
  const user = await tx.user.create({ data });
  const slug = `${slugBase(data.email.split('@')[0] ?? data.name)}-${randomBytes(3).toString('hex')}`;
  const org = await tx.organization.create({
    data: { name: `${data.name}'s workspace`, slug, members: { create: { userId: user.id, role: 'OWNER' } } },
  });
  await audit(tx, { action: 'org.created', actorUserId: user.id, organizationId: org.id, targetType: 'organization', targetId: org.id });
  return user;
}

export async function issueToken(app: FastifyInstance, userId: string, kind: TokenKind, ttlMs: number): Promise<string> {
  const token = newToken();
  // Invalidate older unused tokens of the same kind.
  await app.deps.prisma.verificationToken.deleteMany({ where: { userId, kind, usedAt: null } });
  await app.deps.prisma.verificationToken.create({
    data: { userId, kind, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttlMs) },
  });
  return token;
}

/** Atomically marks a token used; returns its user id or throws. */
async function consumeToken(app: FastifyInstance, token: string, kind: TokenKind): Promise<string> {
  const row = await app.deps.prisma.verificationToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.kind !== kind || row.usedAt || row.expiresAt.getTime() < Date.now()) {
    throw badRequest('This link is invalid or has expired');
  }
  const res = await app.deps.prisma.verificationToken.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (res.count !== 1) throw badRequest('This link is invalid or has expired');
  return row.userId;
}

async function sendVerification(app: FastifyInstance, user: User) {
  const token = await issueToken(app, user.id, 'EMAIL_VERIFY', VERIFY_TTL_MS);
  await app.deps.mailer.send({
    to: user.email,
    subject: 'Verify your October Dev email',
    text: `Hi ${user.name},\n\nConfirm your email address:\n${app.deps.env.WEB_ORIGIN}/verify-email?token=${token}\n\nThis link expires in 24 hours.`,
  });
}

export async function authRoutes(app: FastifyInstance, opts: { authRateLimitMax: number }) {
  const { prisma } = app.deps;
  const strict = { rateLimit: { max: opts.authRateLimitMax, timeWindow: '1 minute' } };

  app.post('/auth/sign-up', { config: strict }, async (req, reply) => {
    const input = parse(SignUpInput, req.body);
    const existing = await prisma.user.findUnique({ where: { email: input.email } });
    if (existing) throw conflict('An account with this email already exists');
    const passwordHash = await hashPassword(input.password);
    const user = await prisma.$transaction((tx) =>
      createUserWithWorkspace(tx, { email: input.email, name: input.name, passwordHash, emailVerifiedAt: null }),
    );
    await sendVerification(app, user);
    await audit(prisma, { action: 'user.signed_up', actorUserId: user.id, ip: req.ip });
    const auth = await startSession(app, req, reply, user);
    return reply.status(201).send(sessionDto(app, auth));
  });

  app.post('/auth/sign-in', { config: strict }, async (req, reply) => {
    const input = parse(SignInInput, req.body);
    const user = await prisma.user.findUnique({ where: { email: input.email } });
    if (!user || !user.passwordHash) {
      await burnPasswordCheck(input.password);
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password');
    }
    if (!(await verifyPassword(user.passwordHash, input.password))) {
      await audit(prisma, { action: 'user.sign_in_failed', actorUserId: user.id, ip: req.ip });
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password');
    }
    const auth = await startSession(app, req, reply, user);
    await audit(prisma, { action: 'user.signed_in', actorUserId: user.id, ip: req.ip });
    return sessionDto(app, auth);
  });

  app.post('/auth/sign-out', async (req, reply) => {
    await endSession(app, req, reply);
    return reply.status(204).send();
  });

  app.get('/auth/providers', async () => ({ oauthProviders: oauthProviders(app) }));

  app.get('/auth/session', async (req) => {
    const auth = requireUser(req);
    return sessionDto(app, auth);
  });

  app.post('/auth/verify-email', { config: strict }, async (req) => {
    const { token } = parse(VerifyEmailInput, req.body);
    const userId = await consumeToken(app, token, 'EMAIL_VERIFY');
    const user = await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    await audit(prisma, { action: 'user.email_verified', actorUserId: userId });
    return { user: toUserDto(user) };
  });

  app.post('/auth/resend-verification', { config: strict }, async (req, reply) => {
    const { user } = requireUser(req);
    if (user.emailVerifiedAt) throw badRequest('Email is already verified');
    await sendVerification(app, user);
    return reply.status(202).send({ ok: true });
  });

  app.post('/auth/password-reset/request', { config: strict }, async (req, reply) => {
    const { email } = parse(RequestPasswordResetInput, req.body);
    const user = await prisma.user.findUnique({ where: { email } });
    // Same response whether or not the account exists, to avoid account enumeration.
    if (user) {
      const token = await issueToken(app, user.id, 'PASSWORD_RESET', RESET_TTL_MS);
      await app.deps.mailer.send({
        to: user.email,
        subject: 'Reset your October Dev password',
        text: `Reset your password:\n${app.deps.env.WEB_ORIGIN}/reset-password?token=${token}\n\nThis link expires in 1 hour. If you didn't request it, ignore this email.`,
      });
    }
    return reply.status(202).send({ ok: true });
  });

  app.post('/auth/password-reset/confirm', { config: strict }, async (req) => {
    const { token, password } = parse(ResetPasswordInput, req.body);
    const userId = await consumeToken(app, token, 'PASSWORD_RESET');
    const passwordHash = await hashPassword(password);
    await prisma.$transaction([
      // Clicking the emailed link also proves ownership of the address.
      prisma.user.update({ where: { id: userId }, data: { passwordHash, emailVerifiedAt: new Date() } }),
      prisma.session.deleteMany({ where: { userId } }),
    ]);
    await audit(prisma, { action: 'user.password_reset', actorUserId: userId, ip: req.ip });
    return { ok: true };
  });

  // ---------------- profile & account ----------------

  app.patch('/me', async (req) => {
    const { user } = requireUser(req);
    const input = parse(UpdateProfileInput, req.body);
    const updated = await prisma.user.update({ where: { id: user.id }, data: input });
    return { user: toUserDto(updated) };
  });

  app.post('/me/password', { config: strict }, async (req) => {
    const { user, session } = requireUser(req);
    const input = parse(ChangePasswordInput, req.body);
    if (!user.passwordHash || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
    }
    const passwordHash = await hashPassword(input.newPassword);
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
      // Sign out every other device.
      prisma.session.deleteMany({ where: { userId: user.id, id: { not: session.id } } }),
    ]);
    await audit(prisma, { action: 'user.password_changed', actorUserId: user.id, ip: req.ip });
    return { ok: true };
  });

  app.delete('/me', { config: strict }, async (req, reply) => {
    const { user } = requireUser(req);
    const { password } = parse(DeleteAccountInput, req.body);
    if (user.passwordHash && !(await verifyPassword(user.passwordHash, password))) {
      throw unauthorized('Password is incorrect');
    }
    // Orgs where this user is the only owner: delete if they're alone, otherwise block.
    const owned = await prisma.organizationMember.findMany({
      where: { userId: user.id, role: 'OWNER' },
      include: { organization: { include: { members: { select: { userId: true, role: true } } } } },
    });
    const soleOwnerWithOthers = owned.filter(
      (m) =>
        m.organization.members.filter((x) => x.role === 'OWNER').length === 1 && m.organization.members.length > 1,
    );
    if (soleOwnerWithOthers.length) {
      throw conflict(
        `Transfer ownership first: you are the only owner of ${soleOwnerWithOthers.map((m) => m.organization.name).join(', ')}`,
      );
    }
    const soloOrgIds = owned.filter((m) => m.organization.members.length === 1).map((m) => m.organizationId);
    await prisma.$transaction([
      prisma.organization.deleteMany({ where: { id: { in: soloOrgIds } } }),
      prisma.user.delete({ where: { id: user.id } }),
    ]);
    app.log.info({ userId: user.id }, 'account deleted');
    reply.clearCookie(sessionCookieName(app.deps.env), { path: '/', secure: app.deps.env.NODE_ENV === 'production' });
    return reply.status(204).send();
  });
}
