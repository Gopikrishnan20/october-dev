import type { AgentMessage, Prisma } from '@prisma/client';
import { AgentEnvelopeInput, TERMINAL_TASK_STATES, checkEnvelope, type RouteRejection } from '@october/shared';
import { logTaskEvent, notify, type EngineDeps } from './deps';

export const SYSTEM_SENDER = 'system';

export type SendResult =
  | { ok: true; message: AgentMessage }
  | { ok: false; reason: RouteRejection | 'INVALID' | 'UNKNOWN_TASK' | 'UNKNOWN_AGENT'; detail?: string };

/**
 * Every agent-to-agent (and orchestrator-to-agent) message goes through here:
 * validated against the protocol schema, authorized against the project,
 * checked for loop limits, persisted, then published for realtime UIs.
 */
export class MessageRouter {
  constructor(private readonly deps: EngineDeps) {}

  async send(raw: unknown): Promise<SendResult> {
    const parsed = AgentEnvelopeInput.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: 'INVALID', detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
    }
    const env = parsed.data;
    const { prisma } = this.deps;

    const task = await prisma.task.findFirst({ where: { id: env.taskId, projectId: env.projectId } });
    if (!task) return { ok: false, reason: 'UNKNOWN_TASK' };

    const isSystem = env.senderAgentId === SYSTEM_SENDER;
    const agentIds = [...(isSystem ? [] : [env.senderAgentId]), ...(env.receiverAgentId ? [env.receiverAgentId] : [])];
    const found = await prisma.agent.count({ where: { id: { in: agentIds }, projectId: env.projectId } });
    if (found !== new Set(agentIds).size) return { ok: false, reason: 'UNKNOWN_AGENT' };

    let parentDepth: number | null = isSystem && env.type === 'TASK_ASSIGNED' ? null : 0;
    if (env.inReplyTo) {
      const parent = await prisma.agentMessage.findFirst({ where: { id: env.inReplyTo, projectId: env.projectId } });
      if (!parent) return { ok: false, reason: 'INVALID', detail: 'inReplyTo not found' };
      parentDepth = parent.depth;
    }

    const count = await prisma.agentMessage.count({ where: { taskId: task.id } });
    const check = checkEnvelope(env, {
      parentDepth,
      taskMessageCount: count,
      taskClosed: TERMINAL_TASK_STATES.includes(task.state),
      messageLimit: task.messageLimit,
    });
    if (!check.ok) return { ok: false, reason: check.reason };

    const message = await prisma.agentMessage.create({
      data: {
        projectId: env.projectId,
        taskId: env.taskId,
        senderAgentId: isSystem ? null : env.senderAgentId,
        senderKind: isSystem ? 'system' : 'agent',
        receiverAgentId: env.receiverAgentId,
        type: env.type,
        payload: env.payload as Prisma.InputJsonObject,
        depth: check.depth,
        inReplyToId: env.inReplyTo,
      },
    });
    await logTaskEvent(this.deps, task, 'message', env.type, { messageId: message.id }, isSystem ? null : env.senderAgentId);
    notify(this.deps, env.projectId, ['messages'], env.taskId);
    return { ok: true, message };
  }
}
