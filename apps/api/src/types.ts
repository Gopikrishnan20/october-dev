import type { PrismaClient, Session, User } from '@prisma/client';
import type { ProviderFactory } from '@october/providers';
import type { Env } from './env';
import type { Mailer } from './lib/mailer';
import type { RealtimeHub } from './realtime';
import type { EventBus } from './events';
import type { TaskQueue } from './agents/queue';
import type { CollabEngine } from './agents/engine';

export interface Deps {
  env: Env;
  prisma: PrismaClient;
  mailer: Mailer;
  hub: RealtimeHub;
  /** Injected so OAuth exchanges can be tested without network access. */
  fetch: typeof fetch;
  /** Builds AI provider adapters; injected so tests never call real providers. */
  providers: ProviderFactory;
  /** Cross-process realtime fan-out (Redis in dev/prod, local in tests). */
  events: EventBus;
  /** Durable agent-task queue (BullMQ in dev/prod, in-memory in tests). */
  queue: TaskQueue;
}

export interface AuthContext {
  user: User;
  session: Session;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: Deps;
    engine: CollabEngine;
  }
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}
