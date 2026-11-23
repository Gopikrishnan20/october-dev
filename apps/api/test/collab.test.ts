import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentContext, AgentMessage, ModelInfo, ProviderId } from '@october/shared';
import { BaseProvider, type ProviderFactory, type RawEvent } from '@october/providers';
import { BullTaskQueue } from '../src/agents/queue';
import { makeApp, signUp, verify, type TestCtx } from './helpers';

// ------------------------------------------------------------------ scripted agents
type Step = { text?: string; tools?: Array<[string, Record<string, unknown>]> };
type Script = (a: { messages: AgentMessage[]; ctx: AgentContext; step: number; mode: 'task' | 'respond' | 'plan' }) => Step | Promise<Step>;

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
    const script = scripts.get(this.key);
    if (!script) throw new Error(`no script for ${this.key}`);
    const names = (ctx.tools ?? []).map((t) => t.name);
    const mode = names.includes('propose_plan') ? 'plan' : names.includes('complete_task') ? 'task' : 'respond';
    const step = messages.filter((m) => m.role === 'assistant').length + 1;
    prompts.set(this.key, [...(prompts.get(this.key) ?? []), messages.map((m) => ({ ...m }))]);
    const out = await script({ messages, ctx, step, mode });
    if (out.text) yield { type: 'text', text: out.text };
    yield {
      type: 'final',
      toolRequests: (out.tools ?? []).map(([name, input], i) => ({ id: `call_${step}_${i}`, name, input })),
      stopReason: out.tools?.length ? 'tool_use' : 'end',
      usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, reported: true },
      model: ctx.model,
    };
  }
}

const factory: ProviderFactory = (provider, apiKey) => new ScriptedProvider(provider, apiKey);

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await makeApp({ CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64') }, { providers: factory });
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
});
beforeEach(() => {
  prompts.clear();
});

// ------------------------------------------------------------------ helpers
type Member = Awaited<ReturnType<typeof signUp>>;

async function project(tag: string) {
  const owner = await signUp(ctx.app, `${tag}-a`);
  const orgId = (await owner.c.get('/orgs')).body.organizations[0].id;
  const projectId = (await owner.c.post('/projects', { organizationId: orgId, name: 'ShopFlow', slug: `shop-${tag}` })).body.project.id as string;
  return { owner, projectId };
}

async function addMember(owner: Member, projectId: string, tag: string, role = 'DEVELOPER') {
  const m = await signUp(ctx.app, tag);
  await verify(ctx, m.c, m.email);
  const inv = await owner.c.post(`/projects/${projectId}/invitations`, { email: m.email, role });
  expect((await m.c.post('/invitations/accept', { token: inv.body.invitation.acceptUrl.split('token=')[1] })).status).toBe(200);
  return m;
}

async function agent(m: Member, projectId: string, name: string, provider: ProviderId, script: Script, extra: Record<string, unknown> = {}) {
  const key = `script-${name}-${randomBytes(3).toString('hex')}`;
  scripts.set(key, script);
  const cred = await m.c.post('/me/credentials', { provider, label: name, apiKey: key, validate: false });
  const res = await m.c.post(`/projects/${projectId}/agents`, { name, credentialId: cred.body.credential.id, model: `${provider}-model`, ...extra });
  expect(res.status).toBe(201);
  return { id: res.body.agent.id as string, key, credentialId: cred.body.credential.id as string };
}

async function task(m: Member, projectId: string, body: Record<string, unknown>) {
  const res = await m.c.post(`/projects/${projectId}/tasks`, body);
  expect(res.status).toBe(201);
  return res.body.task.id as string;
}

const run = (m: Member, projectId: string, taskId: string) => m.c.post(`/projects/${projectId}/tasks/${taskId}/run`);
const detail = async (m: Member, projectId: string, taskId: string) => (await m.c.get(`/projects/${projectId}/tasks/${taskId}`)).body;
const complete = (summary = 'done'): Step => ({ tools: [['complete_task', { summary }]] });

// ------------------------------------------------------------------ tests

