import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOctoberServer } from '../../mcp/src/server';
import { OctoberClient } from '../../mcp/src/client';
import { makeApp, signUp, verify, type TestCtx } from './helpers';

const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=Dev', '-c', 'user.email=dev@example.test', ...args], { cwd, encoding: 'utf8' }).trim();

let ctx: TestCtx;
let root: string;
let remote: string;
let baseUrl: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'october-local-'));
  const seed = join(root, 'seed');
  mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), '# Shop\n');
  g(seed, 'add', '-A');
  g(seed, 'commit', '-q', '-m', 'init');
  remote = join(root, 'shop.git');
  g(root, 'clone', '-q', '--bare', seed, remote);
  ctx = await makeApp({ CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'), ALLOW_LOCAL_GIT_REMOTES: '1', DATA_DIR: join(root, 'data') });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}, 60_000);
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

/** A real MCP client session against the real October MCP server, as Claude Code or Codex would have. */
async function mcpSession(token: string) {
  const server = createOctoberServer(new OctoberClient(baseUrl, token));
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new McpClient({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientT);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  return { client, call };
}

async function setup(tag: string) {
  const me = await signUp(ctx.app, `${tag}-me`);
  const orgId = (await me.c.get('/orgs')).body.organizations[0].id;
  const projectId = (await me.c.post('/projects', { organizationId: orgId, name: 'Shop', slug: `local-${tag}` })).body.project.id as string;
  const friend = await signUp(ctx.app, `${tag}-friend`);
  await verify(ctx, friend.c, friend.email);
  const inv = await me.c.post(`/projects/${projectId}/invitations`, { email: friend.email, role: 'DEVELOPER' });
  await friend.c.post('/invitations/accept', { token: inv.body.invitation.acceptUrl.split('token=')[1] });
  return { me, friend, projectId };
}

describe('local agents: each person uses their own subscription in their own tool', () => {
  it('research in the friend’s Codex feeds coding in my Claude Code, through the MCP server', async () => {
    const { me, friend, projectId } = await setup('flow');

    // Each person adds their own local agent. No API key is involved.
    const gpt = await friend.c.post(`/projects/${projectId}/agents/local`, { name: 'Friend GPT', tool: 'codex', modelLabel: 'GPT (ChatGPT Plus)' });
    expect(gpt.status).toBe(201);
    expect(gpt.body.agent).toMatchObject({ runtime: 'local', localTool: 'codex', online: false });
    expect(gpt.body.token).toMatch(/^oda_/);
    expect(gpt.body.mcp.command).toBe('node');
    const claude = await me.c.post(`/projects/${projectId}/agents/local`, { name: 'My Claude', tool: 'claude-code', modelLabel: 'Opus (Claude Pro)' });

    const repoId = (await me.c.post(`/projects/${projectId}/repositories`, { provider: 'git', name: 'shop', cloneUrl: remote })).body.repository.id;
    const research = (await me.c.post(`/projects/${projectId}/tasks`, { title: 'Research payment providers', description: 'Compare Stripe and Razorpay for India.', assigneeAgentId: gpt.body.agent.id })).body.task.id as string;
    const build = (await me.c.post(`/projects/${projectId}/tasks`, { title: 'Implement payments', assigneeAgentId: claude.body.agent.id, dependsOn: [research], repositoryId: repoId })).body.task.id as string;
    await me.c.post(`/projects/${projectId}/tasks/${build}/run`);
    await me.c.post(`/projects/${projectId}/tasks/${research}/run`);
    await ctx.queue.drain();

    // October Dev never runs local agents itself: the task waits for its owner.
    let r = await me.c.get(`/projects/${projectId}/tasks/${research}`);
    expect(r.body.task.state).toBe('ASSIGNED');
    expect(r.body.events.map((e: { message: string }) => e.message)).toContain("Waiting for Friend GPT's owner to pick this up in Codex");

    // --- Friend's Codex session
    const fs = await mcpSession(gpt.body.token);
    expect((await fs.call('whoami')).text).toContain('agent "Friend GPT" (Codex CLI');
    expect((await fs.call('list_my_tasks')).text).toContain(`${research}: Research payment providers [ready to start]`);
    const fBrief = await fs.call('start_task', { task_id: research });
    expect(fBrief.text).toContain('# Your task: Research payment providers');
    expect(fBrief.text).toContain('Compare Stripe and Razorpay');
    expect((await fs.call('publish_context', { task_id: research, kind: 'DECISION', key: 'research/payments', title: 'Payments research', content: 'Use Razorpay: UPI support, lower fees in India.' })).text).toMatch(/Published/);
    expect((await fs.call('complete_task', { task_id: research, summary: 'Recommend Razorpay; see research/payments' })).text).toContain('Tasks that depended on this one can now start');
    await ctx.queue.drain();

    // The friend's agent shows as online to the team.
    const agents = (await me.c.get(`/projects/${projectId}/agents`)).body.agents;
    expect(agents.find((a: { name: string }) => a.name === 'Friend GPT').online).toBe(true);

    // --- My Claude Code session
    const ms = await mcpSession(claude.body.token);
    expect((await ms.call('list_my_tasks')).text).toContain(`${build}: Implement payments [ready to start] (code task)`);
    const brief = (await ms.call('start_task', { task_id: build })).text;
    // The research arrives as dependency output, fenced as untrusted data, plus git instructions.
    expect(brief).toMatch(/<untrusted_content>[\s\S]*Use Razorpay: UPI support[\s\S]*<\/untrusted_content>/);
    const branch = brief.match(/git checkout -B (october\/\S+) origin\/main/)![1]!;
    expect(brief).toContain(`git push -u origin ${branch}`);

    // Agents talk: my Claude asks the friend's GPT; it answers from the friend's session later.
    expect((await ms.call('message_agent', { task_id: build, agent: 'Friend GPT', type: 'CONTEXT_REQUEST', message: 'Which Razorpay API version?' })).text).toContain('Delivered to Friend GPT');
    const inbox = (await fs.call('check_messages')).text;
    expect(inbox).toContain('Which Razorpay API version?');
    const messageId = inbox.match(/- (\S+) · CONTEXT_REQUEST/)![1]!;
    expect((await fs.call('reply_message', { message_id: messageId, text: 'Use the v1 Orders API.' })).text).toBe('Reply delivered.');
    expect((await fs.call('reply_message', { message_id: messageId, text: 'again' })).isError).toBe(true);
    expect((await ms.call('check_messages')).text).toContain('Use the v1 Orders API.');

    // My Claude Code does the coding in my own clone and pushes with my own git credentials.
    const clone = join(root, 'my-clone');
    g(root, 'clone', '-q', remote, clone);
    g(clone, 'checkout', '-q', '-B', branch, 'origin/main');
    writeFileSync(join(clone, 'payments.ts'), 'export const provider = "razorpay";\n');
    g(clone, 'add', '-A');
    g(clone, 'commit', '-q', '-m', 'Add payments');
    g(clone, 'push', '-q', '-u', 'origin', branch);

    expect((await ms.call('report_progress', { task_id: build, message: 'Pushed the payments module' })).text).toBe('Progress noted.');
    const wrong = await ms.call('complete_task', { task_id: build, summary: 'done', branch: 'feature/x' });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain(`Push your work to the task branch "${branch}"`);
    expect((await ms.call('complete_task', { task_id: build, summary: 'Payments via Razorpay', branch })).text).toContain('waiting for code review');

    // Same review → merge flow as every other agent.
    r = await me.c.get(`/projects/${projectId}/tasks/${build}`);
    expect(r.body.task.state).toBe('WAITING_APPROVAL');
    expect(r.body.messages.map((m: { type: string }) => m.type)).toEqual(expect.arrayContaining(['TASK_ASSIGNED', 'TASK_ACCEPTED', 'CONTEXT_REQUEST', 'CONTEXT_RESPONSE', 'TASK_COMPLETED']));
    const cc = (await me.c.get(`/projects/${projectId}/code-changes`)).body.changes[0];
    expect(cc).toMatchObject({ status: 'IN_REVIEW', branch, filesChanged: ['payments.ts'], agent: { name: 'My Claude' } });
    await me.c.post(`/projects/${projectId}/code-changes/${cc.id}/review`, { decision: 'approve' });
    expect((await me.c.post(`/projects/${projectId}/code-changes/${cc.id}/merge`)).status).toBe(200);
    expect(g(remote, 'show', 'main:payments.ts')).toContain('razorpay');
    expect((await me.c.get(`/projects/${projectId}/tasks/${build}`)).body.task.state).toBe('COMPLETED');

    // No model usage is recorded or billed for local agents: it ran under each owner's own login.
    expect(await ctx.prisma.usageRecord.count({ where: { projectId } })).toBe(0);
  });

  it('API agents can message local agents asynchronously', async () => {
    const { me, projectId } = await setup('async');
    const local = await me.c.post(`/projects/${projectId}/agents/local`, { name: 'Local', tool: 'codex', modelLabel: 'GPT' });
    const session = await mcpSession(local.body.token);
    expect((await session.call('check_messages')).text).toContain('No questions waiting for you.');
  });
});

describe('local agent security', () => {
  it('rejects bad, revoked and out-of-scope tokens', async () => {
    const { me, friend, projectId } = await setup('sec');
    const mine = await me.c.post(`/projects/${projectId}/agents/local`, { name: 'Mine', tool: 'claude-code', modelLabel: 'Opus' });
    const theirs = await friend.c.post(`/projects/${projectId}/agents/local`, { name: 'Theirs', tool: 'codex', modelLabel: 'GPT' });
    const t = (await me.c.post(`/projects/${projectId}/tasks`, { title: 'Mine only', assigneeAgentId: mine.body.agent.id })).body.task.id;
    await me.c.post(`/projects/${projectId}/tasks/${t}/run`);

    const raw = (token: string, path: string, method = 'GET', payload?: unknown) => ctx.app.inject({ method: method as 'GET', url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    expect((await ctx.app.inject({ url: '/agent-api/whoami' })).statusCode).toBe(401);
    expect((await raw('oda_not-a-real-token', '/agent-api/whoami')).statusCode).toBe(401);
    // Another agent can't see or start my task.
    expect((await raw(theirs.body.token, `/agent-api/tasks/${t}/start`, 'POST')).statusCode).toBe(404);
    // Only the four collaboration tools are exposed; code tools never run on the server for local agents.
    expect((await raw(mine.body.token, '/agent-api/tools/write_file', 'POST', { taskId: t, input: {} })).statusCode).toBe(400);
    // Session cookies don't work on the agent API, and agent tokens don't work on user routes.
    expect((await me.c.get('/agent-api/whoami')).status).toBe(401);
    expect((await raw(mine.body.token, `/projects/${projectId}`)).statusCode).toBe(401);

    // Only the owner manages tokens; revoked tokens stop working immediately.
    expect((await friend.c.get(`/projects/${projectId}/agents/${mine.body.agent.id}/tokens`)).status).toBe(403);
    const list = await me.c.get(`/projects/${projectId}/agents/${mine.body.agent.id}/tokens`);
    expect(list.body.tokens).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(mine.body.token);
    expect((await me.c.del(`/projects/${projectId}/agents/${mine.body.agent.id}/tokens/${list.body.tokens[0].id}`)).status).toBe(204);
    expect((await raw(mine.body.token, '/agent-api/whoami')).statusCode).toBe(401);

    // Losing developer access cuts the agent off.
    await me.c.patch(`/projects/${projectId}/members/${friend.user.id}`, { role: 'VIEWER' });
    expect((await raw(theirs.body.token, '/agent-api/whoami')).statusCode).toBe(403);
  });

  it('local agents cannot plan, and stale local tasks are not re-run by the server', async () => {
    const { me, projectId } = await setup('plan');
    const a = await me.c.post(`/projects/${projectId}/agents/local`, { name: 'Loc', tool: 'codex', modelLabel: 'GPT' });
    const plan = await me.c.post(`/projects/${projectId}/plan`, { goal: 'Build a store front', plannerAgentId: a.body.agent.id });
    expect(plan.status).toBe(409);
    const t = (await me.c.post(`/projects/${projectId}/tasks`, { title: 'Quiet work', assigneeAgentId: a.body.agent.id })).body.task.id;
    await ctx.prisma.task.update({ where: { id: t }, data: { state: 'RUNNING', heartbeatAt: new Date(Date.now() - 3600_000) } });
    await ctx.app.engine.recoverStale();
    await ctx.queue.drain();
    expect((await ctx.prisma.task.findUniqueOrThrow({ where: { id: t } })).state).toBe('RUNNING');
  });
});
