import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';

export type TaskHandler = (taskId: string) => Promise<void>;

/** Handlers per job kind: agent task runs and sandboxed execution jobs (tests). */
export interface JobHandlers {
  task: TaskHandler;
  exec: (jobId: string) => Promise<void>;
}

/** Durable job queue for agent task runs. */
export interface TaskQueue {
  /** `key` distinguishes runs of the same task (attempt number, or a recovery marker). */
  enqueue(taskId: string, key: string): Promise<void>;
  /** Queue a sandbox execution job (ExecutionJob id). */
  enqueueExec(jobId: string): Promise<void>;
  /** Start consuming jobs in this process. */
  startWorker(handlers: JobHandlers, concurrency?: number): void;
  close(): Promise<void>;
}

export const QUEUE_NAME = 'october-agent-tasks';

function connection(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password || undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    // Required by BullMQ for blocking connections.
    maxRetriesPerRequest: null,
  };
}

export class BullTaskQueue implements TaskQueue {
  private readonly queue: Queue;
  private worker: Worker | null = null;

  private readonly name: string;

  constructor(private readonly redisUrl: string, private readonly log?: FastifyBaseLogger, prefix = 'october') {
    this.name = prefix === 'october' ? QUEUE_NAME : `${prefix}-agent-tasks`;
    this.queue = new Queue(this.name, { connection: connection(redisUrl) });
  }

  async enqueue(taskId: string, key: string) {
    // Job id = task + key: enqueuing the same run twice is a no-op.
    await this.queue.add(
      'run',
      { taskId },
      { jobId: `${taskId}-${key}`, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 },
    );
  }

  async enqueueExec(jobId: string) {
    await this.queue.add('exec', { jobId }, { jobId: `exec-${jobId}`, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 });
  }

  startWorker(handlers: JobHandlers, concurrency = 4) {
    if (this.worker) return;
    this.worker = new Worker(
      this.name,
      async (job) => (job.name === 'exec' ? handlers.exec(String(job.data.jobId)) : handlers.task(String(job.data.taskId))),
      {
      connection: connection(this.redisUrl),
      concurrency,
      },
    );
    this.worker.on('failed', (job, err) => this.log?.error({ err, jobId: job?.id }, 'agent task job failed'));
  }

  async close() {
    await this.worker?.close();
    await this.queue.close();
  }
}

/** In-process queue for tests and Redis-less development. Not durable. */
export class MemoryTaskQueue implements TaskQueue {
  private handlers: JobHandlers | null = null;
  private readonly seen = new Set<string>();
  private readonly running = new Set<Promise<void>>();

  async enqueue(taskId: string, key: string) {
    const id = `${taskId}-${key}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.schedule(() => this.handlers?.task(taskId));
  }

  async enqueueExec(jobId: string) {
    if (this.seen.has(`exec-${jobId}`)) return;
    this.seen.add(`exec-${jobId}`);
    this.schedule(() => this.handlers?.exec(jobId));
  }

  private schedule(fn: () => Promise<void> | undefined) {
    if (!this.handlers) return;
    const p = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => fn())
      .catch(() => undefined)
      .finally(() => this.running.delete(p));
    this.running.add(p);
  }

  startWorker(handlers: JobHandlers) {
    this.handlers = handlers;
  }

  /** Wait until every queued run (including runs they trigger) has finished. */
  async drain() {
    while (this.running.size) await Promise.all([...this.running]);
  }

  async close() {
    await this.drain();
  }
}