describe('agent registry', () => {
  it('binds agents to the owner’s own credential and hides it from others', async () => {
    const { owner, projectId } = await project('reg');
    const dev = await addMember(owner, projectId, 'reg-dev');
    const mine = await agent(owner, projectId, 'Claude', 'anthropic', () => complete());
    // Another member cannot register an agent on the owner's key.
    expect((await dev.c.post(`/projects/${projectId}/agents`, { name: 'Sneaky', credentialId: mine.credentialId, model: 'x' })).status).toBe(404);
    // Duplicate names are rejected (case-insensitive).
    const devCred = await dev.c.post('/me/credentials', { provider: 'openai', label: 'k', apiKey: 'script-x-123456', validate: false });
    expect((await dev.c.post(`/projects/${projectId}/agents`, { name: 'claude', credentialId: devCred.body.credential.id, model: 'x' })).status).toBe(409);

    const asOwner = (await owner.c.get(`/projects/${projectId}/agents`)).body.agents[0];
    const asDev = (await dev.c.get(`/projects/${projectId}/agents`)).body.agents[0];
    expect(asOwner).toMatchObject({ name: 'Claude', isMine: true, credentialLabel: 'Claude', provider: 'anthropic' });
    expect(asDev).toMatchObject({ isMine: false, credentialLabel: null });

    // Non-owners can't reconfigure; viewers can't register.
    expect((await dev.c.patch(`/projects/${projectId}/agents/${mine.id}`, { model: 'other' })).status).toBe(403);
    const viewer = await addMember(owner, projectId, 'reg-view', 'VIEWER');
    const vCred = await viewer.c.post('/me/credentials', { provider: 'google', label: 'k', apiKey: 'script-y-123456', validate: false });
    expect((await viewer.c.post(`/projects/${projectId}/agents`, { name: 'Gem', credentialId: vCred.body.credential.id, model: 'x' })).status).toBe(403);
  });

  it('lets admins disable (but not reconfigure) someone else’s agent', async () => {
    const { owner, projectId } = await project('dis');
    const dev = await addMember(owner, projectId, 'dis-dev');
    const a = await agent(dev, projectId, 'GPT', 'openai', () => complete());
    expect((await owner.c.patch(`/projects/${projectId}/agents/${a.id}`, { disabled: true })).body.agent.status).toBe('DISABLED');
    const t = await task(owner, projectId, { title: 'x', assigneeAgentId: a.id });
    expect((await run(owner, projectId, t)).status).toBe(409);
  });
});

describe('tasks and dependencies', () => {
  it('validates dependencies, rejects cycles and requires an assignee to run', async () => {
    const { owner, projectId } = await project('deps');
    const a = await task(owner, projectId, { title: 'A' });
    const b = await task(owner, projectId, { title: 'B', dependsOn: [a] });
    const cyc = await owner.c.patch(`/projects/${projectId}/tasks/${a}`, { dependsOn: [b] });
    expect(cyc.status).toBe(422);
    expect(cyc.body.error.code).toBe('DEPENDENCY_CYCLE');
    expect((await owner.c.patch(`/projects/${projectId}/tasks/${a}`, { dependsOn: [a] })).status).toBe(400);

    const other = await project('deps2');
    const foreign = await task(other.owner, other.projectId, { title: 'X' });
    expect((await owner.c.post(`/projects/${projectId}/tasks`, { title: 'C', dependsOn: [foreign] })).status).toBe(400);
    expect((await run(owner, projectId, a)).body.error.message).toMatch(/Assign an agent/);
  });

  it('enforces task permissions and tenant isolation', async () => {
    const { owner, projectId } = await project('tperm');
    const viewer = await addMember(owner, projectId, 'tperm-v', 'VIEWER');
    const t = await task(owner, projectId, { title: 'A' });
    expect((await viewer.c.get(`/projects/${projectId}/tasks`)).status).toBe(200);
    expect((await viewer.c.post(`/projects/${projectId}/tasks`, { title: 'nope' })).status).toBe(403);
    expect((await run(viewer, projectId, t)).status).toBe(403);
    const stranger = await signUp(ctx.app, 'tperm-s');
    expect((await stranger.c.get(`/projects/${projectId}/tasks/${t}`)).status).toBe(404);
  });
});

