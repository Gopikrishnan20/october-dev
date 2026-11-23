import type { Prisma, Task, TaskState } from '@prisma/client';
import { TERMINAL_TASK_STATES, canTransition, wouldCreateCycle } from '@october/shared';
import { HttpError, badRequest, conflict } from '../lib/errors';
import { logTaskEvent, notify, type EngineDeps } from './deps';

export const STALE_HEARTBEAT_MS = 2 * 60_000;

/**
 * Task state machine + dependency scheduling. All transitions are compare-and-set
 * (`updateMany where state in [...]`) so concurrent workers/requests can't
 * double-start or resurrect a task.
 */
export class Orchestrator {
  constructor(private readonly deps: EngineDeps) {}

  /** Atomically move a task from one of `from` to `to`. Returns false if someone else moved it first. */
  async transition(
    task: Pick<Task, 'id' | 'projectId'>,
    from: TaskState[],
    to: TaskState,
    data: Prisma.TaskUpdateManyMutationInput = {},
    note?: string,
  ): Promise<boolean> {
    const allowed = from.filter((f) => canTransition(f, to));
    if (!allowed.length) return false;
    const res = await this.deps.prisma.task.updateMany({ where: { id: task.id, state: { in: allowed } }, data: { ...data, state: to } });
    if (res.count !== 1) return false;
    await logTaskEvent(this.deps, task, 'state_changed', note ? `${to}: ${note}` : to, { to });
    return true;
  }

  async assertValidDependencies(projectId: string, taskId: string | null, dependsOn: string[]) {
    if (!dependsOn.length) return;
    if (taskId && dependsOn.includes(taskId)) throw badRequest('A task cannot depend on itself');
    const n = await this.deps.prisma.task.count({ where: { id: { in: dependsOn }, projectId } });
    if (n !== new Set(dependsOn).size) throw badRequest('Dependencies must be tasks in this project');
    if (!taskId) return;
    const edges = await this.deps.prisma.taskDependency.findMany({ where: { task: { projectId } }, select: { taskId: true, dependsOnId: true } });
    const others = edges.filter((e) => e.taskId !== taskId);
    for (const d of dependsOn) {
      if (wouldCreateCycle(others, taskId, d)) throw new HttpError(422, 'DEPENDENCY_CYCLE', 'That dependency would create a cycle');
    }
  }

  private async depsCompleted(taskId: string): Promise<{ done: boolean; blockedBy: TaskState[] }> {
    const deps = await this.deps.prisma.taskDependency.findMany({ where: { taskId }, include: { dependsOn: { select: { state: true } } } });
    const states = deps.map((d) => d.dependsOn.state);
    return { done: states.every((s) => s === 'COMPLETED'), blockedBy: states.filter((s) => s !== 'COMPLETED') };
  }

  /** A human asked for this task to run: queue it now, or once its dependencies complete. */
  async requestRun(taskId: string, projectId: string): Promise<Task> {
    const { prisma } = this.deps;
    const task = await prisma.task.findFirst({ where: { id: taskId, projectId }, include: { assigneeAgent: true } });
    if (!task) throw new HttpError(404, 'NOT_FOUND', 'Task not found');
    if (!task.assigneeAgent) throw badRequest('Assign an agent before running this task');
    if (task.assigneeAgent.status === 'DISABLED') throw conflict(`${task.assigneeAgent.name} is disabled by its owner`);
    if (task.assigneeAgent.runtime !== 'local' && !task.assigneeAgent.credentialId) {
      throw conflict(`${task.assigneeAgent.name} has no API key; its owner must reconnect one`);
    }

    if (task.state === 'FAILED') {
      if (!(await this.transition(task, ['FAILED'], 'PENDING', { failureReason: null }, 'retry requested'))) throw conflict('Task state changed; refresh and try again');
    } else if (task.state !== 'PENDING') {
      throw conflict(`Task is ${task.state.toLowerCase().replace('_', ' ')}`);
    }
    const { done } = await this.depsCompleted(task.id);
    if (done) await this.queueTask(task);
    else await this.transition(task, ['PENDING'], 'WAITING_DEPENDENCY');
    return prisma.task.findUniqueOrThrow({ where: { id: task.id } });
  }

  private async queueTask(task: Pick<Task, 'id' | 'projectId'>) {
    const updated = await this.deps.prisma.task.updateMany({
      where: { id: task.id, state: { in: ['PENDING', 'WAITING_DEPENDENCY'] } },
      data: { state: 'ASSIGNED', attempt: { increment: 1 } },
    });
    if (updated.count !== 1) return;
    const t = await this.deps.prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    await logTaskEvent(this.deps, t, 'state_changed', 'ASSIGNED: queued for execution', { to: 'ASSIGNED', attempt: t.attempt });
    await this.deps.queue.enqueue(t.id, String(t.attempt));
  }

  /** Promote waiting tasks whose dependencies have all completed; cancel ones whose dependency was cancelled. */
  async promoteReady(projectId: string) {
    const waiting = await this.deps.prisma.task.findMany({ where: { projectId, state: 'WAITING_DEPENDENCY' }, select: { id: true, projectId: true } });
    for (const t of waiting) {
      const { done, blockedBy } = await this.depsCompleted(t.id);
      if (done) await this.queueTask(t);
      else if (blockedBy.includes('CANCELLED')) {
        await this.transition(t, ['WAITING_DEPENDENCY'], 'CANCELLED', { finishedAt: new Date(), failureReason: 'A dependency was cancelled' }, 'dependency cancelled');
      }
    }
    notify(this.deps, projectId, ['tasks']);
  }

  /** Cancel a task and everything downstream that hasn't finished. A running agent stops at its next step. */
  async cancel(taskId: string, projectId: string, reason = 'Cancelled by a team member') {
    const { prisma } = this.deps;
    const queue = [taskId];
    const seen = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const t = await prisma.task.findFirst({ where: { id, projectId } });
      if (!t) continue;
      if (!TERMINAL_TASK_STATES.includes(t.state)) {
        await this.transition(t, [t.state], 'CANCELLED', { finishedAt: new Date(), failureReason: id === taskId ? reason : 'A dependency was cancelled' }, id === taskId ? reason : 'dependency cancelled');
      }
      const downstream = await prisma.taskDependency.findMany({ where: { dependsOnId: id }, select: { taskId: true } });
      queue.push(...downstream.map((d) => d.taskId));
    }
  }

  /** Human approval gate for tasks that require it. */
  async review(taskId: string, projectId: string, userId: string, decision: 'approve' | 'reject', note?: string) {
    const t = await this.deps.prisma.task.findFirst({ where: { id: taskId, projectId } });
    if (!t) throw new HttpError(404, 'NOT_FOUND', 'Task not found');
    if (t.state !== 'WAITING_APPROVAL') throw conflict('This task is not waiting for approval');
    if (decision === 'approve') {
      if (!(await this.transition(t, ['WAITING_APPROVAL'], 'COMPLETED', { approvedById: userId, finishedAt: new Date(), reviewNote: note ?? null }, 'approved'))) {
        throw conflict('Task state changed; refresh and try again');
      }
      await this.promoteReady(projectId);
    } else {
      const reason = note ? `Changes requested: ${note}` : 'Changes requested by reviewer';
      if (!(await this.transition(t, ['WAITING_APPROVAL'], 'FAILED', { reviewNote: note ?? null, failureReason: reason, finishedAt: new Date() }, 'changes requested'))) {
        throw conflict('Task state changed; refresh and try again');
      }
    }
  }
}
