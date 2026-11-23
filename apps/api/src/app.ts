import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { Prisma } from '@prisma/client';
import { HttpError } from './lib/errors';
import { registerSessionHooks } from './auth/session';
import { authRoutes } from './routes/auth';
import { oauthRoutes } from './routes/oauth';
import { orgRoutes } from './routes/orgs';
import { projectRoutes } from './routes/projects';
import { invitationRoutes } from './routes/invitations';
import { wsRoutes } from './routes/ws';
import { credentialRoutes } from './routes/credentials';
import { aiRoutes } from './routes/ai';
import { collabRoutes } from './routes/collab';
import { codeRoutes } from './routes/code';
import { CollabEngine } from './agents/engine';
import type { Deps } from './types';
import './types';

export interface BuildOptions {
  deps: Deps;
  logger?: boolean;
  /** Per-IP limit on sensitive auth endpoints per minute. */
  authRateLimitMax?: number;
  globalRateLimitMax?: number;
}

export async function buildApp(opts: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          level: opts.deps.env.NODE_ENV === 'production' ? 'info' : 'debug',
          redact: {
            paths: [
              'req.headers.cookie',
              'req.headers.authorization',
              'req.headers["x-csrf-token"]',
              '*.password',
              '*.apiKey',
              '*.token',
            ],
            censor: '[redacted]',
          },
        }
      : false,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });

  app.decorate('deps', opts.deps);
  const { prisma, env, providers, events, queue } = opts.deps;
  app.decorate('engine', new CollabEngine({ prisma, env, providers, events, queue, fetch: opts.deps.fetch }));
  app.addHook('onClose', async () => app.engine.stop());

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: opts.deps.env.WEB_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: opts.globalRateLimitMax ?? 600, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  registerSessionHooks(app);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return reply.status(409).send({ error: { code: 'CONFLICT', message: 'That value is already in use' } });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      const code = e.statusCode === 429 ? 'RATE_LIMITED' : 'BAD_REQUEST';
      return reply.status(e.statusCode).send({ error: { code, message: e.message ?? 'Bad request' } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  app.get('/health', async () => {
    await opts.deps.prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  });

  await app.register(async (r) => authRoutes(r, { authRateLimitMax: opts.authRateLimitMax ?? 10 }));
  await app.register(oauthRoutes);
  await app.register(orgRoutes);
  await app.register(projectRoutes);
  await app.register(invitationRoutes);
  await app.register(wsRoutes);
  await app.register(credentialRoutes);
  await app.register(aiRoutes);
  await app.register(collabRoutes);
  await app.register(codeRoutes);

  return app;
}