describe('ShopFlow: three developers, three providers, one project', () => {
  it('runs dependent tasks in order with structured agent messages and per-owner billing', async () => {
    const { owner: devA, projectId } = await project('shop');
    const devB = await addMember(devA, projectId, 'shop-b');
    const devC = await addMember(devA, projectId, 'shop-c');

    const claude = await agent(devA, projectId, 'Claude', 'anthropic', ({ step, mode }) => {
      if (mode === 'respond') return { text: 'Yes: POST /auth/sign-in sets an httpOnly session cookie.' };
      if (step === 1)
        return {
          tools: [['publish_context', { kind: 'API_CONTRACT', key: 'auth/api', title: 'Auth API', content: 'POST /auth/sign-in {email,password} -> 200 + session cookie\nPOST /auth/sign-up' }]],
        };
      return complete('Built auth API and published the contract at auth/api');
    });
    const gpt = await agent(devB, projectId, 'GPT', 'openai', ({ step, mode }) => {
      if (mode === 'respond') return { text: 'VERDICT: approve\nThe login form uses the published contract.' };
      if (step === 1) return { tools: [['read_context', { key: 'auth/api' }]] };
      if (step === 2) return { tools: [['message_agent', { agent: 'Claude', type: 'CONTEXT_REQUEST', message: 'Does sign-in return a session cookie?' }]] };
      return complete('Built the catalog and login UI against auth/api');
    });
    const gemini = await agent(devC, projectId, 'Gemini', 'google', ({ step }) => {
      if (step === 1) return { tools: [['message_agent', { agent: 'gpt', type: 'REVIEW_REQUEST', message: 'Please review the frontend integration.' }]] };
      return complete('Integration tests pass');
    });

    const auth = await task(devA, projectId, { title: 'Build backend authentication', assigneeAgentId: claude.id });
    const front = await task(devA, projectId, { title: 'Build frontend login', assigneeAgentId: gpt.id, dependsOn: [auth] });
    const tests = await task(devA, projectId, { title: 'Write integration tests', assigneeAgentId: gemini.id, dependsOn: [auth, front] });

    // Request runs out of order: dependents wait, the independent task starts.
    expect((await run(devA, projectId, tests)).body.task.state).toBe('WAITING_DEPENDENCY');
    expect((await run(devA, projectId, front)).body.task.state).toBe('WAITING_DEPENDENCY');
    expect(['ASSIGNED', 'RUNNING']).toContain((await run(devA, projectId, auth)).body.task.state);
    await ctx.queue.drain();

    const [dA, dF, dT] = await Promise.all([detail(devA, projectId, auth), detail(devA, projectId, front), detail(devA, projectId, tests)]);
    expect([dA.task.state, dF.task.state, dT.task.state]).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
    expect(new Date(dF.task.startedAt) >= new Date(dA.task.finishedAt)).toBe(true);
    expect(new Date(dT.task.startedAt) >= new Date(dF.task.finishedAt)).toBe(true);
    expect(dF.task.summary).toBe('Built the catalog and login UI against auth/api');

    // Structured, persisted, depth-tracked messages.
    const fm = dF.messages.map((m: any) => [m.type, m.sender, m.receiver, m.depth]);
    expect(fm).toEqual([
      ['TASK_ASSIGNED', 'October Dev', 'GPT', 0],
      ['CONTEXT_REQUEST', 'GPT', 'Claude', 1],
      ['CONTEXT_RESPONSE', 'Claude', 'GPT', 2],
      ['TASK_COMPLETED', 'GPT', null, 1],
    ]);
    const reqMsg = dF.messages.find((m: any) => m.type === 'CONTEXT_REQUEST');
    expect(dF.messages.find((m: any) => m.type === 'CONTEXT_RESPONSE').inReplyTo).toBe(reqMsg.id);
    expect(dT.messages.find((m: any) => m.type === 'REVIEW_RESPONSE').payload.verdict).toBe('approve');
    expect(dT.messages.find((m: any) => m.type === 'REVIEW_REQUEST').payload.subject.kind).toBe('task_result');

    // GPT saw Claude's contract as untrusted dependency output, and the answer as an untrusted tool result.
    const gptFirst = prompts.get(gpt.key)![0]!;
    const depMsg = gptFirst.find((m) => m.content.includes('Results from tasks this one depends on'));
    expect(depMsg?.trusted).toBe(false);
    expect(depMsg?.content).toContain('POST /auth/sign-in');
    const gptLast = prompts.get(gpt.key)!.find((p) => p.some((m) => m.role === 'tool' && m.content.startsWith('Claude replied')))!;
    expect(gptLast.find((m) => m.role === 'tool' && m.content.startsWith('Claude replied'))?.trusted).toBe(false);

    // Shared context: published by Claude, awaiting human review.
    const ctxEntries = (await devB.c.get(`/projects/${projectId}/context`)).body.entries;
    expect(ctxEntries.find((e: any) => e.key === 'auth/api')).toMatchObject({ approved: false, author: { type: 'agent', name: 'Claude' }, taskId: auth });

    // Billing: each call is attributed to the owner of the key that ran it — including replies.
    const usage = await ctx.prisma.usageRecord.findMany({ where: { projectId }, select: { userId: true, taskId: true, agentId: true } });
    const by = (userId: string) => usage.filter((u) => u.userId === userId);
    expect(by(devA.user.id).every((u) => u.agentId === claude.id)).toBe(true);
    expect(by(devA.user.id).map((u) => u.taskId)).toContain(front); // Claude answering GPT's question
    expect(by(devB.user.id).map((u) => u.taskId)).toEqual(expect.arrayContaining([front, tests])); // GPT reviewing for Gemini
    expect(by(devC.user.id).every((u) => u.taskId === tests && u.agentId === gemini.id)).toBe(true);

    // Execution monitoring timeline.
    const kinds = dF.events.map((e: any) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['state_changed', 'model_call', 'tool_call', 'message']));
    const agents = (await devA.c.get(`/projects/${projectId}/agents`)).body.agents;
    expect(agents.every((a: any) => a.status === 'IDLE')).toBe(true);
  });
});

