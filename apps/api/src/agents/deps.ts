import type { Prisma, PrismaClient } from '@prisma/client';
import type { ProviderFactory } from '@october/providers';
import type { Env } from '../env';
import type { EventBus } from '../events';
import type { TaskQueue } from './queue';

export interface EngineDeps {
  prisma: PrismaClient;
  env: Env;
  providers: ProviderFactory;
  events: EventBus;
  queue: TaskQueue;
  /** Injected for GitHub API calls (tests use a fake). */
  fetch?: typeof fetch;
}

type Topic = 'tasks' | 'agents' | 'context' | 'messages' | 'usage' | 'code';

export function notify(deps: EngineDeps, projectId: string, topics: Topic[], taskId?: string) {
  deps.events.publish(projectId, { type: 'changed', projectId, topics, ...(taskId ? { taskId } : {}) });
}

/** Appends to a task's timeline (execution monitoring) and pushes a realtime update. */
export async function logTaskEvent(
  deps: EngineDeps,
  t: { id: string; projectId: string },
  kind: 'state_changed' | 'model_call' | 'tool_call' | 'tool_result' | 'message' | 'note' | 'error',
  message: string,
  data: Prisma.InputJsonObject = {},
  agentId: string | null = null,
) {
  await deps.prisma.taskEvent.create({
    data: { projectId: t.projectId, taskId: t.id, agentId, kind, message: message.slice(0, 2000), data },
  });
  notify(deps, t.projectId, ['tasks'], t.id);
}
