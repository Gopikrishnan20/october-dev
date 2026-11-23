import { rm } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CodeChange, ExecutionJob, PullRequest, Repository } from '@prisma/client';
import {
  BranchNameSchema,
  ConnectRepositoryInput,
  RepoPathSchema,
  RepositorySettingsInput,
  ReviewCodeChangeInput,
  can,
  type CodeChangeDetailDto,
  type CodeChangeDto,
  type ExecutionJobDto,
  type FileDto,
  type RepositoryDto,
} from '@october/shared';
import { requireUser } from '../auth/session';
import { requireProjectPermission } from '../auth/access';
import { HttpError, badRequest, conflict, forbidden, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';
import { notify } from '../agents/deps';
import { repoFullName } from '../code/service';
import { verifyWebhookSignature } from '../code/github';
import { GitError } from '../code/git';

const P = z.object({ projectId: z.string().min(1) });
const PR = P.extend({ repoId: z.string().min(1) });
const PC = P.extend({ changeId: z.string().min(1) });
const RefSchema = z.union([BranchNameSchema, z.string().regex(/^[0-9a-f]{40}$/)]);
const MAX_DIFF_FILES = 40;

export function toRepoDto(r: Repository): RepositoryDto {
  return {
    id: r.id,
    provider: r.provider === 'git' ? 'git' : 'github',
    owner: r.owner,
    name: r.name,
    fullName: repoFullName(r),
    defaultBranch: r.defaultBranch,
    installationId: r.installationId,
    cloneUrl: r.cloneUrl,
    protectedBranches: r.protectedBranches,
    sandboxImage: r.sandboxImage,
    setupCommand: r.setupCommand,
    testCommand: r.testCommand,
    headSha: r.headSha,
    lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null,
  };
}

type ChangeRow = CodeChange & {
  repository: Repository | null;
  task: { id: string; title: string } | null;
  agent: { id: string; name: string } | null;
  reviewedBy: { name: string } | null;
  pullRequests: PullRequest[];
  jobs: ExecutionJob[];
};

const changeInclude = {
  repository: true,
  task: { select: { id: true, title: true } },
  agent: { select: { id: true, name: true } },
  reviewedBy: { select: { name: true } },
  pullRequests: { orderBy: { createdAt: 'desc' as const }, take: 1 },
  jobs: { orderBy: { createdAt: 'desc' as const }, take: 1 },
};

function toChangeDto(c: ChangeRow): CodeChangeDto {
  const pr = c.pullRequests[0];
  const job = c.jobs[0];
  return {
    id: c.id,
    title: c.title || c.branch,
    summary: c.summary,
    status: c.status,
    branch: c.branch,
    baseSha: c.baseSha,
    headSha: c.headSha,
    filesChanged: c.filesChanged,
    conflictPaths: c.conflictPaths,
    repository: c.repository
      ? { id: c.repository.id, fullName: repoFullName(c.repository), defaultBranch: c.repository.defaultBranch, provider: c.repository.provider === 'git' ? 'git' : 'github' }
      : { id: '', fullName: '(removed)', defaultBranch: '', provider: 'git' },
    task: c.task,
    agent: c.agent,
    reviewedBy: c.reviewedBy?.name ?? null,
    reviewNote: c.reviewNote,
    pullRequest: pr ? { number: pr.number, url: pr.url, state: pr.state } : null,
    mergeCommitSha: c.mergeCommitSha,
    revertCommitSha: c.revertCommitSha,
    lastTest: job ? { id: job.id, status: job.status, exitCode: job.exitCode } : null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

function toJobDto(j: ExecutionJob & { logs?: Array<{ stream: string; line: string }> }): ExecutionJobDto {
  return {
    id: j.id,
    kind: j.kind,
    status: j.status,
    image: j.image,
    command: j.command,
    exitCode: j.exitCode,
    codeChangeId: j.codeChangeId,
    taskId: j.taskId,
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    finishedAt: j.finishedAt?.toISOString() ?? null,
    ...(j.logs ? { logs: j.logs.map((l) => ({ stream: l.stream, line: l.line })) } : {}),
  };
}

/** Git failures caused by user input become 400s instead of 500s. */
function gitToHttp(e: unknown): never {
  if (e instanceof GitError) throw badRequest(e.message.replace(/^git \w+ failed: /, ''));
  throw e;
}

export async function codeRoutes(app: FastifyInstance) {
  const { prisma } = app.deps;
  const code = app.engine.code;
  const deps = app.engine.deps;

  // ---------------------------------------------------------------- repositories

  app.get('/projects/:projectId/repositories', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const repos = await prisma.repository.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
    return {
      repositories: repos.map(toRepoDto),
      capabilities: { github: !!code.github, localRemotes: app.deps.env.ALLOW_LOCAL_GIT_REMOTES === '1', sandbox: app.deps.env.SANDBOX_ENABLED === '1' },
    };
  });

  app.post('/projects/:projectId/repositories', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.update');
    const input = parse(ConnectRepositoryInput, req.body);
    const repo = await code.connect(projectId, user.id, input);
    notify(deps, projectId, ['code']);
    return reply.status(201).send({ repository: toRepoDto(repo) });
  });

  app.patch('/projects/:projectId/repositories/:repoId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.update');
    const repo = await code.repoInProject(projectId, repoId);
    const input = parse(RepositorySettingsInput, req.body);
    if (!input.protectedBranches.includes(repo.defaultBranch)) input.protectedBranches.push(repo.defaultBranch);
    const updated = await prisma.repository.update({ where: { id: repo.id }, data: input });
    // Sandbox commands are a security boundary: always audit who changed them.
    await audit(prisma, { action: 'repository.settings_changed', actorUserId: user.id, projectId, targetType: 'repository', targetId: repo.id, metadata: { ...input } });
    notify(deps, projectId, ['code']);
    return { repository: toRepoDto(updated) };
  });

  app.post('/projects/:projectId/repositories/:repoId/sync', async (req) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'task.create');
    const repo = await code.repoInProject(projectId, repoId);
    return { repository: toRepoDto(await code.sync(repo).catch(gitToHttp)) };
  });

  app.delete('/projects/:projectId/repositories/:repoId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.update');
    const repo = await code.repoInProject(projectId, repoId);
    const busy = await prisma.task.count({ where: { repositoryId: repo.id, state: { in: ['ASSIGNED', 'RUNNING'] } } });
    if (busy) throw conflict('Agents are working in this repository. Cancel their tasks first.');
    await prisma.repository.delete({ where: { id: repo.id } });
    await rm(code.ws.mirrorPath(repo.id), { recursive: true, force: true }).catch(() => undefined);
    await audit(prisma, { action: 'repository.disconnected', actorUserId: user.id, projectId, targetType: 'repository', targetId: repo.id });
    notify(deps, projectId, ['code']);
    return reply.status(204).send();
  });

  app.get('/projects/:projectId/repositories/:repoId/branches', async (req) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const repo = await code.repoInProject(projectId, repoId);
    const changes = await prisma.codeChange.findMany({ where: { repositoryId: repo.id, status: { notIn: ['ROLLED_BACK'] } }, select: { branch: true, status: true } });
    return { defaultBranch: repo.defaultBranch, agentBranches: changes };
  });

  app.get('/projects/:projectId/repositories/:repoId/tree', async (req) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const q = parse(z.object({ ref: RefSchema.optional(), path: RepoPathSchema.optional() }), req.query);
    const repo = await code.repoInProject(projectId, repoId);
    const ref = /^[0-9a-f]{40}$/.test(q.ref ?? '') ? q.ref! : await code.ws.resolveRef(repo, q.ref ?? repo.defaultBranch).catch(gitToHttp);
    return { ref: q.ref ?? repo.defaultBranch, entries: await code.ws.listTree(repo, ref, q.path).catch(gitToHttp) };
  });

  app.get('/projects/:projectId/repositories/:repoId/file', async (req) => {
    const { user } = requireUser(req);
    const { projectId, repoId } = parse(PR, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const q = parse(z.object({ ref: RefSchema.optional(), path: RepoPathSchema }), req.query);
    const repo = await code.repoInProject(projectId, repoId);
    const ref = /^[0-9a-f]{40}$/.test(q.ref ?? '') ? q.ref! : await code.ws.resolveRef(repo, q.ref ?? repo.defaultBranch).catch(gitToHttp);
    const blob = await code.ws.readBlob(repo, ref, q.path).catch(gitToHttp);
    if (!blob) throw notFound('File');
    const file: FileDto = { path: q.path, ref: q.ref ?? repo.defaultBranch, ...blob };
    return { file };
  });

  // ---------------------------------------------------------------- code changes

  app.get('/projects/:projectId/code-changes', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const rows = await prisma.codeChange.findMany({ where: { projectId }, include: changeInclude, orderBy: { updatedAt: 'desc' }, take: 200 });
    return { changes: rows.map(toChangeDto) };
  });

  app.get('/projects/:projectId/code-changes/:changeId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const c = await prisma.codeChange.findFirst({ where: { id: changeId, projectId }, include: changeInclude });
    if (!c) throw notFound('Change');
    const files: CodeChangeDetailDto['files'] = [];
    if (c.repository && c.baseSha && c.headSha) {
      for (const path of c.filesChanged.slice(0, MAX_DIFF_FILES)) {
        const [before, after] = await Promise.all([code.ws.readBlob(c.repository, c.baseSha, path), code.ws.readBlob(c.repository, c.headSha, path)]);
        files.push({ path, before: before && !before.binary ? before.content : null, after: after && !after.binary ? after.content : null, binary: !!(before?.binary || after?.binary) });
      }
    }
    const dto: CodeChangeDetailDto = { ...toChangeDto(c), diff: c.diff, files };
    return dto;
  });

  app.post('/projects/:projectId/code-changes/:changeId/review', async (req) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    const { role } = await requireProjectPermission(prisma, user.id, projectId, 'code.review');
    const input = parse(ReviewCodeChangeInput, req.body);
    // Approving also releases dependent tasks, so it needs the same authority as task approval.
    if (input.decision === 'approve' && !can(role, 'task.approve')) throw forbidden('Only admins and owners can approve changes');
    const cc = await code.changeInProject(projectId, changeId);
    if (!['IN_REVIEW', 'APPROVED'].includes(cc.status)) throw conflict(`This change is ${cc.status.toLowerCase().replace('_', ' ')}`);
    const status = input.decision === 'approve' ? 'APPROVED' : input.decision === 'reject' ? 'REJECTED' : 'CHANGES_REQUESTED';
    await prisma.codeChange.update({ where: { id: cc.id }, data: { status, reviewedById: user.id, reviewNote: input.note ?? null } });
    if (cc.taskId) {
      const task = await prisma.task.findUnique({ where: { id: cc.taskId } });
      if (task?.state === 'WAITING_APPROVAL') {
        if (input.decision === 'approve') await app.engine.orchestrator.review(task.id, projectId, user.id, 'approve', input.note);
        else await app.engine.orchestrator.review(task.id, projectId, user.id, 'reject', input.decision === 'reject' ? `Code rejected${input.note ? `: ${input.note}` : ''}` : (input.note ?? 'Changes requested'));
      }
    }
    await audit(prisma, { action: `code.${input.decision}`, actorUserId: user.id, projectId, targetType: 'code_change', targetId: cc.id });
    notify(deps, projectId, ['code', 'tasks']);
    return { ok: true };
  });

  app.post('/projects/:projectId/code-changes/:changeId/tests', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'code.review');
    const job = await code.requestTests(projectId, changeId, user.id);
    await audit(prisma, { action: 'code.tests_requested', actorUserId: user.id, projectId, targetType: 'execution_job', targetId: job.id });
    return reply.status(202).send({ job: toJobDto(job) });
  });

  app.post('/projects/:projectId/code-changes/:changeId/pull-request', async (req) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'code.review');
    const pr = await code.openPullRequest(projectId, changeId, user);
    return { pullRequest: { number: pr.number, url: pr.url, state: pr.state } };
  });

  app.post('/projects/:projectId/code-changes/:changeId/merge', async (req) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    // Only humans with merge rights can update a protected branch; agents have no route here.
    await requireProjectPermission(prisma, user.id, projectId, 'code.merge');
    const sha = await code.merge(projectId, changeId, user).catch(gitToHttp);
    return { mergeCommitSha: sha };
  });

  app.post('/projects/:projectId/code-changes/:changeId/revert', async (req) => {
    const { user } = requireUser(req);
    const { projectId, changeId } = parse(PC, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'code.merge');
    return code.revert(projectId, changeId, user).catch(gitToHttp);
  });

  // ---------------------------------------------------------------- sandbox jobs

  app.get('/projects/:projectId/jobs', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(P, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const q = parse(z.object({ codeChangeId: z.string().optional(), taskId: z.string().optional() }), req.query);
    const jobs = await prisma.executionJob.findMany({
      where: { projectId, ...(q.codeChangeId ? { codeChangeId: q.codeChangeId } : {}), ...(q.taskId ? { taskId: q.taskId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { jobs: jobs.map((j) => toJobDto(j)) };
  });

  app.get('/projects/:projectId/jobs/:jobId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, jobId } = parse(P.extend({ jobId: z.string().min(1) }), req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const job = await prisma.executionJob.findFirst({ where: { id: jobId, projectId }, include: { logs: { orderBy: { id: 'asc' }, take: 5000 } } });
    if (!job) throw notFound('Job');
    return { job: toJobDto(job) };
  });

  // ---------------------------------------------------------------- GitHub webhook (signature-verified)

  await app.register(async (r) => {
    // HMAC must be computed over the exact bytes GitHub sent.
    r.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    r.post('/webhooks/github', { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }, async (req, reply) => {
      const secret = app.deps.env.GITHUB_WEBHOOK_SECRET;
      if (!secret) throw new HttpError(503, 'WEBHOOK_NOT_CONFIGURED', 'GitHub webhooks are not configured');
      const raw = req.body as Buffer;
      if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.headers['x-hub-signature-256'] as string | undefined, secret)) {
        throw new HttpError(401, 'BAD_SIGNATURE', 'Invalid webhook signature');
      }
      const event = String(req.headers['x-github-event'] ?? '');
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        throw badRequest('Invalid JSON');
      }
      await code.handleWebhook(event, payload);
      return reply.status(204).send();
    });
  });
}