describe('human approval', () => {
  it('holds dependents until approval and feeds rejection notes into the retry', async () => {
    const { owner, projectId } = await project('appr');
    const dev = await addMember(owner, projectId, 'appr-dev');
    const a = await agent(owner, projectId, 'Claude', 'anthropic', () => complete('v1'));
    const b = await agent(owner, projectId, 'GPT', 'openai', () => complete('downstream'));
    const t1 = await task(owner, projectId, { title: 'Design schema', assigneeAgentId: a.id, requiresApproval: true });
    const t2 = await task(owner, projectId, { title: 'Use schema', assigneeAgentId: b.id, dependsOn: [t1] });
    await run(owner, projectId, t2);
    await run(owner, projectId, t1);
    await ctx.queue.drain();
    expect((await detail(owner, projectId, t1)).task.state).toBe('WAITING_APPROVAL');
    expect((await detail(owner, projectId, t2)).task.state).toBe('WAITING_DEPENDENCY');

    // Developers can't approve; admins/owners can.
    expect((await dev.c.post(`/projects/${projectId}/tasks/${t1}/review`, { decision: 'approve' })).status).toBe(403);
    expect((await owner.c.post(`/projects/${projectId}/tasks/${t1}/review`, { decision: 'reject', note: 'Add an index on email' })).status).toBe(200);
    expect((await detail(owner, projectId, t1)).task).toMatchObject({ state: 'FAILED', reviewNote: 'Add an index on email' });

    await run(owner, projectId, t1);
    await ctx.queue.drain();
    const retryPrompt = prompts.get(a.key)!.at(-1)!;
    expect(retryPrompt.some((m) => m.trusted && m.content.includes('Reviewer feedback') && m.content.includes('Add an index on email'))).toBe(true);

    await owner.c.post(`/projects/${projectId}/tasks/${t1}/review`, { decision: 'approve' });
    await ctx.queue.drain();
    expect((await detail(owner, projectId, t1)).task.state).toBe('COMPLETED');
    expect((await detail(owner, projectId, t2)).task.state).toBe('COMPLETED');
  });
});

