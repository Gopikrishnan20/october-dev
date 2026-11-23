import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync, createVerify, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentContext, AgentMessage, ModelInfo, ProviderId } from '@october/shared';
import { BaseProvider, type ProviderFactory, type RawEvent } from '@october/providers';
import { dockerArgs, dockerAvailable } from '../src/code/sandbox';
import { GitHubApp, verifyWebhookSignature } from '../src/code/github';
import { makeApp, signUp, verify, type TestCtx } from './helpers';

// ------------------------------------------------------------------ scripted agents (same pattern as collab tests)
type Step = { text?: string; tools?: Array<[string, Record<string, unknown>]> };
type Script = (a: { messages: AgentMessage[]; step: number }) => Step;
const scripts = new Map<string, Script>();
const prompts = new Map<string, AgentMessage[][]>();

class ScriptedProvider extends BaseProvider {
  readonly name = 'scripted';
  constructor(readonly id: ProviderId, private readonly key: string) {
    super({ maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 });
  }
  async validateCredentials() {
    return true;
  }
  async listModels(): Promise<ModelInfo[]> {
    return [];
  }
  protected async *streamOnce(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<RawEvent> {
    const step = messages.filter((m) => m.role === 'assistant').length + 1;
    prompts.set(this.key, [...(prompts.get(this.key) ?? []), messages.map((m) => ({ ...m }))]);
    const out = scripts.get(this.key)!({ messages, step });
    yield {
      type: 'final',
      toolRequests: (out.tools ?? []).map(([name, input], i) => ({ id: `c${step}_${i}`, name, input })),
      stopReason: out.tools?.length ? 'tool_use' : 'end',
      usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, reported: true },
      model: ctx.model,
    };
  }
}
const factory: ProviderFactory = (p, key) => new ScriptedProvider(p, key);

// ------------------------------------------------------------------ a real git "remote" on disk
const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
let root: string;
let remote: string;

function makeRemote(name: string): string {
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed, { recursive: true });
  g(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), '# ShopFlow\n');
  mkdirSync(join(seed, 'src'));
  writeFileSync(join(seed, 'src', 'shared.ts'), 'export const VERSION = 1;\n');
  g(seed, 'add', '-A');
  g(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '-q', '-m', 'initial');
  const bare = join(root, `${name}.git`);
  g(root, 'clone', '-q', '--bare', seed, bare);
  return bare;
}

let ctx: TestCtx;
let docker = false;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'october-code-'));
  remote = makeRemote('shop');
  ctx = await makeApp(
    {
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      ALLOW_LOCAL_GIT_REMOTES: '1',
      DATA_DIR: join(root, 'data'),
      SANDBOX_TIMEOUT_MS: '120000',
    },
    { providers: factory },
  );
  docker = await dockerAvailable();
}, 120_000);
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => prompts.clear());

