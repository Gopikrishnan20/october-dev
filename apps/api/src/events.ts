import { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { RealtimeHub, ServerEvent } from './realtime';

/** Publishes project events to every API instance's WebSocket hub. */
export interface EventBus {
  publish(projectId: string, event: ServerEvent): void;
  close(): Promise<void>;
}

/** Single-process delivery (tests, or dev without Redis). */
export class LocalEventBus implements EventBus {
  constructor(private readonly hub: RealtimeHub | null) {}
  publish(projectId: string, event: ServerEvent) {
    this.hub?.publish(projectId, event);
  }
  async close() {}
}

const CHANNEL = 'october:events';

/**
 * Redis pub/sub fan-out: the worker process and every API instance publish here;
 * API instances with a hub subscribe and deliver to their own sockets.
 */
export class RedisEventBus implements EventBus {
  private readonly pub: Redis;
  private readonly sub: Redis | null;

  constructor(url: string, hub: RealtimeHub | null, private readonly log?: FastifyBaseLogger) {
    this.pub = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 3 });
    this.pub.on('error', (e) => this.log?.warn({ err: e }, 'redis publisher error'));
    if (hub) {
      this.sub = new Redis(url);
      this.sub.on('error', (e) => this.log?.warn({ err: e }, 'redis subscriber error'));
      void this.sub.subscribe(CHANNEL);
      this.sub.on('message', (_ch, raw) => {
        try {
          const { projectId, event } = JSON.parse(raw) as { projectId: string; event: ServerEvent };
          hub.publish(projectId, event);
        } catch (e) {
          this.log?.warn({ err: e }, 'bad event payload');
        }
      });
    } else this.sub = null;
  }

  publish(projectId: string, event: ServerEvent) {
    this.pub.publish(CHANNEL, JSON.stringify({ projectId, event })).catch((e) => this.log?.warn({ err: e }, 'event publish failed'));
  }

  async close() {
    await Promise.allSettled([this.pub.quit(), this.sub?.quit()]);
  }
}
