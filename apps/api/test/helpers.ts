import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { ProviderFactory } from '@october/providers';
import { buildApp } from '../src/app';
import { loadEnv, type Env } from '../src/env';
import { MemoryMailer } from '../src/lib/mailer';
import { RealtimeHub } from '../src/realtime';
import { LocalEventBus } from '../src/events';
import { MemoryTaskQueue } from '../src/agents/queue';

export const TEST_DB_URL = 'postgresql://october:october@localhost:5432/october_test?schema=public';

export interface TestCtx {
  app: FastifyInstance;
  prisma: PrismaClient;
  mailer: MemoryMailer;
  env: Env;
  queue: MemoryTaskQueue;
}

export async function makeApp(
  overrides: Partial<Record<keyof Env, string>> = {},
  opts: { authRateLimitMax?: number; fetch?: typeof fetch; providers?: ProviderFactory } = {},
): Promise<TestCtx> {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB_URL,
    WEB_ORIGIN: 'http://localhost:3000',
    ...overrides,
  });
  const prisma = new PrismaClient({ datasourceUrl: TEST_DB_URL });
  const mailer = new MemoryMailer();
  const hub = new RealtimeHub();
  const queue = new MemoryTaskQueue();
  const app = await buildApp({
    deps: {
      env,
      prisma,
      mailer,
      hub,
      events: new LocalEventBus(hub),
      queue,
      fetch: opts.fetch ?? (async () => { throw new Error('network disabled in tests'); }),
      providers: opts.providers ?? (() => { throw new Error('AI providers disabled in this test'); }),
    },
    authRateLimitMax: opts.authRateLimitMax ?? 10_000,
    globalRateLimitMax: 100_000,
  });
  await app.ready();
  app.engine.startWorker();
  return { app, prisma, mailer, env, queue };
}

export const uniqueEmail = (tag: string) => `${tag}-${randomBytes(4).toString('hex')}@example.test`;

/** Tiny cookie-jar client around app.inject that also sends the CSRF header. */
export class Client {
  cookie = '';
  csrf = '';
  constructor(private readonly app: FastifyInstance) {}

  async req(method: InjectOptions['method'], url: string, payload?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method,
      url,
      payload: payload as InjectOptions['payload'],
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.csrf && method !== 'GET' ? { 'x-csrf-token': this.csrf } : {}),
        ...headers,
      },
    });
    const set = res.cookies.find((c) => c.name === 'od_session');
    if (set) this.cookie = set.value ? `od_session=${set.value}` : '';
    const body = res.body ? safeJson(res.body) : null;
    if (body && typeof body === 'object' && 'csrfToken' in body) this.csrf = String(body.csrfToken);
    return { status: res.statusCode, body: body as any, headers: res.headers, raw: res };
  }

  get = (url: string) => this.req('GET', url);
  post = (url: string, body?: unknown, headers?: Record<string, string>) => this.req('POST', url, body ?? {}, headers);
  patch = (url: string, body?: unknown) => this.req('PATCH', url, body ?? {});
  del = (url: string, body?: unknown) => this.req('DELETE', url, body);
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export async function signUp(app: FastifyInstance, tag: string, password = 'correct horse battery') {
  const c = new Client(app);
  const email = uniqueEmail(tag);
  const res = await c.post('/auth/sign-up', { email, password, name: tag });
  if (res.status !== 201) throw new Error(`sign-up failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { c, email, password, user: res.body.user as { id: string; email: string } };
}

export function tokenFromMail(mailer: MemoryMailer, to: string, subjectIncludes?: string): string {
  const mail = [...mailer.sent].reverse().find((m) => m.to === to && (!subjectIncludes || m.subject.includes(subjectIncludes)));
  const m = mail?.text.match(/token=([A-Za-z0-9_-]+)/);
  if (!m?.[1]) throw new Error(`no token mailed to ${to}`);
  return m[1];
}

export async function verify(ctx: TestCtx, c: Client, email: string) {
  const res = await c.post('/auth/verify-email', { token: tokenFromMail(ctx.mailer, email, 'Verify') });
  if (res.status !== 200) throw new Error(`verify failed ${res.status}`);
}