// ------------------------------------------------------------------ helpers
type Member = Awaited<ReturnType<typeof signUp>>;
async function project(tag: string, remoteUrl = remote) {
  const owner = await signUp(ctx.app, `${tag}-o`);
  const orgId = (await owner.c.get('/orgs')).body.organizations[0].id;
  const projectId = (await owner.c.post('/projects', { organizationId: orgId, name: 'Shop', slug: `c-${tag}` })).body.project.id as string;
  const repo = await owner.c.post(`/projects/${projectId}/repositories`, { provider: 'git', name: 'shopflow', cloneUrl: remoteUrl, defaultBranch: 'main' });
  expect(repo.status).toBe(201);
  return { owner, projectId, repoId: repo.body.repository.id as string };
}
async function addMember(owner: Member, projectId: string, tag: string, role = 'DEVELOPER') {
  const m = await signUp(ctx.app, tag);
  await verify(ctx, m.c, m.email);
  const inv = await owner.c.post(`/projects/${projectId}/invitations`, { email: m.email, role });
  await m.c.post('/invitations/accept', { token: inv.body.invitation.acceptUrl.split('token=')[1] });
  return m;
}
async function agent(m: Member, projectId: string, name: string, script: Script) {
  const key = `script-${name}-${randomBytes(3).toString('hex')}`;
  scripts.set(key, script);
  const cred = await m.c.post('/me/credentials', { provider: 'anthropic', label: name, apiKey: key, validate: false });
  const res = await m.c.post(`/projects/${projectId}/agents`, { name, credentialId: cred.body.credential.id, model: 'm' });
  return { id: res.body.agent.id as string, key };
}
async function runTask(m: Member, projectId: string, body: Record<string, unknown>) {
  const t = await m.c.post(`/projects/${projectId}/tasks`, body);
  expect(t.status).toBe(201);
  await m.c.post(`/projects/${projectId}/tasks/${t.body.task.id}/run`);
  await ctx.queue.drain();
  return t.body.task.id as string;
}
const changes = async (m: Member, projectId: string) => (await m.c.get(`/projects/${projectId}/code-changes`)).body.changes as any[];
const task = async (m: Member, projectId: string, id: string) => (await m.c.get(`/projects/${projectId}/tasks/${id}`)).body.task;
const remoteFile = (bare: string, ref: string, path: string) => {
  try {
    return g(bare, 'show', `${ref}:${path}`);
  } catch {
    return null;
  }
};
const writeAndDone = (files: Record<string, string>, summary = 'done'): Script => ({ step }) =>
  step === 1 ? { tools: Object.entries(files).map(([path, content]) => ['write_file', { path, content }] as [string, Record<string, unknown>]) } : { tools: [['complete_task', { summary }]] };

// ------------------------------------------------------------------ tests

describe('repositories', () => {
  it('connects a repo, browses its tree and files, and rejects unsafe paths', async () => {
    const { owner, projectId, repoId } = await project('browse');
    const tree = await owner.c.get(`/projects/${projectId}/repositories/${repoId}/tree`);
    expect(tree.body.entries.map((e: any) => [e.path, e.type])).toEqual([
      ['src', 'dir'],
      ['README.md', 'file'],
    ]);
    const sub = await owner.c.get(`/projects/${projectId}/repositories/${repoId}/tree?path=src`);
    expect(sub.body.entries[0].path).toBe('src/shared.ts');
    const file = await owner.c.get(`/projects/${projectId}/repositories/${repoId}/file?path=README.md`);
    expect(file.body.file).toMatchObject({ content: '# ShopFlow\n', binary: false });
    expect((await owner.c.get(`/projects/${projectId}/repositories/${repoId}/file?path=../../etc/passwd`)).status).toBe(400);
    expect((await owner.c.get(`/projects/${projectId}/repositories/${repoId}/file?path=.git/config`)).status).toBe(400);
    expect((await owner.c.get(`/projects/${projectId}/repositories/${repoId}/file?path=nope.txt`)).status).toBe(404);
    expect((await owner.c.get(`/projects/${projectId}/repositories/${repoId}/tree?ref=--upload-pack=x`)).status).toBe(400);
  });

  it('only admins connect repos or change sandbox commands; credentials in URLs are refused', async () => {
    const { owner, projectId, repoId } = await project('repoperm');
    const dev = await addMember(owner, projectId, 'repoperm-d');
    expect((await dev.c.post(`/projects/${projectId}/repositories`, { provider: 'git', name: 'x', cloneUrl: remote })).status).toBe(403);
    const settings = { sandboxImage: 'alpine:3.20', setupCommand: '', testCommand: 'echo hi', protectedBranches: [] };
    expect((await dev.c.patch(`/projects/${projectId}/repositories/${repoId}`, settings)).status).toBe(403);
    const ok = await owner.c.patch(`/projects/${projectId}/repositories/${repoId}`, settings);
    expect(ok.body.repository.protectedBranches).toEqual(['main']); // default branch is always protected
    expect((await owner.c.post(`/projects/${projectId}/repositories`, { provider: 'git', name: 'y', cloneUrl: 'https://user:pass@example.test/r.git' })).status).toBe(400);
  });
});