describe('cancellation', () => {
  it('stops a running agent at its next step and cancels everything downstream', async () => {
    const { owner, projectId } = await project('cancel');
    let t1 = '';
    const a = await agent(owner, projectId, 'Claude', 'anthropic', async ({ step }) => {
      if (step === 1) {
        // A human cancels while the agent is mid-run.
        expect((await owner.c.post(`/projects/${projectId}/tasks/${t1}/cancel`)).status).toBe(200);
        return { tools: [['list_agents', {}]] };
      }
      return complete('should never get here');
    });
    t1 = await task(owner, projectId, { title: 'Long job', assigneeAgentId: a.id });
    const t2 = await task(owner, projectId, { title: 'After', assigneeAgentId: a.id, dependsOn: [t1] });
    const t3 = await task(owner, projectId, { title: 'After after', assigneeAgentId: a.id, dependsOn: [t2] });
    await run(owner, projectId, t2);
    await run(owner, projectId, t1);
    await ctx.queue.drain();
    expect(prompts.get(a.key)).toHaveLength(1);
    const d1 = await detail(owner, projectId, t1);
    expect(d1.task.state).toBe('CANCELLED');
    expect(d1.events.some((e: any) => e.message.includes('Agent stopped'))).toBe(true);
    expect((await detail(owner, projectId, t2)).task.state).toBe('CANCELLED');
    expect((await detail(owner, projectId, t3)).task.state).toBe('CANCELLED');
  });
});

