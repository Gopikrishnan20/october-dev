/**
 * Standalone agent worker (production: run with WORKER_MODE=external on the API).
 * Consumes the BullMQ queue and publishes realtime events through Redis, so it
 * can scale independently of the API. It never serves HTTP.
 */
import { createServer } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { registry, serverErrors } from './lib/metrics';
import { createProvider, withDevEchoProvider } from '@october/providers';
import { loadEnv } from './env';
import { RedisEventBus } from './events';
import { BullTaskQueue } from './agents/queue';
import { CollabEngine } from './agents/engine';

const env = loadEnv();
if (!env.REDIS_URL) throw new Error('The worker requires REDIS_URL');

const prisma = new PrismaClient();
const events = new RedisEventBus(env.REDIS_URL, null, undefined, env.REDIS_PREFIX);
const queue = new BullTaskQueue(env.REDIS_URL, undefined, env.REDIS_PREFIX);
const engine = new CollabEngine({
  prisma,
  env,
  providers: env.OCTOBER_DEV_FAKE_PROVIDER === '1' ? withDevEchoProvider(createProvider) : createProvider,
  events,
  queue,
  fetch: globalThis.fetch,
});

// Optional metrics endpoint for the worker (it serves no other HTTP).
const metricsPort = Number(process.env.WORKER_METRICS_PORT ?? 0);
if (metricsPort && env.METRICS_TOKEN) {
  createServer(async (req, res) => {
    if (req.url !== '/metrics' || req.headers.authorization !== `Bearer ${env.METRICS_TOKEN}`) {
      res.writeHead(req.url === '/metrics' ? 401 : 404).end();
      return;
    }
    res.writeHead(200, { 'content-type': registry.contentType }).end(await registry.metrics());
  }).listen(metricsPort);
}
process.on('unhandledRejection', (reason) => {
  serverErrors.inc({ source: 'unhandled_rejection' });
  console.error('unhandled promise rejection', reason);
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