describe('agent coding in isolated branches', () => {
  it('writes code on its own branch, pushes it, and opens a change for review without touching main', async () => {
    const { owner, projectId, repoId } = await project('flow');
    const a = await agent(owner, projectId, 'Claude', ({ step }) => {
      if (step === 1) return { tools: [['list_files', {}], ['read_file', { path: 'src/shared.ts' }]] };
      if (step === 2)
        return {
          tools: [
            ['write_file', { path: 'src/auth.ts', content: 'export function signIn() {\n  return true;\n}\n' }],
            ['write_file', { path: 'README.md', content: '# ShopFlow\n\nNow with auth.\n' }],
            ['write_file', { path: '../escape.txt', content: 'x' }],
            ['write_file', { path: '.git/hooks/pre-commit', content: 'x' }],
          ],
        };
      return { tools: [['complete_task', { summary: 'Added sign-in' }]] };
    });
    const t = await runTask(owner, projectId, { title: 'Build auth', assigneeAgentId: a.id, repositoryId: repoId });

    // The agent saw the repository (as untrusted data) and its tool results.
    const last = prompts.get(a.key)!.at(-1)!;
    const tools = last.filter((m) => m.role === 'tool');
    expect(tools[0]!.content).toMatch(/dir\s+src/);
    expect(tools[0]!.trusted).toBe(false);
    expect(tools[1]!.content).toBe('export const VERSION = 1;\n');
    expect(tools[4]!.content).toMatch(/Invalid arguments for write_file/);
    expect(tools[5]!.content).toMatch(/Invalid arguments for write_file/);

    expect((await task(owner, projectId, t)).state).toBe('WAITING_APPROVAL');
    const [cc] = await changes(owner, projectId);
    expect(cc).toMatchObject({ status: 'IN_REVIEW', filesChanged: ['README.md', 'src/auth.ts'], conflictPaths: [] });
    expect(cc.branch).toMatch(/^october\/build-auth-/);

    // Branch pushed to the remote; main untouched; commit authored by the agent identity.
    expect(remoteFile(remote, cc.branch, 'src/auth.ts')).toContain('signIn');
    expect(remoteFile(remote, 'main', 'src/auth.ts')).toBeNull();
    expect(g(remote, 'log', '-1', '--format=%an', cc.branch)).toBe('Claude (October Dev agent)');
    expect(remoteFile(remote, 'main', '../escape.txt')).toBeNull();

    const detail = (await owner.c.get(`/projects/${projectId}/code-changes/${cc.id}`)).body;
    expect(detail.diff).toContain('+export function signIn()');
    expect(detail.files.find((f: any) => f.path === 'README.md')).toMatchObject({ before: '# ShopFlow\n', after: '# ShopFlow\n\nNow with auth.\n' });
    expect(detail.files.find((f: any) => f.path === 'src/auth.ts').before).toBeNull();
  });

  it('a task that changes nothing completes without a code change', async () => {
    const { owner, projectId, repoId } = await project('noop');
    const a = await agent(owner, projectId, 'Reader', () => ({ tools: [['complete_task', { summary: 'Nothing to change' }]] }));
    const t = await runTask(owner, projectId, { title: 'Look around', assigneeAgentId: a.id, repositoryId: repoId });
    expect((await task(owner, projectId, t)).state).toBe('COMPLETED');
    expect(await changes(owner, projectId)).toHaveLength(0);
  });
});

