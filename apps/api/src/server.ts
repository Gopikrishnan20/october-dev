import { PrismaClient } from '@prisma/client';
import { createProvider, withDevEchoProvider } from '@october/providers';
import { buildApp } from './app';
import { loadEnv } from './env';
import { MemoryMailer, SmtpMailer } from './lib/mailer';
import { RealtimeHub } from './realtime';
import { LocalEventBus, RedisEventBus, type EventBus } from './events';
import { BullTaskQueue, MemoryTaskQueue, type TaskQueue } from './agents/queue';

const env = loadEnv();
const prisma = new PrismaClient();
const mailer = env.SMTP_URL ? new SmtpMailer(env.SMTP_URL, env.MAIL_FROM) : new MemoryMailer();
const hub = new RealtimeHub();

// Redis gives durable jobs and cross-process realtime; without it, fall back to in-process (dev only).
const events: EventBus = env.REDIS_URL ? new RedisEventBus(env.REDIS_URL, hub) : new LocalEventBus(hub);
const queue: TaskQueue = env.REDIS_URL ? new BullTaskQueue(env.REDIS_URL) : new MemoryTaskQueue();
if (!env.REDIS_URL && env.NODE_ENV === 'production') throw new Error('REDIS_URL is required in production');

const app = await buildApp({
  logger: true,
  deps: {
    env,
    prisma,
    mailer,
    hub,
    fetch: globalThis.fetch,
    providers: env.OCTOBER_DEV_FAKE_PROVIDER === '1' ? withDevEchoProvider(createProvider) : createProvider,
    events,
    queue,
  },
});

// The dev mailer prints verification/reset/invite links to the API log.
if (mailer instanceof MemoryMailer) mailer.log = app.log;
if (!env.REDIS_URL) app.log.warn('REDIS_URL not set: agent tasks run in-process and are not durable');

if (env.WORKER_MODE === 'inline') {
  app.engine.startWorker();
  app.log.info('agent worker running inline');
}

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  app.engine.stop();
  await app.close();
  await queue.close();
  await events.close();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
