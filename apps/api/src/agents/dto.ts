import type { Agent, AgentCredential, AgentMessage, ProjectContext, Task, TaskEvent, User } from '@prisma/client';
import type { AgentDto, AgentMessageDto, ContextEntryDto, TaskDto, TaskEventDto } from '@october/shared';

export function toAgentDto(
  a: Agent & { owner: Pick<User, 'id' | 'name'>; credential: Pick<AgentCredential, 'label'> | null; tasksAssigned?: Pick<Task, 'id'>[] },
  viewerId: string,
): AgentDto {
  const mine = a.ownerId === viewerId;
  const local = a.runtime === 'local';
  return {
    id: a.id,
    name: a.name,
    runtime: local ? 'local' : 'api',
    localTool: local ? (a.localTool === 'codex' ? 'codex' : 'claude-code') : null,
    online: local ? !!a.lastSeenAt && Date.now() - a.lastSeenAt.getTime() < 2 * 60_000 : a.status !== 'DISABLED',
    provider: a.provider,
    model: a.model,
    status: a.status,
    owner: { id: a.owner.id, name: a.owner.name },
    isMine: mine,
    credentialLabel: mine ? (a.credential?.label ?? null) : null,
    // The owner's private instructions are visible to the team: they shape shared work.
    systemPrompt: a.systemPrompt,
    maxSteps: a.maxSteps,
    activeTaskId: a.tasksAssigned?.[0]?.id ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}

export function toTaskDto(
  t: Task & {
    assigneeAgent: Pick<Agent, 'id' | 'name' | 'model'> | null;
    dependsOn: Array<{ dependsOnId: string }>;
    createdBy: Pick<User, 'name'> | null;
  },
): TaskDto {
  return {
    id: t.id,
    title: t.title,
    description: t.description,
    state: t.state,
    assignee: t.assigneeAgent ? { id: t.assigneeAgent.id, name: t.assigneeAgent.name, model: t.assigneeAgent.model } : null,
    dependsOn: t.dependsOn.map((d) => d.dependsOnId),
    requiresApproval: t.requiresApproval,
    parentId: t.parentId,
    repositoryId: t.repositoryId,
    tokenBudget: t.tokenBudget,
    tokensUsed: t.tokensUsed,
    summary: (t.result as { summary?: string } | null)?.summary ?? null,
    failureReason: t.failureReason,
    reviewNote: t.reviewNote,
    attempt: t.attempt,
    createdBy: t.createdBy?.name ?? null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    startedAt: t.startedAt?.toISOString() ?? null,
    finishedAt: t.finishedAt?.toISOString() ?? null,
  };
}

export const taskInclude = {
  assigneeAgent: { select: { id: true, name: true, model: true } },
  dependsOn: { select: { dependsOnId: true } },
  createdBy: { select: { name: true } },
} as const;

export function toEventDto(e: TaskEvent & { agent: Pick<Agent, 'name'> | null }): TaskEventDto {
  return { id: e.id, kind: e.kind, message: e.message, agentName: e.agent?.name ?? null, data: (e.data ?? {}) as Record<string, unknown>, createdAt: e.createdAt.toISOString() };
}

export function toMessageDto(m: AgentMessage & { sender: Pick<Agent, 'name'> | null; receiver: Pick<Agent, 'name'> | null }): AgentMessageDto {
  return {
    id: m.id,
    type: m.type,
    sender: m.senderKind === 'system' ? 'October Dev' : (m.sender?.name ?? 'Removed agent'),
    receiver: m.receiver?.name ?? null,
    depth: m.depth,
    inReplyTo: m.inReplyToId,
    payload: (m.payload ?? {}) as Record<string, unknown>,
    createdAt: m.createdAt.toISOString(),
  };
}

export function toContextDto(
  e: ProjectContext & { createdBy: Pick<User, 'name'> | null; updatedByAgent: Pick<Agent, 'name'> | null },
): ContextEntryDto {
  return {
    id: e.id,
    kind: e.kind,
    key: e.key,
    title: e.title,
    content: e.content,
    version: e.version,
    approved: e.approved,
    author: e.updatedByAgent ? { type: 'agent', name: e.updatedByAgent.name } : e.createdBy ? { type: 'user', name: e.createdBy.name } : null,
    taskId: e.updatedByTaskId,
    updatedAt: e.updatedAt.toISOString(),
  };
}
