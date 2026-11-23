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
import { agentApiRoutes } from './routes/agent-api';
import { CollabEngine } from './agents/engine';
import type { Deps } from './types';
import { httpDuration, registry, serverErrors } from './lib/metrics';
import { safeEqual } from './lib/crypto';
import './types';

/** "false" | "true" | hop count | comma-separated addresses/CIDRs. */
export function parseTrustProxy(v: string): boolean | string | ((addr: string, hop: number) => boolean) {
  if (v === 'false' || v === '') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    // Trust exactly the nearest `hops` proxies; anything further out could be client-supplied.
    return (_addr: string, hop: number) => hop < hops;
  }
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',');
}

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
    trustProxy: parseTrustProxy(opts.deps.env.TRUST_PROXY),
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
    serverErrors.inc({ source: 'http' });
    req.log.error({ err, reqId: req.id }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  app.addHook('onResponse', async (req, reply) => {
    // Route templates (not raw URLs) keep label cardinality bounded.
    const route = req.routeOptions.url ?? 'unmatched';
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });
  // Echo the request id so users can quote it in bug reports and we can find the log line.
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  /** Liveness: the process is up. Cheap; never touches dependencies. */
  app.get('/health', { config: { rateLimit: false } }, async () => ({ ok: true }));

  /** Readiness: dependencies reachable; load balancers should route traffic only when this is 200. */
  app.get('/ready', { config: { rateLimit: false } }, async (_req, reply) => {
    const checks: Record<string, boolean> = {};
    checks.database = await opts.deps.prisma.$queryRaw`SELECT 1`.then(() => true, () => false);
    checks.events = await opts.deps.events.ping();
    const ok = Object.values(checks).every(Boolean);
    return reply.status(ok ? 200 : 503).send({ ok, checks });
  });

  /** Prometheus metrics, only with the configured bearer token. */
  app.get('/metrics', { config: { rateLimit: false } }, async (req, reply) => {
    const token = opts.deps.env.METRICS_TOKEN;
    const auth = req.headers.authorization ?? '';
    if (!token) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    if (!safeEqual(auth, `Bearer ${token}`)) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Bad metrics token' } });
    return reply.header('content-type', registry.contentType).send(await registry.metrics());
  });

  await app.register(async (r) => authRoutes(r, { authRateLimitMax: opts.authRateLimitMax ?? opts.deps.env.AUTH_RATE_LIMIT_MAX }));
  await app.register(oauthRoutes);
  await app.register(orgRoutes);
  await app.register(projectRoutes);
  await app.register(invitationRoutes);
  await app.register(wsRoutes);
  await app.register(credentialRoutes);
  await app.register(aiRoutes);
  await app.register(collabRoutes);
  await app.register(codeRoutes);
  await app.register(agentApiRoutes);

  return app;
}
