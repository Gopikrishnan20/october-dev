import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateAgentInput,
  CreateTaskInput,
  PlanInput,
  ReviewTaskInput,
  UpdateAgentInput,
  UpdateTaskInput,
  UpsertContextInput,
  can,
  type TaskDetailDto,
} from '@october/shared';
import { requireUser } from '../auth/session';
import { requireProjectPermission } from '../auth/access';
import { badRequest, conflict, forbidden, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';
import { loadOwnCredential } from '../ai/credentials';
import { notify } from '../agents/deps';
import { taskInclude, toAgentDto, toContextDto, toEventDto, toMessageDto, toTaskDto } from '../agents/dto';

const P = z.object({ projectId: z.string().min(1) });
const PA = P.extend({ agentId: z.string().min(1) });
const PT = P.extend({ taskId: z.string().min(1) });
const PC = P.extend({ entryId: z.string().min(1) });

export async function collabRoutes(app: FastifyInstance) {
  const { prisma } = app.deps;
  const engine = app.engine;
  const deps = engine.deps;

  const agentInclude = (viewerFilter = true) => ({
    owner: { select: { id: true, name: true } },
    credential: { select: { label: true } },
    tasksAssigned: viewerFilter ? { where: { state: 'RUNNING' as const }, select: { id: true }, take: 1 } : undefined,
  });

  // ---------------------------------------------------------------- agents

  app.get('/projects/:projectId/agents', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const agents = await prisma.agent.findMany({ where: { projectId }, include: agentInclude(), orderBy: { createdAt: 'asc' } });
    return { agents: agents.map((a) => toAgentDto(a, user.id)) };
  });

  app.post('/projects/:projectId/agents', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'agent.register');
    const input = parse(CreateAgentInput, req.body);
    // Agents can only run on their owner's own key.
    const cred = await loadOwnCredential(prisma, user.id, input.credentialId);
    const dup = await prisma.agent.findFirst({ where: { projectId, name: { equals: input.name, mode: 'insensitive' } } });
    if (dup) throw conflict(`An agent named "${dup.name}" already exists in this project`);
    const agent = await prisma.agent.create({
      data: { projectId, ownerId: user.id, credentialId: cred.id, provider: cred.provider, name: input.name, model: input.model, systemPrompt: input.systemPrompt, maxSteps: input.maxSteps },
      include: agentInclude(),
    });
    await audit(prisma, { action: 'agent.registered', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id, metadata: { name: agent.name, provider: agent.provider, model: agent.model } });
    notify(deps, projectId, ['agents']);
    return reply.status(201).send({ agent: toAgentDto(agent, user.id) });
  });

  app.patch('/projects/:projectId/agents/:agentId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, agentId } = parse(PA, req.params);
    const { role } = await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const agent = await prisma.agent.findFirst({ where: { id: agentId, projectId } });
    if (!agent) throw notFound('Agent');
    const input = parse(UpdateAgentInput, req.body);
    const isOwner = agent.ownerId === user.id;
    const onlyDisable = Object.keys(input).every((k) => k === 'disabled');
    // Owners configure their agents; admins may only disable/enable someone else's.
    if (!isOwner && !(onlyDisable && can(role, 'member.remove'))) throw forbidden('Only the agent’s owner can change it');
    let credentialId = agent.credentialId;
    let provider = agent.provider;
    if (input.credentialId) {
      const cred = await loadOwnCredential(prisma, user.id, input.credentialId);
      credentialId = cred.id;
      provider = cred.provider;
    }
    const updated = await prisma.agent.update({
      where: { id: agent.id },
      data: {
        credentialId,
        provider,
        ...(input.model ? { model: input.model } : {}),
        ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
        ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
        ...(input.disabled !== undefined ? { status: input.disabled ? 'DISABLED' : 'IDLE' } : {}),
      },
      include: agentInclude(),
    });
    await audit(prisma, { action: 'agent.updated', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id, metadata: { fields: Object.keys(input) } });
    notify(deps, projectId, ['agents']);
    return { agent: toAgentDto(updated, user.id) };
  });

  app.delete('/projects/:projectId/agents/:agentId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, agentId } = parse(PA, req.params);
    const { role } = await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const agent = await prisma.agent.findFirst({ where: { id: agentId, projectId } });
    if (!agent) throw notFound('Agent');
    if (agent.ownerId !== user.id && !can(role, 'member.remove')) throw forbidden('Only the owner or an admin can remove an agent');
    const running = await prisma.task.count({ where: { assigneeAgentId: agent.id, state: { in: ['ASSIGNED', 'RUNNING'] } } });
    if (running) throw conflict('This agent is running a task. Cancel it first.');
    await prisma.agent.delete({ where: { id: agent.id } });
    await audit(prisma, { action: 'agent.removed', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id, metadata: { name: agent.name } });
    notify(deps, projectId, ['agents', 'tasks']);
    return reply.status(204).send();
  });

  // ---------------------------------------------------------------- tasks

  async function assertAgentInProject(projectId: string, agentId: string | null | undefined) {
    if (!agentId) return;
    const n = await prisma.agent.count({ where: { id: agentId, projectId } });
    if (!n) throw badRequest('That agent is not part of this project');
  }

  async function assertRepoInProject(projectId: string, repoId: string | null | undefined) {
    if (!repoId) return;
    if (!(await prisma.repository.count({ where: { id: repoId, projectId } }))) throw badRequest('That repository is not connected to this project');
  }

  app.get('/projects/:projectId/tasks', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    // Bounded: the board is for active work; very old tasks are pruned from the view.
    const tasks = await prisma.task.findMany({ where: { projectId }, include: taskInclude, orderBy: [{ createdAt: 'desc' }], take: 500 });
    tasks.reverse();
    return { tasks: tasks.map(toTaskDto) };
  });

  app.post('/projects/:projectId/tasks', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.create');
    const input = parse(CreateTaskInput, req.body);
    await assertAgentInProject(projectId, input.assigneeAgentId);
    await assertRepoInProject(projectId, input.repositoryId);
    await engine.orchestrator.assertValidDependencies(projectId, null, input.dependsOn);
    if (input.parentId && !(await prisma.task.count({ where: { id: input.parentId, projectId } }))) throw badRequest('Unknown parent task');
    const task = await prisma.task.create({
      data: {
        projectId,
        title: input.title,
        description: input.description,
        assigneeAgentId: input.assigneeAgentId,
        requiresApproval: input.requiresApproval,
        tokenBudget: input.tokenBudget,
        parentId: input.parentId,
        repositoryId: input.repositoryId,
        createdById: user.id,
        dependsOn: { create: [...new Set(input.dependsOn)].map((dependsOnId) => ({ dependsOnId })) },
      },
      include: taskInclude,
    });
    await audit(prisma, { action: 'task.created', actorUserId: user.id, projectId, targetType: 'task', targetId: task.id, metadata: { title: task.title } });
    notify(deps, projectId, ['tasks']);
    return reply.status(201).send({ task: toTaskDto(task) });
  });

  app.get('/projects/:projectId/tasks/:taskId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const task = await prisma.task.findFirst({ where: { id: taskId, projectId }, include: taskInclude });
    if (!task) throw notFound('Task');
    const [events, messages] = await Promise.all([
      prisma.taskEvent.findMany({ where: { taskId }, include: { agent: { select: { name: true } } }, orderBy: { createdAt: 'asc' }, take: 500 }),
      prisma.agentMessage.findMany({
        where: { taskId },
        include: { sender: { select: { name: true } }, receiver: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
        take: 500,
      }),
    ]);
    const dto: TaskDetailDto = { task: toTaskDto(task), events: events.map(toEventDto), messages: messages.map(toMessageDto) };
    return dto;
  });

  app.patch('/projects/:projectId/tasks/:taskId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.create');
    const input = parse(UpdateTaskInput, req.body);
    const task = await prisma.task.findFirst({ where: { id: taskId, projectId } });
    if (!task) throw notFound('Task');
    if (['ASSIGNED', 'RUNNING'].includes(task.state)) throw conflict('Cancel the task before editing it');
    if (input.assigneeAgentId !== undefined) await assertAgentInProject(projectId, input.assigneeAgentId);
    if (input.repositoryId !== undefined) await assertRepoInProject(projectId, input.repositoryId);
    if (input.dependsOn) await engine.orchestrator.assertValidDependencies(projectId, taskId, input.dependsOn);
    const updated = await prisma.$transaction(async (tx) => {
      if (input.dependsOn) {
        await tx.taskDependency.deleteMany({ where: { taskId } });
        await tx.taskDependency.createMany({ data: [...new Set(input.dependsOn)].map((dependsOnId) => ({ taskId, dependsOnId })) });
      }
      const { dependsOn: _d, ...rest } = input;
      return tx.task.update({ where: { id: taskId }, data: rest, include: taskInclude });
    });
    notify(deps, projectId, ['tasks'], taskId);
    return { task: toTaskDto(updated) };
  });

  app.delete('/projects/:projectId/tasks/:taskId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.create');
    const task = await prisma.task.findFirst({ where: { id: taskId, projectId } });
    if (!task) throw notFound('Task');
    if (['ASSIGNED', 'RUNNING'].includes(task.state)) throw conflict('Cancel the task before deleting it');
    await prisma.task.delete({ where: { id: taskId } });
    await audit(prisma, { action: 'task.deleted', actorUserId: user.id, projectId, targetType: 'task', targetId: taskId, metadata: { title: task.title } });
    notify(deps, projectId, ['tasks']);
    return reply.status(204).send();
  });

  app.post('/projects/:projectId/tasks/:taskId/run', async (req) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'agent.run');
    const t = await engine.orchestrator.requestRun(taskId, projectId);
    await audit(prisma, { action: 'task.run_requested', actorUserId: user.id, projectId, targetType: 'task', targetId: taskId });
    const task = await prisma.task.findUniqueOrThrow({ where: { id: t.id }, include: taskInclude });
    return { task: toTaskDto(task) };
  });

  app.post('/projects/:projectId/tasks/:taskId/cancel', async (req) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.assign');
    if (!(await prisma.task.count({ where: { id: taskId, projectId } }))) throw notFound('Task');
    await engine.orchestrator.cancel(taskId, projectId, `Cancelled by ${user.name}`);
    await audit(prisma, { action: 'task.cancelled', actorUserId: user.id, projectId, targetType: 'task', targetId: taskId });
    return { ok: true };
  });

  app.post('/projects/:projectId/tasks/:taskId/review', async (req) => {
    const { user } = requireUser(req);
    const { projectId, taskId } = parse(PT, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.approve');
    const input = parse(ReviewTaskInput, req.body);
    await engine.orchestrator.review(taskId, projectId, user.id, input.decision, input.note);
    await audit(prisma, { action: input.decision === 'approve' ? 'task.approved' : 'task.rejected', actorUserId: user.id, projectId, targetType: 'task', targetId: taskId });
    return { ok: true };
  });

  app.post('/projects/:projectId/plan', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'agent.run');
    const input = parse(PlanInput, req.body);
    const { parent, tasks } = await engine.planner.plan(projectId, user.id, input.goal, input.plannerAgentId);
    await audit(prisma, { action: 'task.planned', actorUserId: user.id, projectId, targetType: 'task', targetId: parent.id, metadata: { tasks: tasks.length } });
    const rows = await prisma.task.findMany({ where: { id: { in: [parent.id, ...tasks.map((t) => t.id)] } }, include: taskInclude, orderBy: { createdAt: 'asc' } });
    return reply.status(201).send({ parentId: parent.id, tasks: rows.map(toTaskDto) });
  });

  // ---------------------------------------------------------------- shared context

  const contextInclude = { createdBy: { select: { name: true } }, updatedByAgent: { select: { name: true } } } as const;

  app.get('/projects/:projectId/context', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const entries = await prisma.projectContext.findMany({ where: { projectId }, include: contextInclude, orderBy: [{ kind: 'asc' }, { key: 'asc' }] });
    return { entries: entries.map(toContextDto) };
  });

  app.put('/projects/:projectId/context', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.create');
    const input = parse(UpsertContextInput, req.body);
    // Human-written entries are trusted and approved; they also take ownership back from agents.
    const entry = await prisma.projectContext.upsert({
      where: { projectId_kind_key: { projectId, kind: input.kind, key: input.key } },
      update: { title: input.title, content: input.content, version: { increment: 1 }, approved: true, approvedById: user.id, createdById: user.id, updatedByAgentId: null, updatedByTaskId: null },
      create: { projectId, ...input, approved: true, approvedById: user.id, createdById: user.id },
      include: contextInclude,
    });
    await audit(prisma, { action: 'context.updated', actorUserId: user.id, projectId, targetType: 'context', targetId: entry.id, metadata: { key: entry.key } });
    notify(deps, projectId, ['context']);
    return { entry: toContextDto(entry) };
  });

  app.post('/projects/:projectId/context/:entryId/approve', async (req) => {
    const { user } = requireUser(req);
    const { projectId, entryId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.approve');
    const res = await prisma.projectContext.updateMany({ where: { id: entryId, projectId }, data: { approved: true, approvedById: user.id } });
    if (!res.count) throw notFound('Context entry');
    await audit(prisma, { action: 'context.approved', actorUserId: user.id, projectId, targetType: 'context', targetId: entryId });
    notify(deps, projectId, ['context']);
    return { ok: true };
  });

  app.delete('/projects/:projectId/context/:entryId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, entryId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.approve');
    const entry = await prisma.projectContext.findFirst({ where: { id: entryId, projectId } });
    if (!entry) throw notFound('Context entry');
    if (entry.kind === 'DESCRIPTION' && entry.key === 'overview') throw badRequest('The project overview is edited in project settings');
    await prisma.projectContext.delete({ where: { id: entryId } });
    notify(deps, projectId, ['context']);
    return reply.status(204).send();
  });
}