describe('review, merge and rollback', () => {
  it('enforces review permissions, retries on the same branch after requested changes, then merges and reverts', async () => {
    const bare = makeRemote('merge');
    const { owner, projectId, repoId } = await project('merge', bare);
    const dev = await addMember(owner, projectId, 'merge-d');
    let attempt = 0;
    const a = await agent(owner, projectId, 'Claude', ({ step, messages }) => {
      if (step === 1) {
        attempt += 1;
        if (attempt === 1) return { tools: [['write_file', { path: 'src/cart.ts', content: 'export const cart = [];\n' }]] };
        // Second attempt: the file from the first attempt is still on the branch.
        expect(messages.some((m) => m.content.includes('Reviewer feedback') && m.content.includes('add a total'))).toBe(true);
        return { tools: [['read_file', { path: 'src/cart.ts' }], ['write_file', { path: 'src/cart.ts', content: 'export const cart = [];\nexport const total = 0;\n' }]] };
      }
      return { tools: [['complete_task', { summary: `cart v${attempt}` }]] };
    });
    const downstream = await agent(owner, projectId, 'GPT', () => ({ tools: [['complete_task', { summary: 'used cart' }]] }));
    const t = await owner.c.post(`/projects/${projectId}/tasks`, { title: 'Cart', assigneeAgentId: a.id, repositoryId: repoId });
    const t2 = await owner.c.post(`/projects/${projectId}/tasks`, { title: 'Checkout', assigneeAgentId: downstream.id, dependsOn: [t.body.task.id] });
    await owner.c.post(`/projects/${projectId}/tasks/${t2.body.task.id}/run`);
    await owner.c.post(`/projects/${projectId}/tasks/${t.body.task.id}/run`);
    await ctx.queue.drain();
    let [cc] = await changes(owner, projectId);

    // Developers can request changes but not approve; nobody can merge before approval.
    expect((await dev.c.post(`/projects/${projectId}/code-changes/${cc.id}/review`, { decision: 'approve' })).status).toBe(403);
    expect((await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`)).status).toBe(409);
    expect((await dev.c.post(`/projects/${projectId}/code-changes/${cc.id}/review`, { decision: 'request_changes', note: 'add a total' })).status).toBe(200);
    expect((await task(owner, projectId, t.body.task.id)).state).toBe('FAILED');

    await owner.c.post(`/projects/${projectId}/tasks/${t.body.task.id}/run`);
    await ctx.queue.drain();
    [cc] = await changes(owner, projectId);
    expect(cc.status).toBe('IN_REVIEW');
    const readBack = prompts.get(a.key)!.at(-1)!.find((m) => m.role === 'tool');
    expect(readBack?.content).toBe('export const cart = [];\n');

    expect((await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/review`, { decision: 'approve' })).status).toBe(200);
    await ctx.queue.drain();
    expect((await task(owner, projectId, t.body.task.id)).state).toBe('COMPLETED');
    expect((await task(owner, projectId, t2.body.task.id)).state).toBe('COMPLETED');

    // Only admins merge; the merge lands on main as a two-parent merge commit.
    expect((await dev.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`)).status).toBe(403);
    const merged = await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`);
    expect(merged.status).toBe(200);
    expect(remoteFile(bare, 'main', 'src/cart.ts')).toContain('total');
    expect(g(bare, 'rev-parse', 'main')).toBe(merged.body.mergeCommitSha);
    expect(g(bare, 'log', '-1', '--format=%P', 'main').split(' ')).toHaveLength(2);

    // Roll back: main no longer has the file; history is preserved.
    const reverted = await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/revert`);
    expect(reverted.status).toBe(200);
    expect(remoteFile(bare, 'main', 'src/cart.ts')).toBeNull();
    expect(remoteFile(bare, 'main', 'README.md')).toBe('# ShopFlow');
    expect((await changes(owner, projectId))[0].status).toBe('ROLLED_BACK');
  });

  it('flags overlapping edits while agents work and blocks a conflicting merge', async () => {
    const bare = makeRemote('conflict');
    const { owner, projectId, repoId } = await project('conflict', bare);
    const a = await agent(owner, projectId, 'Claude', writeAndDone({ 'src/shared.ts': 'export const VERSION = 2;\n' }));
    const b = await agent(owner, projectId, 'GPT', writeAndDone({ 'src/shared.ts': 'export const VERSION = 3;\n' }));
    await runTask(owner, projectId, { title: 'Bump A', assigneeAgentId: a.id, repositoryId: repoId });
    const tb = await runTask(owner, projectId, { title: 'Bump B', assigneeAgentId: b.id, repositoryId: repoId });
    const warn = prompts.get(b.key)!.at(-1)!.find((m) => m.role === 'tool')!.content;
    expect(warn).toMatch(/Claude is also changing src\/shared.ts/);
    const msgs = (await owner.c.get(`/projects/${projectId}/tasks/${tb}`)).body.messages;
    expect(msgs.find((m: any) => m.type === 'CONFLICT_DETECTED').payload.paths).toEqual(['src/shared.ts']);

    const all = await changes(owner, projectId);
    const ccA = all.find((c) => c.title === 'Bump A');
    const ccB = all.find((c) => c.title === 'Bump B');
    for (const c of [ccA, ccB]) await owner.c.post(`/projects/${projectId}/code-changes/${c.id}/review`, { decision: 'approve' });
    expect((await owner.c.post(`/projects/${projectId}/code-changes/${ccA.id}/merge`)).status).toBe(200);
    const blocked = await owner.c.post(`/projects/${projectId}/code-changes/${ccB.id}/merge`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('MERGE_CONFLICT');
    expect(remoteFile(bare, 'main', 'src/shared.ts')).toBe('export const VERSION = 2;');
  });
});

describe('sandboxed execution', () => {
  it('runs with network, capability, memory, CPU and PID limits and no forwarded environment', () => {
    const args = dockerArgs('job', { image: 'alpine:3.20', command: 'npm test', workdir: '/tmp/x', network: 'none' });
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(flag('--network')).toBe('none');
    expect(flag('--cap-drop')).toBe('ALL');
    expect(flag('--security-opt')).toBe('no-new-privileges');
    expect(flag('--memory')).toBe('1g');
    expect(flag('--pids-limit')).toBe('256');
    expect(args).toContain('--read-only');
    expect(args.filter((a) => a === '--env')).toHaveLength(2);
    expect(args.slice(-3)).toEqual(['sh', '-c', 'npm test']);
  });

  it('gates merges on passing tests run in a real container, and agents can run tests', async () => {
    if (!docker) {
      console.warn('SKIPPED: Docker is not available, so sandbox execution was not verified');
      return;
    }
    const bare = makeRemote('sandbox');
    const { owner, projectId, repoId } = await project('sandbox', bare);
    await owner.c.patch(`/projects/${projectId}/repositories/${repoId}`, {
      sandboxImage: 'alpine:3.20',
      setupCommand: '',
      // Proves: the code under test is the agent's branch, the network is off, and host secrets are absent.
      testCommand: 'test -f src/feature.ts && ! wget -q -T 3 -O /dev/null http://example.com && test -z "$CREDENTIAL_ENCRYPTION_KEY" && echo SANDBOX_OK',
      protectedBranches: ['main'],
    });
    const a = await agent(owner, projectId, 'Claude', ({ step }) => {
      if (step === 1) return { tools: [['write_file', { path: 'src/feature.ts', content: 'export {};\n' }], ['run_tests', {}]] };
      return { tools: [['complete_task', { summary: 'feature' }]] };
    });
    await runTask(owner, projectId, { title: 'Feature', assigneeAgentId: a.id, repositoryId: repoId });
    const testOut = prompts.get(a.key)!.at(-1)!.filter((m) => m.role === 'tool')[1]!;
    expect(testOut.content).toMatch(/^Tests passed/);
    expect(testOut.content).toContain('SANDBOX_OK');
    expect(testOut.trusted).toBe(false);

    const [cc] = await changes(owner, projectId);
    await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/review`, { decision: 'approve' });
    const gated = await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`);
    expect(gated.body.error.code).toBe('TESTS_REQUIRED');

    const job = await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/tests`);
    expect(job.status).toBe(202);
    await ctx.queue.drain();
    const done = (await owner.c.get(`/projects/${projectId}/jobs/${job.body.job.id}`)).body.job;
    expect(done.status).toBe('SUCCEEDED');
    expect(done.logs.map((l: any) => l.line)).toContain('SANDBOX_OK');
    expect((await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`)).status).toBe(200);
  }, 180_000);

  it('records failing runs with their exit code', async () => {
    if (!docker) return;
    const bare = makeRemote('sbfail');
    const { owner, projectId, repoId } = await project('sbfail', bare);
    await owner.c.patch(`/projects/${projectId}/repositories/${repoId}`, { sandboxImage: 'alpine:3.20', setupCommand: '', testCommand: 'echo failing; exit 3', protectedBranches: [] });
    const a = await agent(owner, projectId, 'Claude', writeAndDone({ 'x.txt': 'x\n' }));
    await runTask(owner, projectId, { title: 'X', assigneeAgentId: a.id, repositoryId: repoId });
    const [cc] = await changes(owner, projectId);
    const job = await owner.c.post(`/projects/${projectId}/code-changes/${cc.id}/tests`);
    await ctx.queue.drain();
    const done = (await owner.c.get(`/projects/${projectId}/jobs/${job.body.job.id}`)).body.job;
    expect(done).toMatchObject({ status: 'FAILED', exitCode: 3 });
  }, 120_000);
});

describe('GitHub App integration (GitHub API faked)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

  it('signs a valid app JWT, caches installation tokens and calls the PR APIs', async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: any }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      calls.push({ url, method: init.method!, auth: h.authorization!, body: init.body ? JSON.parse(String(init.body)) : null });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (url.endsWith('/access_tokens')) return json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
      if (url.endsWith('/pulls')) return json({ number: 7, html_url: 'https://github.com/o/r/pull/7', state: 'open' }, 201);
      if (url.endsWith('/merge')) return json({ sha: 'abc', merged: true });
      return json({ message: 'Not Found' }, 404);
    }) as unknown as typeof fetch;
    const gh = new GitHubApp({ appId: '123', privateKey }, fake);

    const [head, body, sig] = gh.appJwt(1_700_000_000).split('.');
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toEqual({ iat: 1_700_000_000 - 60, exp: 1_700_000_000 + 540, iss: '123' });
    expect(createVerify('RSA-SHA256').update(`${head}.${body}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);

    const pr = await gh.createPullRequest('99', 'o', 'r', { head: 'october/x', base: 'main', title: 'T', body: 'B' });
    expect(pr.number).toBe(7);
    await gh.mergePullRequest('99', 'o', 'r', 7, 'Merge');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(1); // token cached
    expect(calls[0]!.auth).toMatch(/^Bearer ey/);
    expect(calls[1]!).toMatchObject({ method: 'POST', auth: 'token ghs_test', body: { head: 'october/x', base: 'main' } });
    expect((await gh.gitAuthHeader('99')).startsWith('Authorization: Basic ')).toBe(true);
    await expect(gh.getRepo('99', 'o', 'missing')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('verifies webhook signatures and updates PR state from merged events', async () => {
    const secret = 'whsec-test';
    const body = Buffer.from(JSON.stringify({ a: 1 }));
    const good = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(verifyWebhookSignature(body, good, secret)).toBe(true);
    expect(verifyWebhookSignature(body, good.replace(/.$/, '0'), secret)).toBe(false);
    expect(verifyWebhookSignature(body, undefined, secret)).toBe(false);

    const hooked = await makeApp({ GITHUB_WEBHOOK_SECRET: secret, DATA_DIR: join(root, 'data2') });
    try {
      const owner = await signUp(hooked.app, 'hook');
      const orgId = (await owner.c.get('/orgs')).body.organizations[0].id;
      const projectId = (await owner.c.post('/projects', { organizationId: orgId, name: 'H', slug: 'hook-p' })).body.project.id;
      const repo = await hooked.prisma.repository.create({ data: { projectId, provider: 'github', owner: 'acme', name: 'shop', installationId: '1' } });
      const cc = await hooked.prisma.codeChange.create({ data: { projectId, repositoryId: repo.id, branch: 'october/x', status: 'APPROVED', filesChanged: [] } });
      await hooked.prisma.pullRequest.create({ data: { projectId, repositoryId: repo.id, codeChangeId: cc.id, number: 5, url: 'u', state: 'open' } });

      const payload = Buffer.from(JSON.stringify({ action: 'closed', repository: { name: 'shop', owner: { login: 'acme' } }, pull_request: { number: 5, merged: true, merge_commit_sha: 'f00d', state: 'closed' } }));
      const send = (sig: string) =>
        hooked.app.inject({ method: 'POST', url: '/webhooks/github', payload, headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': sig } });
      expect((await send('sha256=deadbeef')).statusCode).toBe(401);
      expect((await send(`sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`)).statusCode).toBe(204);
      expect(await hooked.prisma.codeChange.findUnique({ where: { id: cc.id } })).toMatchObject({ status: 'MERGED', mergeCommitSha: 'f00d' });
      expect((await hooked.prisma.pullRequest.findFirst({ where: { codeChangeId: cc.id } }))?.state).toBe('merged');
    } finally {
      await hooked.app.close();
      await hooked.prisma.$disconnect();
    }
  });
});
