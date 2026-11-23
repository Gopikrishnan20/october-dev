import type { EngineDeps } from './deps';
import { MessageRouter } from './router';
import { Orchestrator, STALE_HEARTBEAT_MS } from './orchestrator';
import { AgentRunner } from './runner';
import { Planner } from './planner';
import { CodeService } from '../code/service';

/** The agent collaboration engine: router, orchestrator, runner and planner sharing one set of deps. */
export class CollabEngine {
  readonly router: MessageRouter;
  readonly orchestrator: Orchestrator;
  readonly runner: AgentRunner;
  readonly planner: Planner;
  readonly code: CodeService;

  constructor(readonly deps: EngineDeps) {
    this.router = new MessageRouter(deps);
    this.orchestrator = new Orchestrator(deps);
    this.code = new CodeService(deps);
    this.code.router = this.router;
    this.runner = new AgentRunner(deps, this.orchestrator, this.router, this.code);
    this.planner = new Planner(deps, this.runner);
  }

  private sweeper: ReturnType<typeof setInterval> | null = null;

  /** Consume agent-task jobs in this process, and periodically recover tasks orphaned by a crashed worker. */
  startWorker(concurrency = 4) {
    this.deps.queue.startWorker({ task: (taskId) => this.runner.run(taskId), exec: (jobId) => this.code.executeJob(jobId) }, concurrency);
    this.sweeper ??= setInterval(() => void this.recoverStale().catch(() => undefined), 60_000);
    this.sweeper.unref?.();
  }

  /** Re-enqueue RUNNING tasks whose heartbeat stopped; the runner's atomic claim prevents double execution. */
  async recoverStale(): Promise<number> {
    const stale = new Date(Date.now() - STALE_HEARTBEAT_MS);
    const tasks = await this.deps.prisma.task.findMany({ where: { state: 'RUNNING', heartbeatAt: { lt: stale } }, select: { id: true, attempt: true } });
    for (const t of tasks) await this.deps.queue.enqueue(t.id, `${t.attempt}-recover-${Math.floor(Date.now() / 60_000)}`);
    return tasks.length;
  }

  stop() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }
}
