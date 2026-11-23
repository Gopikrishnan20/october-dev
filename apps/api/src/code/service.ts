import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Agent, CodeChange, Repository, Task, User } from '@prisma/client';
import type { ConnectRepositoryInput } from '@october/shared';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { logTaskEvent, notify, type EngineDeps } from '../agents/deps';
import type { MessageRouter } from '../agents/router';
import { SYSTEM_SENDER } from '../agents/router';
import { git, GitError } from './git';
import { GitHubApp } from './github';
import { runInSandbox, dockerAvailable } from './sandbox';
import { Workspaces, type Author } from './workspaces';
import { sandboxJobs } from '../lib/metrics';

const ACTIVE_CHANGE: CodeChange['status'][] = ['DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED'];
const MAX_FILES_PER_TASK = 200;

export function agentAuthor(agent: Pick<Agent, 'id' | 'name'>): Author {
  return { name: `${agent.name} (October Dev agent)`, email: `agent-${agent.id}@agents.october.invalid` };
}

export function branchFor(task: Pick<Task, 'id' | 'title'>): string {
  const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
  return `october/${slug}-${task.id.slice(-6)}`;
}

export function repoFullName(r: Pick<Repository, 'owner' | 'name'>) {
  return r.owner ? `${r.owner}/${r.name}` : r.name;
}

/**
 * Everything that touches repositories: workspaces, agent file tools, change
 * review, sandboxed tests, pull requests, merges and reverts.
 */
export class CodeService {
  readonly ws: Workspaces;
  readonly github: GitHubApp | null;
  router: MessageRouter | null = null;

