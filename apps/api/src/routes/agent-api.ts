import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Agent, PrismaClient } from '@prisma/client';
import { CreateLocalAgentInput, LOCAL_TOOL_NAMES, can, type AgentTokenDto, type CreatedAgentTokenDto } from '@october/shared';
import { requireUser } from '../auth/session';
import { getProjectAccess, requireProjectPermission } from '../auth/access';
import { HttpError, conflict, forbidden, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';
import { sha256 } from '../lib/crypto';
import { notify } from '../agents/deps';
import { toAgentDto } from '../agents/dto';

const TOKEN_PREFIX = 'oda_';
const SEEN_THROTTLE_MS = 30_000;

declare module 'fastify' {
  interface FastifyRequest {
    agentAuth: { agent: Agent; userId: string; tokenId: string } | null;
  }
}

function toTokenDto(t: { id: string; prefix: string; lastUsedAt: Date | null; revokedAt: Date | null; createdAt: Date }): AgentTokenDto {
  return { id: t.id, prefix: t.prefix, lastUsedAt: t.lastUsedAt?.toISOString() ?? null, revokedAt: t.revokedAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString() };
}

async function issueToken(prisma: PrismaClient, agentId: string, userId: string) {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const row = await prisma.agentAccessToken.create({ data: { agentId, userId, tokenHash: sha256(token), prefix: token.slice(0, 12) } });
  return { token, row };
}

/**
 * Two groups of routes:
 *  - /projects/:id/agents/local… (browser session): create local agents and manage their tokens.
 *  - /agent-api/… (Bearer token): what the October MCP server calls from the owner's machine.
 */
export async function agentApiRoutes(app: FastifyInstance) {
  const { prisma, env } = app.deps;
  const local = app.engine.local;
  const deps = app.engine.deps;
  const mcpInfo = () => ({ command: 'node', args: [env.MCP_SERVER_PATH], url: env.API_PUBLIC_URL ?? `${env.WEB_ORIGIN}/api` });

  // ---------------------------------------------------------------- session routes (browser)

  app.post('/projects/:projectId/agents/local', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(z.object({ projectId: z.string().min(1) }), req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'agent.register');
    const input = parse(CreateLocalAgentInput, req.body);
    const dup = await prisma.agent.findFirst({ where: { projectId, name: { equals: input.name, mode: 'insensitive' } } });
    if (dup) throw conflict(`An agent named "${dup.name}" already exists in this project`);
    const agent = await prisma.agent.create({
      data: {
        projectId,
        ownerId: user.id,
        name: input.name,
        runtime: 'local',
        localTool: input.tool,
        provider: input.tool === 'codex' ? 'openai' : 'anthropic',
        model: input.modelLabel,
        systemPrompt: input.systemPrompt,
      },
      include: { owner: { select: { id: true, name: true } }, credential: { select: { label: true } } },
    });
    const { token, row } = await issueToken(prisma, agent.id, user.id);
    await audit(prisma, { action: 'agent.registered', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id, metadata: { name: agent.name, runtime: 'local', tool: input.tool } });
    notify(deps, projectId, ['agents']);
    const created: CreatedAgentTokenDto = { token, tokenInfo: toTokenDto(row), mcp: mcpInfo() };
    return reply.status(201).send({ agent: toAgentDto(agent, user.id), ...created });
  });

  const P = z.object({ projectId: z.string().min(1), agentId: z.string().min(1) });
  async function ownLocalAgent(req: FastifyRequest, allowAdmin = false) {
    const { user } = requireUser(req);
    const { projectId, agentId } = parse(P, req.params);
    const access = await getProjectAccess(prisma, user.id, projectId);
    if (!access) throw notFound('Project');
    const agent = await prisma.agent.findFirst({ where: { id: agentId, projectId, runtime: 'local' } });
    if (!agent) throw notFound('Local agent');
    if (agent.ownerId !== user.id && !(allowAdmin && can(access.role, 'member.remove'))) throw forbidden('Only the agent’s owner can manage its tokens');
    return { user, agent, projectId };
  }

  app.get('/projects/:projectId/agents/:agentId/tokens', async (req) => {
    const { agent } = await ownLocalAgent(req);
    const rows = await prisma.agentAccessToken.findMany({ where: { agentId: agent.id }, orderBy: { createdAt: 'desc' } });
    return { tokens: rows.map(toTokenDto), mcp: mcpInfo() };
  });

  app.post('/projects/:projectId/agents/:agentId/tokens', async (req, reply) => {
    const { user, agent, projectId } = await ownLocalAgent(req);
    const { token, row } = await issueToken(prisma, agent.id, user.id);
    await audit(prisma, { action: 'agent.token_created', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id });
    const created: CreatedAgentTokenDto = { token, tokenInfo: toTokenDto(row), mcp: mcpInfo() };
    return reply.status(201).send(created);
  });

  app.delete('/projects/:projectId/agents/:agentId/tokens/:tokenId', async (req, reply) => {
    const { user, agent, projectId } = await ownLocalAgent(req, true);
    const { tokenId } = parse(z.object({ tokenId: z.string().min(1) }), req.params);
    const res = await prisma.agentAccessToken.updateMany({ where: { id: tokenId, agentId: agent.id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!res.count) throw notFound('Token');
    await audit(prisma, { action: 'agent.token_revoked', actorUserId: user.id, projectId, targetType: 'agent', targetId: agent.id });
    return reply.status(204).send();
  });

  // ---------------------------------------------------------------- token routes (the MCP server)

  await app.register(async (r) => {
    r.decorateRequest('agentAuth', null);
    r.addHook('onRequest', async (req) => {
      const header = req.headers.authorization ?? '';
      const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (!raw.startsWith(TOKEN_PREFIX)) throw new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed agent token');
      const tok = await prisma.agentAccessToken.findUnique({ where: { tokenHash: sha256(raw) }, include: { agent: true } });
      if (!tok || tok.revokedAt || tok.agent.runtime !== 'local') throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or revoked agent token');
      if (tok.agent.status === 'DISABLED') throw forbidden(`${tok.agent.name} was disabled`);
      // The owner must still be a developer (or above) on the project.
      const access = await getProjectAccess(prisma, tok.userId, tok.agent.projectId);
      if (!access || !can(access.role, 'agent.run')) throw forbidden('You no longer have developer access to this project');
      const now = new Date();
      if (!tok.agent.lastSeenAt || now.getTime() - tok.agent.lastSeenAt.getTime() > SEEN_THROTTLE_MS) {
        await prisma.agent.update({ where: { id: tok.agent.id }, data: { lastSeenAt: now } });
        await prisma.agentAccessToken.update({ where: { id: tok.id }, data: { lastUsedAt: now } });
        notify(deps, tok.agent.projectId, ['agents']);
      }
      req.agentAuth = { agent: tok.agent, userId: tok.userId, tokenId: tok.id };
    });
    const me = (req: FastifyRequest) => req.agentAuth!.agent;
    const limit = { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => req.agentAuth?.tokenId ?? req.ip } };
    const TaskP = z.object({ taskId: z.string().min(1) });

    r.get('/agent-api/whoami', { config: limit }, async (req) => {
      const agent = me(req);
      const project = await prisma.project.findUniqueOrThrow({ where: { id: agent.projectId }, select: { id: true, name: true } });
      const owner = await prisma.user.findUniqueOrThrow({ where: { id: req.agentAuth!.userId }, select: { name: true } });
      return { agent: { id: agent.id, name: agent.name, tool: LOCAL_TOOL_NAMES[agent.localTool === 'codex' ? 'codex' : 'claude-code'], model: agent.model }, owner: owner.name, project };
    });

    r.get('/agent-api/tasks', { config: limit }, async (req) => ({ tasks: await local.listTasks(me(req)) }));

    r.post('/agent-api/tasks/:taskId/start', { config: limit }, async (req) => {
      const { taskId } = parse(TaskP, req.params);
      const { task, brief } = await local.start(me(req), taskId);
      return { task: { id: task.id, title: task.title, state: task.state }, brief };
    });

    r.post('/agent-api/tasks/:taskId/progress', { config: limit }, async (req) => {
      const { taskId } = parse(TaskP, req.params);
      const { message } = parse(z.object({ message: z.string().min(1).max(1000) }), req.body);
      return local.progress(me(req), taskId, message);
    });

    r.post('/agent-api/tools/:name', { config: limit }, async (req) => {
      const { name } = parse(z.object({ name: z.string().min(1).max(40) }), req.params);
      const body = parse(z.object({ taskId: z.string().optional(), input: z.record(z.unknown()).default({}) }), req.body ?? {});
      const out = await local.tool(me(req), name, body.input, body.taskId);
      return { output: out.output, trusted: out.trusted };
    });

    r.get('/agent-api/messages', { config: limit }, async (req) => {
      const { open, replies } = await local.inbox(me(req));
      return {
        open: open.map((m) => ({ id: m.id, type: m.type, from: m.sender?.name ?? 'October Dev', task: m.task.title, taskState: m.task.state, payload: m.payload, createdAt: m.createdAt.toISOString() })),
        replies: replies.map((m) => ({ id: m.id, type: m.type, from: m.sender?.name ?? 'unknown', inReplyTo: m.inReplyTo?.payload ?? null, payload: m.payload, createdAt: m.createdAt.toISOString() })),
      };
    });

    r.post('/agent-api/messages/:messageId/reply', { config: limit }, async (req) => {
      const { messageId } = parse(z.object({ messageId: z.string().min(1) }), req.params);
      const body = parse(z.object({ text: z.string().min(1).max(8000), verdict: z.enum(['approve', 'request_changes', 'comment']).optional() }), req.body);
      return local.reply(me(req), messageId, body.text, body.verdict);
    });

    r.post('/agent-api/tasks/:taskId/complete', { config: limit }, async (req) => {
      const { taskId } = parse(TaskP, req.params);
      const body = parse(z.object({ summary: z.string().min(1).max(8000), branch: z.string().min(1).max(200).optional() }), req.body);
      return local.complete(me(req), taskId, body.summary, body.branch);
    });

    r.post('/agent-api/tasks/:taskId/fail', { config: limit }, async (req) => {
      const { taskId } = parse(TaskP, req.params);
      const { reason } = parse(z.object({ reason: z.string().min(1).max(2000) }), req.body);
      return local.fail(me(req), taskId, reason);
    });
  });
}
