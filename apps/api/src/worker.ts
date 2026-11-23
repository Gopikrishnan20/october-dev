/**
 * Standalone agent worker (production: run with WORKER_MODE=external on the API).
 * Consumes the BullMQ queue and publishes realtime events through Redis, so it
 * can scale independently of the API. It never serves HTTP.
 */
import { PrismaClient } from '@prisma/client';
import { createProvider, withDevEchoProvider } from '@october/providers';
import { loadEnv } from './env';
import { RedisEventBus } from './events';
import { BullTaskQueue } from './agents/queue';
import { CollabEngine } from './agents/engine';

const env = loadEnv();
if (!env.REDIS_URL) throw new Error('The worker requires REDIS_URL');

const prisma = new PrismaClient();
const events = new RedisEventBus(env.REDIS_URL, null);
const queue = new BullTaskQueue(env.REDIS_URL);
const engine = new CollabEngine({
  prisma,
  env,
  providers: env.OCTOBER_DEV_FAKE_PROVIDER === '1' ? withDevEchoProvider(createProvider) : createProvider,
  events,
  queue,
  fetch: globalThis.fetch,
});

const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 4);
engine.startWorker(concurrency);
console.log(`october worker started (concurrency ${concurrency})`);

const shutdown = async () => {
  engine.stop();
  await queue.close();
  await events.close();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