describe('loop guards', () => {
  it('fails a task that never finishes within its step limit', async () => {
    const { owner, projectId } = await project('steps');
    const a = await agent(owner, projectId, 'Looper', 'anthropic', () => ({ tools: [['read_context', {}]] }), { maxSteps: 3 });
    const t = await task(owner, projectId, { title: 'Forever', assigneeAgentId: a.id });
    await run(owner, projectId, t);
    await ctx.queue.drain();
    const d = await detail(owner, projectId, t);
    expect(d.task.state).toBe('FAILED');
    expect(d.task.failureReason).toMatch(/Step limit reached \(3/);
    expect(prompts.get(a.key)).toHaveLength(3);
  });

  it('fails a task that exceeds its token budget', async () => {
    const { owner, projectId } = await project('budget');
    const a = await agent(owner, projectId, 'Spender', 'anthropic', () => ({ tools: [['list_agents', {}]] }));
    const t = await task(owner, projectId, { title: 'Expensive', assigneeAgentId: a.id, tokenBudget: 2000 });
    await run(owner, projectId, t);
    await ctx.queue.drain();
    const d = await detail(owner, projectId, t);
    expect(d.task.state).toBe('FAILED');
    expect(d.task.failureReason).toMatch(/Token budget exceeded/);
    expect(d.task.tokensUsed).toBe(2400);
  });

  it('refuses agent messages beyond the task’s message limit', async () => {
    const { owner, projectId } = await project('msglimit');
    await agent(owner, projectId, 'Helper', 'openai', () => ({ text: 'answer' }));
    const a = await agent(owner, projectId, 'Chatty', 'anthropic', ({ step }) =>
      step <= 3 ? { tools: [['message_agent', { agent: 'Helper', type: 'HELP_REQUEST', message: `q${step}` }]] } : complete(),
    );
    const t = await task(owner, projectId, { title: 'Talk', assigneeAgentId: a.id });
    await ctx.prisma.task.update({ where: { id: t }, data: { messageLimit: 3 } });
    await run(owner, projectId, t);
    await ctx.queue.drain();
    const toolOutputs = prompts.get(a.key)!.at(-1)!.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(toolOutputs[0]).toMatch(/^Helper replied/);
    expect(toolOutputs[1]).toMatch(/message allowance/);
    // TASK_ASSIGNED + request + reply = 3; TASK_COMPLETED is refused too, but the task still completes.
    expect((await detail(owner, projectId, t)).task.state).toBe('COMPLETED');
    expect(await ctx.prisma.agentMessage.count({ where: { taskId: t } })).toBe(3);
  });

  it('rejects agent self-messages and unknown agents gracefully', async () => {
    const { owner, projectId } = await project('self');
    const a = await agent(owner, projectId, 'Solo', 'anthropic', ({ step }) =>
      step === 1 ? { tools: [['message_agent', { agent: 'Solo', type: 'HELP_REQUEST', message: 'hi' }], ['message_agent', { agent: 'Nobody', type: 'HELP_REQUEST', message: 'hi' }]] } : complete(),
    );
    const t = await task(owner, projectId, { title: 'x', assigneeAgentId: a.id });
    await run(owner, projectId, t);
    await ctx.queue.drain();
    const outs = prompts.get(a.key)!.at(-1)!.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(outs).toEqual(['You cannot message yourself.', expect.stringMatching(/No agent named "Nobody"/)]);
  });
});

describe('shared context', () => {
  it('detects conflicting writes, protects human entries, and supports approval', async () => {
    const { owner, projectId } = await project('conflict');
    const dev = await addMember(owner, projectId, 'conflict-dev');
    expect((await owner.c.req('PUT', `/projects/${projectId}/context`, { kind: 'DECISION', key: 'db', title: 'Use Postgres', content: 'Postgres 17' })).status).toBe(200);

    const a = await agent(owner, projectId, 'Claude', 'anthropic', ({ step }) =>
      step === 1 ? { tools: [['publish_context', { kind: 'API_CONTRACT', key: 'cart/api', title: 'Cart', content: 'v1' }]] } : complete(),
    );
    const b = await agent(owner, projectId, 'GPT', 'openai', ({ step }) =>
      step === 1
        ? {
            tools: [
              ['publish_context', { kind: 'API_CONTRACT', key: 'cart/api', title: 'Cart', content: 'v2 overwrite' }],
              ['publish_context', { kind: 'DECISION', key: 'db', title: 'Use Mongo', content: 'nope' }],
            ],
          }
        : complete(),
    );
    const t1 = await task(owner, projectId, { title: 'Cart API', assigneeAgentId: a.id });
    const t2 = await task(owner, projectId, { title: 'Cart UI', assigneeAgentId: b.id });
    await run(owner, projectId, t1);
    await ctx.queue.drain();
    await run(owner, projectId, t2);
    await ctx.queue.drain();

    const outs = prompts.get(b.key)!.at(-1)!.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(outs[0]).toMatch(/^Conflict: "cart\/api" is owned by Claude/);
    expect(outs[1]).toMatch(/written by a human/);
    const entries = (await owner.c.get(`/projects/${projectId}/context`)).body.entries;
    expect(entries.find((e: any) => e.key === 'cart/api')).toMatchObject({ content: 'v1', version: 1 });
    expect(entries.find((e: any) => e.key === 'db')).toMatchObject({ content: 'Postgres 17', approved: true, author: { type: 'user' } });
    const conflictMsg = (await detail(owner, projectId, t2)).messages.find((m: any) => m.type === 'CONFLICT_DETECTED');
    expect(conflictMsg.payload).toMatchObject({ paths: ['context:API_CONTRACT/cart/api'], otherTaskId: t1 });

    // Approval: developers can't, admins can; approved entries reach later agents as trusted context.
    const cart = entries.find((e: any) => e.key === 'cart/api');
    expect((await dev.c.post(`/projects/${projectId}/context/${cart.id}/approve`)).status).toBe(403);
    expect((await owner.c.post(`/projects/${projectId}/context/${cart.id}/approve`)).status).toBe(200);
    const c = await agent(owner, projectId, 'Reader', 'google', () => complete());
    const t3 = await task(owner, projectId, { title: 'Read', assigneeAgentId: c.id });
    await run(owner, projectId, t3);
    await ctx.queue.drain();
    const approvedMsg = prompts.get(c.key)![0]!.find((m) => m.content.startsWith('# Approved project context'));
    expect(approvedMsg?.trusted).toBe(true);
    expect(approvedMsg?.content).toContain('cart/api');
  });
});

describe('planner', () => {
  it('turns a goal into tasks with dependencies and suggested agents', async () => {
    const { owner, projectId } = await project('plan');
    await agent(owner, projectId, 'Claude', 'anthropic', () => complete());
    await agent(owner, projectId, 'GPT', 'openai', () => complete());
    const planner = await agent(owner, projectId, 'Planner', 'anthropic', ({ step }) => ({
      tools: [
        [
          'propose_plan',
          step === 1
            ? { tasks: [{ ref: 'a', title: 'A', dependsOn: ['b'] }, { ref: 'b', title: 'B', dependsOn: ['a'] }] }
            : {
                tasks: [
                  { ref: 'auth', title: 'Authentication', description: 'API', suggestedAgent: 'claude' },
                  { ref: 'ui', title: 'Catalog UI', suggestedAgent: 'GPT', dependsOn: ['auth'] },
                  { ref: 'tests', title: 'Tests', dependsOn: ['auth', 'ui'] },
                ],
              },
        ],
      ],
    }));
    const res = await owner.c.post(`/projects/${projectId}/plan`, { goal: 'Build an e-commerce app with auth, catalog and tests', plannerAgentId: planner.id });
    expect(res.status).toBe(201);
    const tasks = res.body.tasks as any[];
    const byTitle = (t: string) => tasks.find((x) => x.title === t);
    expect(byTitle('Authentication').assignee.name).toBe('Claude');
    expect(byTitle('Catalog UI').dependsOn).toEqual([byTitle('Authentication').id]);
    expect(byTitle('Tests').dependsOn.sort()).toEqual([byTitle('Authentication').id, byTitle('Catalog UI').id].sort());
    expect(byTitle('Tests').assignee).toBeNull();
    expect(tasks.filter((t) => t.parentId === res.body.parentId)).toHaveLength(3);
    // The planner retried after its first (cyclic) plan was rejected.
    expect(prompts.get(planner.key)).toHaveLength(2);
    expect(prompts.get(planner.key)![1]!.some((m) => m.role === 'tool' && m.content.includes('cycle'))).toBe(true);
  });

  it('reports an invalid plan and leaves no stray tasks', async () => {
    const { owner, projectId } = await project('badplan');
    const planner = await agent(owner, projectId, 'Planner', 'anthropic', () => ({ text: 'I will not use tools' }));
    const res = await owner.c.post(`/projects/${projectId}/plan`, { goal: 'Do something useful', plannerAgentId: planner.id });
    expect(res.status).toBe(422);
    expect(await ctx.prisma.task.count({ where: { projectId } })).toBe(0);
  });
});

describe('durability', () => {
  it('runs each claimed task exactly once even if delivered twice', async () => {
    const { owner, projectId } = await project('idem');
    const a = await agent(owner, projectId, 'Claude', 'anthropic', () => complete());
    const t = await task(owner, projectId, { title: 'Once', assigneeAgentId: a.id });
    await ctx.prisma.task.update({ where: { id: t }, data: { state: 'ASSIGNED' } });
    await Promise.all([ctx.app.engine.runner.run(t), ctx.app.engine.runner.run(t), ctx.app.engine.runner.run(t)]);
    expect(prompts.get(a.key)).toHaveLength(1);
    expect(await ctx.prisma.agentMessage.count({ where: { taskId: t, type: 'TASK_ASSIGNED' } })).toBe(1);
  });

  it('recovers tasks orphaned by a crashed worker', async () => {
    const { owner, projectId } = await project('recover');
    const a = await agent(owner, projectId, 'Claude', 'anthropic', () => complete('recovered'));
    const t = await task(owner, projectId, { title: 'Orphan', assigneeAgentId: a.id });
    await ctx.prisma.task.update({ where: { id: t }, data: { state: 'RUNNING', heartbeatAt: new Date(Date.now() - 10 * 60_000) } });
    expect(await ctx.app.engine.recoverStale()).toBeGreaterThanOrEqual(1);
    await ctx.queue.drain();
    expect((await detail(owner, projectId, t)).task).toMatchObject({ state: 'COMPLETED', summary: 'recovered' });
  });

  it('BullMQ queue delivers jobs through Redis and de-duplicates by job id', async () => {
    // Own queue namespace so a running dev server's worker can't take the job.
    const q = new BullTaskQueue(process.env.REDIS_URL ?? 'redis://localhost:6379', undefined, `test-${randomBytes(4).toString('hex')}`);
    const seen: string[] = [];
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    try {
      q.startWorker(
        {
          task: async (id) => {
            seen.push(id);
            resolve();
          },
          exec: async () => undefined,
        },
        1,
      );
      const id = `test-${randomBytes(4).toString('hex')}`;
      await q.enqueue(id, '1');
      await q.enqueue(id, '1');
      await done;
      await new Promise((r) => setTimeout(r, 300));
      expect(seen).toEqual([id]);
    } finally {
      await q.close();
    }
  });
});