  constructor(private readonly deps: EngineDeps) {
    const { env } = deps;
    this.github =
      env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY
        ? new GitHubApp(
            { appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'), webhookSecret: env.GITHUB_WEBHOOK_SECRET },
            deps.fetch ?? globalThis.fetch,
          )
        : null;
    this.ws = new Workspaces(env.DATA_DIR, (repo) => this.remoteFor(repo));
  }

  private async remoteFor(repo: Repository): Promise<{ url: string; authHeader?: string }> {
    if (repo.provider === 'github') {
      if (!this.github || !repo.installationId) throw new HttpError(503, 'GITHUB_NOT_CONFIGURED', 'GitHub App credentials are not configured on this server');
      return { url: `https://github.com/${repo.owner}/${repo.name}.git`, authHeader: await this.github.gitAuthHeader(repo.installationId) };
    }
    if (this.deps.env.ALLOW_LOCAL_GIT_REMOTES !== '1' || !repo.cloneUrl) {
      throw new HttpError(403, 'LOCAL_REMOTES_DISABLED', 'Plain git remotes are disabled on this server; connect a GitHub repository');
    }
    return { url: repo.cloneUrl };
  }

  // ------------------------------------------------------------------ repositories

  async connect(projectId: string, userId: string, input: ConnectRepositoryInput): Promise<Repository> {
    const { prisma, env } = this.deps;
    let data: { provider: string; owner: string; name: string; defaultBranch: string; installationId: string | null; cloneUrl: string | null };
    if (input.provider === 'github') {
      if (!this.github) throw new HttpError(503, 'GITHUB_NOT_CONFIGURED', 'GitHub App credentials are not configured on this server');
      const gh = await this.github.getRepo(input.installationId, input.owner, input.name);
      data = { provider: 'github', owner: input.owner, name: input.name, defaultBranch: gh.default_branch, installationId: input.installationId, cloneUrl: null };
    } else {
      if (env.ALLOW_LOCAL_GIT_REMOTES !== '1') throw forbidden('Plain git remotes are disabled on this server');
      if (/^[a-z]+:\/\/[^/]*@/i.test(input.cloneUrl)) throw badRequest('Remote URLs must not contain credentials');
      data = { provider: 'git', owner: '', name: input.name, defaultBranch: input.defaultBranch, installationId: null, cloneUrl: input.cloneUrl };
    }
    const repo = await prisma.repository.create({ data: { projectId, ...data, protectedBranches: [data.defaultBranch] } });
    try {
      await this.sync(repo);
    } catch (e) {
      await prisma.repository.delete({ where: { id: repo.id } });
      if (e instanceof GitError) throw badRequest(`Could not fetch the repository: ${e.stderr.split('\n').pop() ?? e.message}`);
      throw e;
    }
    await audit(prisma, { action: 'repository.connected', actorUserId: userId, projectId, targetType: 'repository', targetId: repo.id, metadata: { name: repoFullName(repo), provider: repo.provider } });
    return prisma.repository.findUniqueOrThrow({ where: { id: repo.id } });
  }

  async sync(repo: Repository): Promise<Repository> {
    const head = await this.ws.sync(repo);
    const updated = await this.deps.prisma.repository.update({ where: { id: repo.id }, data: { headSha: head, lastSyncedAt: new Date() } });
    notify(this.deps, repo.projectId, ['code']);
    return updated;
  }

  async repoInProject(projectId: string, repoId: string): Promise<Repository> {
    const repo = await this.deps.prisma.repository.findFirst({ where: { id: repoId, projectId } });
    if (!repo) throw notFound('Repository');
    return repo;
  }

  // ------------------------------------------------------------------ task workspaces

  /** Isolated branch + worktree for a task run; records a DRAFT change used for live conflict detection. */
  async prepareTask(task: Task, agent: Agent): Promise<{ path: string; branch: string; repo: Repository }> {
    const repo = await this.deps.prisma.repository.findUniqueOrThrow({ where: { id: task.repositoryId! } });
    const branch = branchFor(task);
    const { path, baseSha } = await this.ws.ensureWorktree(repo, task.id, branch);
    const existing = await this.deps.prisma.codeChange.findFirst({ where: { taskId: task.id, repositoryId: repo.id, status: { notIn: ['MERGED', 'ROLLED_BACK'] } } });
    if (existing) {
      await this.deps.prisma.codeChange.update({ where: { id: existing.id }, data: { status: 'DRAFT', agentId: agent.id } });
    } else {
      await this.deps.prisma.codeChange.create({
        data: { projectId: task.projectId, repositoryId: repo.id, taskId: task.id, agentId: agent.id, branch, baseSha, title: task.title, filesChanged: [] },
      });
    }
    notify(this.deps, task.projectId, ['code']);
    return { path, branch, repo };
  }

  private async draftFor(task: Task) {
    return this.deps.prisma.codeChange.findFirst({ where: { taskId: task.id, status: 'DRAFT' } });
  }

  // ------------------------------------------------------------------ agent tools

  async toolListFiles(task: Task, dir?: string): Promise<string> {
    const entries = await this.ws.listWorktree(this.ws.worktreePath(task.id), dir);
    if (!entries.length) return dir ? `No files in ${dir}` : 'The repository is empty.';
    return entries.map((e) => `${e.type === 'dir' ? 'dir ' : 'file'}  ${e.path}${e.size !== null ? `  (${e.size} bytes)` : ''}`).join('\n');
  }

  async toolReadFile(task: Task, path: string): Promise<string> {
    const content = await this.ws.readWorktreeFile(this.ws.worktreePath(task.id), path);
    return content === null ? `File not found: ${path}` : content;
  }

  async toolWriteFile(task: Task, agent: Agent, path: string, content: string | null): Promise<string> {
    const wt = this.ws.worktreePath(task.id);
    const draft = await this.draftFor(task);
    if (draft && !draft.filesChanged.includes(path) && draft.filesChanged.length >= MAX_FILES_PER_TASK) {
      return `Refused: this task already changed ${MAX_FILES_PER_TASK} files.`;
    }
    if (content === null) {
      if (!(await this.ws.deleteWorktreeFile(wt, path))) return `File not found: ${path}`;
    } else {
      await this.ws.writeWorktreeFile(wt, path, content);
    }
    if (draft && !draft.filesChanged.includes(path)) {
      await this.deps.prisma.codeChange.update({ where: { id: draft.id }, data: { filesChanged: { push: path } } });
    }
    notify(this.deps, task.projectId, ['code']);
    const warning = await this.checkOverlap(task, agent, path);
    return `${content === null ? 'Deleted' : 'Wrote'} ${path}.${warning ? `\nWarning: ${warning}` : ''}`;
  }

  /** Another unmerged change in the same repo touching the same file → CONFLICT_DETECTED (non-blocking; merge is the real gate). */
  private async checkOverlap(task: Task, agent: Agent, path: string): Promise<string | null> {
    const other = await this.deps.prisma.codeChange.findFirst({
      where: { repositoryId: task.repositoryId, taskId: { not: task.id }, status: { in: ACTIVE_CHANGE }, filesChanged: { has: path } },
      include: { agent: { select: { name: true } } },
    });
    if (!other?.taskId) return null;
    const who = other.agent?.name ?? 'another agent';
    await this.router?.send({
      projectId: task.projectId,
      taskId: task.id,
      senderAgentId: SYSTEM_SENDER,
      receiverAgentId: agent.id,
      type: 'CONFLICT_DETECTED',
      payload: { paths: [path], otherTaskId: other.taskId, detail: `${agent.name} and ${who} are both changing ${path} on different branches.` },
    });
    return `${who} is also changing ${path} in another task. Coordinate with message_agent to avoid a merge conflict.`;
  }

  async toolRunTests(task: Task, agent: Agent): Promise<string> {
    const repo = await this.deps.prisma.repository.findUniqueOrThrow({ where: { id: task.repositoryId! } });
    if (!repo.testCommand) return 'No test command is configured for this repository; ask a project admin to set one.';
    const job = await this.createJob(repo, { taskId: task.id, agentId: agent.id, codeChangeId: null, triggeredBy: agent.id });
    await this.executeJob(job.id);
    const done = await this.deps.prisma.executionJob.findUniqueOrThrow({ where: { id: job.id }, include: { logs: { orderBy: { id: 'desc' }, take: 60 } } });
    const tail = done.logs.reverse().map((l) => l.line).join('\n');
    return `Tests ${done.status === 'SUCCEEDED' ? 'passed' : done.status === 'TIMED_OUT' ? 'timed out' : 'failed'} (exit ${done.exitCode ?? 'n/a'}).\nLast output:\n${tail}`;
  }

  // ------------------------------------------------------------------ finishing a task

  /** Commits the agent's work, pushes its branch, and opens the change for review. Null if no code changed. */
  async finalizeTask(task: Task, agent: Agent, summary: string): Promise<CodeChange | null> {
    const { prisma } = this.deps;
    const repo = await prisma.repository.findUniqueOrThrow({ where: { id: task.repositoryId! } });
    const wt = this.ws.worktreePath(task.id);
    const cc = await prisma.codeChange.findFirst({ where: { taskId: task.id, status: 'DRAFT' } });
    if (!cc) return null;
    await this.ws.commitAll(wt, `${task.title}\n\n${summary.slice(0, 2000)}\n\nTask: ${task.id}`, agentAuthor(agent));
    const target = `refs/remotes/origin/${repo.defaultBranch}`;
    const head = await this.ws.revParse(repo, `refs/heads/${cc.branch}`);
    const base = (await git(['merge-base', target, head], { cwd: this.ws.mirrorPath(repo.id) })).stdout.trim();
    if (base === head) {
      await prisma.codeChange.delete({ where: { id: cc.id } });
      notify(this.deps, task.projectId, ['code']);
      return null;
    }
    const { diff, files } = await this.ws.diff(repo, target, head);
    const { conflicts } = await this.ws.mergeTree(repo, target, head);
    let pushed = true;
    try {
      // Agent branches are never protected; protected branches are only written by human-approved merges.
      await this.ws.push(repo, `refs/heads/${cc.branch}`, cc.branch, { force: true });
    } catch (e) {
      pushed = false;
      await logTaskEvent(this.deps, task, 'error', `Could not push ${cc.branch}: ${e instanceof Error ? e.message : 'unknown error'}`, {}, agent.id);
    }
    const updated = await prisma.codeChange.update({
      where: { id: cc.id },
      data: { status: 'IN_REVIEW', baseSha: base, headSha: head, diff, filesChanged: files, conflictPaths: conflicts, summary: summary.slice(0, 8000), title: task.title },
    });
    await logTaskEvent(this.deps, task, 'note', `Committed ${files.length} file(s) on ${cc.branch}${pushed ? ' and pushed' : ''}; waiting for code review${conflicts.length ? ` (conflicts: ${conflicts.join(', ')})` : ''}`, { codeChangeId: cc.id }, agent.id);
    notify(this.deps, task.projectId, ['code']);
    return updated;
  }

  /**
   * Local agents push their own branch (with their owner's git credentials). This fetches it,
   * checks it is the task's branch, and opens it for review exactly like an API agent's change.
   */
  async registerPushedBranch(task: Task, agent: Agent, branch: string, summary: string): Promise<CodeChange | null> {
    const { prisma } = this.deps;
    const repo = await prisma.repository.findUniqueOrThrow({ where: { id: task.repositoryId! } });
    const expected = branchFor(task);
    if (branch !== expected) throw badRequest(`Push your work to the task branch "${expected}" (got "${branch}")`);
    if (repo.protectedBranches.includes(branch)) throw forbidden('That branch is protected');
    await this.sync(repo);
    const ref = `refs/remotes/origin/${branch}`;
    const exists = await git(['rev-parse', '--verify', '--quiet', ref], { cwd: this.ws.mirrorPath(repo.id), okCodes: [1] });
    if (exists.code !== 0) throw badRequest(`Branch "${branch}" was not found on the remote. Push it first: git push -u origin ${branch}`);
    const target = `refs/remotes/origin/${repo.defaultBranch}`;
    const head = await this.ws.revParse(repo, ref);
    const base = (await git(['merge-base', target, head], { cwd: this.ws.mirrorPath(repo.id) })).stdout.trim();
    if (base === head) return null;
    const { diff, files } = await this.ws.diff(repo, target, head);
    const { conflicts } = await this.ws.mergeTree(repo, target, head);
    const data = { status: 'IN_REVIEW' as const, branch, baseSha: base, headSha: head, diff, filesChanged: files, conflictPaths: conflicts, summary: summary.slice(0, 8000), title: task.title, agentId: agent.id };
    const existing = await prisma.codeChange.findFirst({ where: { taskId: task.id, status: { notIn: ['MERGED', 'ROLLED_BACK'] } } });
    const cc = existing
      ? await prisma.codeChange.update({ where: { id: existing.id }, data })
      : await prisma.codeChange.create({ data: { ...data, projectId: task.projectId, repositoryId: repo.id, taskId: task.id } });
    await logTaskEvent(this.deps, task, 'note', `Received ${files.length} changed file(s) on ${branch}; waiting for code review${conflicts.length ? ` (conflicts: ${conflicts.join(', ')})` : ''}`, { codeChangeId: cc.id }, agent.id);
    notify(this.deps, task.projectId, ['code']);
    return cc;
  }

  // ------------------------------------------------------------------ sandboxed execution

  async createJob(repo: Repository, link: { taskId: string | null; agentId: string | null; codeChangeId: string | null; triggeredBy: string }) {
    const cc = link.codeChangeId ? await this.deps.prisma.codeChange.findUnique({ where: { id: link.codeChangeId } }) : null;
    return this.deps.prisma.executionJob.create({
      data: {
        projectId: repo.projectId,
        taskId: link.taskId,
        agentId: link.agentId,
        codeChangeId: link.codeChangeId,
        triggeredBy: link.triggeredBy,
        kind: 'test',
        image: repo.sandboxImage,
        command: [repo.setupCommand, repo.testCommand].filter(Boolean),
        limits: { memory: '1g', cpus: 1, pids: 256, network: 'none', timeoutMs: this.deps.env.SANDBOX_TIMEOUT_MS, sha: cc?.headSha ?? null, repositoryId: repo.id },
      },
    });
  }

  async requestTests(projectId: string, ccId: string, userId: string) {
    const cc = await this.changeInProject(projectId, ccId);
    const repo = await this.deps.prisma.repository.findUniqueOrThrow({ where: { id: cc.repositoryId! } });
    if (!repo.testCommand) throw badRequest('Set a test command for this repository first');
    if (!cc.headSha) throw conflict('This change has no commits yet');
    const job = await this.createJob(repo, { taskId: cc.taskId, agentId: null, codeChangeId: cc.id, triggeredBy: userId });
    await this.deps.queue.enqueueExec(job.id);
    notify(this.deps, projectId, ['code']);
    return job;
  }

  /** Runs setup (with network) then tests (no network) in a throwaway copy of the code. */
  async executeJob(jobId: string): Promise<void> {
    const { prisma, env } = this.deps;
    const claimed = await prisma.executionJob.updateMany({ where: { id: jobId, status: 'QUEUED' }, data: { status: 'RUNNING', startedAt: new Date() } });
    if (claimed.count !== 1) return;
    const job = await prisma.executionJob.findUniqueOrThrow({ where: { id: jobId } });
    const limits = job.limits as { repositoryId: string; sha: string | null };
    const repo = await prisma.repository.findUniqueOrThrow({ where: { id: limits.repositoryId } });
    const scratch = join(env.DATA_DIR, 'sandbox', job.id);
    let seq = 0;
    const buffer: Array<{ jobId: string; stream: string; line: string }> = [];
    const flush = async () => {
      if (!buffer.length) return;
      await prisma.executionLog.createMany({ data: buffer.splice(0) });
      notify(this.deps, job.projectId, ['code']);
    };
    const log = (stream: string, line: string) => {
      buffer.push({ jobId: job.id, stream, line });
      if (++seq % 50 === 0) void flush();
    };
    const finish = async (status: 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT', exitCode: number | null) => {
      await flush();
      await prisma.executionJob.update({ where: { id: job.id }, data: { status, exitCode, finishedAt: new Date() } });
      sandboxJobs.inc({ status });
      if (job.taskId) {
        const t = await prisma.task.findUnique({ where: { id: job.taskId } });
        if (t) await logTaskEvent(this.deps, t, 'note', `Sandbox tests ${status.toLowerCase().replace('_', ' ')} (exit ${exitCode ?? 'n/a'})`, { jobId: job.id }, job.agentId);
      }
      notify(this.deps, job.projectId, ['code']);
    };
    try {
      if (env.SANDBOX_ENABLED !== '1' || !(await dockerAvailable())) {
        log('system', 'Sandbox execution is unavailable: Docker is not running or SANDBOX_ENABLED is off.');
        return finish('FAILED', null);
      }
      // Build a disposable copy of exactly the code under test; the mirror and worktrees are never mounted.
      await mkdir(join(env.DATA_DIR, 'sandbox'), { recursive: true });
      if (job.codeChangeId && limits.sha) {
        const tmp = join(env.DATA_DIR, 'sandbox', `${job.id}-src`);
        await git(['worktree', 'add', '--detach', '--quiet', tmp, limits.sha], { cwd: this.ws.mirrorPath(repo.id) });
        try {
          await this.ws.snapshot(tmp, scratch);
        } finally {
          await git(['worktree', 'remove', '--force', tmp], { cwd: this.ws.mirrorPath(repo.id), okCodes: [128] }).catch(() => undefined);
        }
      } else if (job.taskId) {
        await this.ws.snapshot(this.ws.worktreePath(job.taskId), scratch);
      } else {
        log('system', 'Nothing to test');
        return finish('FAILED', null);
      }
      const steps: Array<{ cmd: string; network: 'none' | 'bridge'; label: string }> = [];
      if (repo.setupCommand) steps.push({ cmd: repo.setupCommand, network: 'bridge', label: 'setup (network allowed)' });
      steps.push({ cmd: repo.testCommand, network: 'none', label: 'tests (no network)' });
      for (const s of steps) {
        log('system', `$ ${s.cmd}    # ${s.label}, image ${repo.sandboxImage}`);
        const r = await runInSandbox({ image: repo.sandboxImage, command: s.cmd, workdir: scratch, network: s.network, timeoutMs: env.SANDBOX_TIMEOUT_MS, onLine: log });
        if (r.timedOut) return finish('TIMED_OUT', r.exitCode);
        if (r.exitCode !== 0) return finish('FAILED', r.exitCode);
      }
      return finish('SUCCEEDED', 0);
    } catch (e) {
      log('system', `Job error: ${e instanceof Error ? e.message : 'unknown'}`);
      return finish('FAILED', null);
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ review, PRs, merge, revert

  async changeInProject(projectId: string, ccId: string) {
    const cc = await this.deps.prisma.codeChange.findFirst({ where: { id: ccId, projectId } });
    if (!cc) throw notFound('Change');
    return cc;
  }

  private async latestTest(ccId: string) {
    return this.deps.prisma.executionJob.findFirst({ where: { codeChangeId: ccId }, orderBy: { createdAt: 'desc' } });
  }

  /** Merge gate: approved, no conflicts with the current target, and passing tests when a test command exists. */
  async assertMergeable(cc: CodeChange, repo: Repository) {
    if (cc.status !== 'APPROVED') throw conflict('Only approved changes can be merged');
    await this.sync(repo);
    const target = `refs/remotes/origin/${repo.defaultBranch}`;
    const head = await this.ws.resolveRef(repo, cc.branch);
    const { conflicts } = await this.ws.mergeTree(repo, target, head);
    if (conflicts.length) {
      await this.deps.prisma.codeChange.update({ where: { id: cc.id }, data: { conflictPaths: conflicts } });
      throw new HttpError(409, 'MERGE_CONFLICT', `This change conflicts with ${repo.defaultBranch} in: ${conflicts.join(', ')}. Request changes so the agent can rebase.`);
    }
    if (repo.testCommand) {
      const t = await this.latestTest(cc.id);
      const sha = (t?.limits as { sha?: string } | undefined)?.sha;
      if (!t || t.status !== 'SUCCEEDED' || sha !== cc.headSha) throw new HttpError(409, 'TESTS_REQUIRED', 'Run the tests on the latest commit and get a passing result before merging');
    }
  }

  async openPullRequest(projectId: string, ccId: string, user: User) {
    const cc = await this.changeInProject(projectId, ccId);
    const repo = await this.deps.prisma.repository.findUniqueOrThrow({ where: { id: cc.repositoryId! } });
    if (repo.provider !== 'github' || !this.github || !repo.installationId) throw badRequest('Pull requests are only available for GitHub repositories');
    if (!['IN_REVIEW', 'APPROVED'].includes(cc.status)) throw conflict('Only changes in review or approved can be opened as pull requests');
    const existing = await this.deps.prisma.pullRequest.findFirst({ where: { codeChangeId: cc.id, state: 'open' } });
    if (existing) return existing;
    await this.ws.push(repo, `refs/heads/${cc.branch}`, cc.branch, { force: true });
    const task = cc.taskId ? await this.deps.prisma.task.findUnique({ where: { id: cc.taskId } }) : null;
    const pr = await this.github.createPullRequest(repo.installationId, repo.owner, repo.name, {
      head: cc.branch,
      base: repo.defaultBranch,
      title: cc.title || task?.title || cc.branch,
      body: `${cc.summary}\n\n---\nOpened from October Dev by ${user.name}.`,
    });
    const row = await this.deps.prisma.pullRequest.create({
      data: { projectId, repositoryId: repo.id, codeChangeId: cc.id, number: pr.number, url: pr.html_url, state: pr.state },
    });
    await audit(this.deps.prisma, { action: 'code.pr_opened', actorUserId: user.id, projectId, targetType: 'code_change', targetId: cc.id, metadata: { number: pr.number } });
    notify(this.deps, projectId, ['code']);
    return row;
  }

  async merge(projectId: string, ccId: string, user: User) {
    const { prisma } = this.deps;
    const cc = await this.changeInProject(projectId, ccId);
    const repo = await prisma.repository.findUniqueOrThrow({ where: { id: cc.repositoryId! } });
    await this.assertMergeable(cc, repo);
    let sha: string;
    if (repo.provider === 'github') {
      const pr = (await prisma.pullRequest.findFirst({ where: { codeChangeId: cc.id, state: 'open' } })) ?? (await this.openPullRequest(projectId, ccId, user));
      const res = await this.github!.mergePullRequest(repo.installationId!, repo.owner, repo.name, pr.number, `Merge ${cc.branch}: ${cc.title}`);
      if (!res.merged) throw conflict('GitHub did not merge the pull request');
      sha = res.sha;
      await prisma.pullRequest.update({ where: { id: pr.id }, data: { state: 'merged' } });
      await this.sync(repo);
    } else {
      const author = { name: user.name, email: user.email };
      sha = await this.ws.createMergeCommit(repo, `refs/remotes/origin/${repo.defaultBranch}`, await this.ws.resolveRef(repo, cc.branch), `Merge ${cc.branch}: ${cc.title}`, author);
      try {
        await this.ws.push(repo, sha, repo.defaultBranch);
      } catch (e) {
        throw new HttpError(409, 'TARGET_MOVED', `Could not update ${repo.defaultBranch} (it may have changed). Try again. ${e instanceof Error ? e.message : ''}`);
      }
      await this.sync(repo);
    }
    await prisma.codeChange.update({ where: { id: cc.id }, data: { status: 'MERGED', mergeCommitSha: sha } });
    if (cc.taskId) await this.ws.removeWorktree(repo, cc.taskId);
    await audit(prisma, { action: 'code.merged', actorUserId: user.id, projectId, targetType: 'code_change', targetId: cc.id, metadata: { sha, branch: cc.branch, into: repo.defaultBranch } });
    notify(this.deps, projectId, ['code', 'tasks']);
    return sha;
  }

  async revert(projectId: string, ccId: string, user: User) {
    const { prisma } = this.deps;
    const cc = await this.changeInProject(projectId, ccId);
    if (cc.status !== 'MERGED' || !cc.mergeCommitSha) throw conflict('Only merged changes can be reverted');
    const repo = await prisma.repository.findUniqueOrThrow({ where: { id: cc.repositoryId! } });
    await this.sync(repo);
    const author = { name: user.name, email: user.email };
    const sha = await this.ws.createRevertCommit(repo, `refs/remotes/origin/${repo.defaultBranch}`, cc.mergeCommitSha, `Revert "${cc.title}"\n\nReverts ${cc.mergeCommitSha} (${cc.branch}).`, author);
    let prUrl: string | null = null;
    if (repo.provider === 'github') {
      // Protected branches on GitHub are updated through a pull request, not a direct push.
      const branch = `october/revert-${cc.mergeCommitSha.slice(0, 8)}`;
      await this.ws.push(repo, sha, branch, { force: true });
      const pr = await this.github!.createPullRequest(repo.installationId!, repo.owner, repo.name, { head: branch, base: repo.defaultBranch, title: `Revert "${cc.title}"`, body: `Reverts ${cc.mergeCommitSha}. Requested in October Dev by ${user.name}.` });
      await prisma.pullRequest.create({ data: { projectId, repositoryId: repo.id, codeChangeId: cc.id, number: pr.number, url: pr.html_url, state: pr.state } });
      prUrl = pr.html_url;
    } else {
      await this.ws.push(repo, sha, repo.defaultBranch);
      await this.sync(repo);
      await prisma.codeChange.update({ where: { id: cc.id }, data: { status: 'ROLLED_BACK', revertCommitSha: sha } });
    }
    await audit(prisma, { action: 'code.reverted', actorUserId: user.id, projectId, targetType: 'code_change', targetId: cc.id, metadata: { sha, prUrl } });
    notify(this.deps, projectId, ['code']);
    return { sha, prUrl };
  }

  /** GitHub webhook: keep PR state and the mirror in sync with what happened on GitHub. */
  async handleWebhook(event: string, payload: Record<string, unknown>) {
    const { prisma } = this.deps;
    const repoInfo = payload.repository as { name?: string; owner?: { login?: string } } | undefined;
    if (!repoInfo?.name || !repoInfo.owner?.login) return;
    const repos = await prisma.repository.findMany({ where: { provider: 'github', owner: repoInfo.owner.login, name: repoInfo.name } });
    if (event === 'pull_request') {
      const pr = payload.pull_request as { number: number; merged?: boolean; merge_commit_sha?: string | null; state: string } | undefined;
      if (!pr) return;
      for (const repo of repos) {
        const row = await prisma.pullRequest.findUnique({ where: { repositoryId_number: { repositoryId: repo.id, number: pr.number } } });
        if (!row) continue;
        const state = pr.merged ? 'merged' : pr.state;
        await prisma.pullRequest.update({ where: { id: row.id }, data: { state } });
        if (pr.merged && row.codeChangeId) {
          const cc = await prisma.codeChange.findUnique({ where: { id: row.codeChangeId } });
          if (cc && cc.status !== 'MERGED' && cc.status !== 'ROLLED_BACK') {
            await prisma.codeChange.update({ where: { id: cc.id }, data: { status: 'MERGED', mergeCommitSha: pr.merge_commit_sha ?? null } });
          } else if (cc?.status === 'MERGED' && cc.mergeCommitSha && row.url && pr.merge_commit_sha && cc.mergeCommitSha !== pr.merge_commit_sha) {
            // A merged revert PR for this change.
            await prisma.codeChange.update({ where: { id: cc.id }, data: { status: 'ROLLED_BACK', revertCommitSha: pr.merge_commit_sha } });
          }
        }
        notify(this.deps, repo.projectId, ['code']);
      }
    } else if (event === 'push') {
      for (const repo of repos) await this.sync(repo).catch(() => undefined);
    }
  }
}
