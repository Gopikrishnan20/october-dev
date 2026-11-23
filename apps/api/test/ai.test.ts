import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentContext, AgentEvent, AgentMessage, AgentProvider, ChatStreamEvent, ProviderId } from '@october/shared';
import type { ProviderFactory } from '@october/providers';
import { makeApp, signUp, verify, type TestCtx } from './helpers';

/** Behaviour is driven by the API key / model so each test can pick a scenario. */
const factoryCalls: Array<{ provider: ProviderId; apiKey: string }> = [];
const seenSignals: AbortSignal[] = [];

const fakeFactory: ProviderFactory = (provider, apiKey) => {
  factoryCalls.push({ provider, apiKey });
  const p: AgentProvider = {
    id: provider,
    name: `fake ${provider}`,
    async validateCredentials() {
      if (apiKey.startsWith('down-')) throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
      return apiKey.startsWith('good-');
    },
    async listModels() {
      return [
        { id: 'claude-sonnet-4-5', displayName: 'Sonnet', contextWindow: null, capabilities: { toolCalling: true, streaming: true, reportsCachedTokens: true } },
        { id: 'mystery-model', displayName: 'Mystery', contextWindow: null, capabilities: { toolCalling: false, streaming: true, reportsCachedTokens: false } },
      ];
    },
    async generate() {
      throw new Error('unused');
    },
    async *stream(_messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<AgentEvent> {
      if (ctx.signal) seenSignals.push(ctx.signal);
      if (ctx.model === 'fail-model') {
        yield { type: 'error', kind: 'rate_limit', message: 'slow down', retryable: true };
        return;
      }
      if (ctx.model === 'partial-fail') {
        yield { type: 'text_delta', text: 'x'.repeat(400) };
        yield { type: 'error', kind: 'server', message: 'boom', retryable: true };
        return;
      }
      if (ctx.model === 'slow-model') {
        let text = '';
        for (let i = 0; i < 500; i++) {
          if (ctx.signal?.aborted) {
            yield {
              type: 'done',
              response: { text, toolRequests: [], stopReason: 'cancelled', usage: { inputTokens: 3, outputTokens: 2, cachedInputTokens: null, reported: false }, model: ctx.model, durationMs: 5 },
            };
            return;
          }
          text += 'tok ';
          yield { type: 'text_delta', text: 'tok ' };
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      yield { type: 'text_delta', text: 'Hello' };
      yield { type: 'text_delta', text: ' there' };
      yield {
        type: 'done',
        response: {
          text: 'Hello there',
          toolRequests: [],
          stopReason: 'end',
          usage: { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, reported: true },
          model: ctx.model,
          durationMs: 42,
        },
      };
    },
  };
  return p;
};

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await makeApp({ CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64') }, { providers: fakeFactory });
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
});

function parseSse(body: string): ChatStreamEvent[] {
  return body
    .split('\n\n')
    .filter((b) => b.startsWith('data: '))
    .map((b) => JSON.parse(b.slice(6)) as ChatStreamEvent);
}

async function setup(tag: string) {
  const owner = await signUp(ctx.app, tag);
  const orgId = (await owner.c.get('/orgs')).body.organizations[0].id;
  const projectId = (await owner.c.post('/projects', { organizationId: orgId, name: 'P', slug: `p-${tag}` })).body.project.id as string;
  const cred = await owner.c.post('/me/credentials', { provider: 'anthropic', label: 'Work key', apiKey: 'good-sk-ant-1234567890' });
  expect(cred.status).toBe(201);
  return { owner, projectId, credentialId: cred.body.credential.id as string };
}

const chat = (model = 'claude-sonnet-4-5', credentialId: string) => ({
  credentialId,
  model,
  messages: [{ role: 'user', content: 'Say hello' }],
});

describe('credentials (BYOK)', () => {
  it('stores keys encrypted, returns only a masked hint, and validates on save', async () => {
    const { owner, credentialId } = await setup('cred');
    const list = await owner.c.get('/me/credentials');
    expect(list.body.credentials).toHaveLength(1);
    expect(list.body.credentials[0].hint).toBe('good-…7890');
    expect(JSON.stringify(list.body)).not.toContain('good-sk-ant-1234567890');
    const row = await ctx.prisma.agentCredential.findUniqueOrThrow({ where: { id: credentialId } });
    expect(Buffer.from(row.ciphertext).toString('utf8')).not.toContain('1234567890');
    expect(row.lastValidatedAt).not.toBeNull();

    const bad = await owner.c.post('/me/credentials', { provider: 'openai', label: 'x', apiKey: 'bad-sk-0000000000' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/rejected/);
    const down = await owner.c.post('/me/credentials', { provider: 'google', label: 'x', apiKey: 'down-AIza000000' });
    expect(down.status).toBe(502);
    const skip = await owner.c.post('/me/credentials', { provider: 'google', label: 'x', apiKey: 'unchecked-key-123', validate: false });
    expect(skip.status).toBe(201);
    expect(skip.body.credential.lastValidatedAt).toBeNull();
  });

  it('decrypts the real key only when building the provider client', async () => {
    const { owner, credentialId } = await setup('decrypt');
    factoryCalls.length = 0;
    const res = await owner.c.post(`/me/credentials/${credentialId}/validate`);
    expect(res.body.valid).toBe(true);
    expect(factoryCalls).toEqual([{ provider: 'anthropic', apiKey: 'good-sk-ant-1234567890' }]);
  });

  it('lists models with pricing flags', async () => {
    const { owner, credentialId } = await setup('models');
    const res = await owner.c.get(`/me/credentials/${credentialId}/models`);
    expect(res.body.models.map((m: { id: string; priced: boolean }) => [m.id, m.priced])).toEqual([
      ['claude-sonnet-4-5', true],
      ['mystery-model', false],
    ]);
  });

  it("never lets another user see, use or delete someone's credential", async () => {
    const { credentialId } = await setup('own');
    const other = await signUp(ctx.app, 'thief');
    expect((await other.c.get(`/me/credentials/${credentialId}/models`)).status).toBe(404);
    expect((await other.c.post(`/me/credentials/${credentialId}/validate`)).status).toBe(404);
    expect((await other.c.del(`/me/credentials/${credentialId}`)).status).toBe(404);
    expect((await other.c.get('/me/credentials')).body.credentials).toHaveLength(0);
  });

  it('refuses to store keys when no encryption key is configured', async () => {
    const noKey = await makeApp({}, { providers: fakeFactory });
    try {
      const u = await signUp(noKey.app, 'nokey');
      const res = await u.c.post('/me/credentials', { provider: 'anthropic', label: 'x', apiKey: 'good-1234567890' });
      expect(res.status).toBe(503);
      expect((await u.c.get('/me/credentials')).body.encryptionConfigured).toBe(false);
    } finally {
      await noKey.app.close();
      await noKey.prisma.$disconnect();
    }
  });

  it('deletes credentials', async () => {
    const { owner, credentialId } = await setup('delcred');
    expect((await owner.c.del(`/me/credentials/${credentialId}`)).status).toBe(204);
    expect((await owner.c.get('/me/credentials')).body.credentials).toHaveLength(0);
  });
});

describe('agent console streaming + usage accounting', () => {
  it('streams SSE events and attributes usage to the calling user and credential', async () => {
    const { owner, projectId, credentialId } = await setup('stream');
    const res = await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat('claude-sonnet-4-5', credentialId));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    const events = parseSse(res.raw.body);
    expect(events.map((e) => e.type)).toEqual(['start', 'text', 'text', 'done']);
    const done = events.at(-1) as Extract<ChatStreamEvent, { type: 'done' }>;
    // 1000 in * $3/MTok + 500 out * $15/MTok = $0.0105
    expect(done.costMicros).toBe(10_500);

    const rec = await ctx.prisma.usageRecord.findFirstOrThrow({ where: { projectId } });
    expect(rec).toMatchObject({
      userId: owner.user.id,
      credentialId,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 1000,
      outputTokens: 500,
      reported: true,
      estimatedCostMicros: 10_500n,
    });
  });

  it('records unpriced models at $0 and flags them', async () => {
    const { owner, projectId, credentialId } = await setup('unpriced');
    await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat('mystery-model', credentialId));
    const rec = await ctx.prisma.usageRecord.findFirstOrThrow({ where: { projectId } });
    expect(rec.priceTableVersion).toBe('unpriced');
    const usage = await owner.c.get(`/projects/${projectId}/usage`);
    expect(usage.body.totals.unpricedRequests).toBe(1);
  });

  it('turns provider errors into an SSE error and records nothing when no output was produced', async () => {
    const { owner, projectId, credentialId } = await setup('perr');
    const res = await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat('fail-model', credentialId));
    const last = parseSse(res.raw.body).at(-1);
    expect(last).toEqual({ type: 'error', code: 'PROVIDER_RATE_LIMIT', message: 'slow down' });
    expect(await ctx.prisma.usageRecord.count({ where: { projectId } })).toBe(0);
  });

  it('records an estimate when a provider fails after streaming output', async () => {
    const { owner, projectId, credentialId } = await setup('pfail');
    await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat('partial-fail', credentialId));
    const rec = await ctx.prisma.usageRecord.findFirstOrThrow({ where: { projectId } });
    expect(rec).toMatchObject({ reported: false, outputTokens: 100 });
  });

  it('enforces permissions and credential ownership', async () => {
    const { owner, projectId, credentialId } = await setup('perm');
    const viewer = await signUp(ctx.app, 'viewer');
    await verify(ctx, viewer.c, viewer.email);
    const inv = await owner.c.post(`/projects/${projectId}/invitations`, { email: viewer.email, role: 'VIEWER' });
    await viewer.c.post('/invitations/accept', { token: inv.body.invitation.acceptUrl.split('token=')[1] });
    // Viewers can't run agents.
    expect((await viewer.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).status).toBe(403);
    // Promoted to developer, they still can't spend the owner's key.
    await owner.c.patch(`/projects/${projectId}/members/${viewer.user.id}`, { role: 'DEVELOPER' });
    expect((await viewer.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).status).toBe(404);
    // Non-members get 404 for the project.
    const stranger = await signUp(ctx.app, 'strangerai');
    expect((await stranger.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).status).toBe(404);
    // Viewers can read usage; only owners set budgets.
    await owner.c.patch(`/projects/${projectId}/members/${viewer.user.id}`, { role: 'ADMIN' });
    expect((await viewer.c.get(`/projects/${projectId}/usage`)).status).toBe(200);
    expect((await viewer.c.req('PUT', `/projects/${projectId}/budget`, { monthlyCostLimitUsd: 1, perUserMonthlyCostLimitUsd: null })).status).toBe(403);
  });

  it('enforces project and per-user monthly budgets', async () => {
    const { owner, projectId, credentialId } = await setup('budget');
    const put = await owner.c.req('PUT', `/projects/${projectId}/budget`, { monthlyCostLimitUsd: 0.01, perUserMonthlyCostLimitUsd: null });
    expect(put.status).toBe(200);
    expect(put.body.budget.monthlyCostLimitUsd).toBe(0.01);
    // First call is allowed (spend $0 < $0.01) and costs $0.0105, pushing past the cap.
    expect((await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).status).toBe(200);
    const blocked = await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('BUDGET_EXCEEDED');
    const b = await owner.c.get(`/projects/${projectId}/budget`);
    expect(b.body.budget.monthToDateUsd).toBeCloseTo(0.0105);

    await owner.c.req('PUT', `/projects/${projectId}/budget`, { monthlyCostLimitUsd: null, perUserMonthlyCostLimitUsd: 0.02 });
    expect((await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).status).toBe(200);
    expect((await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))).body.error.code).toBe('BUDGET_EXCEEDED');
  });

  it('summarizes usage by user and model', async () => {
    const { owner, projectId, credentialId } = await setup('summary');
    await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId));
    await owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId));
    const s = (await owner.c.get(`/projects/${projectId}/usage?days=7`)).body;
    expect(s.totals).toMatchObject({ requests: 2, inputTokens: 2000, outputTokens: 1000, costUsd: 0.021 });
    expect(s.byUser).toEqual([expect.objectContaining({ key: owner.user.id, requests: 2 })]);
    expect(s.byModel[0]).toMatchObject({ label: 'anthropic · claude-sonnet-4-5', requests: 2 });
    expect(s.daily).toHaveLength(1);
    expect(s.recent).toHaveLength(2);
  });

  it('cancels the provider call when the client disconnects, records partial usage, and frees the slot', async () => {
    const { owner, projectId, credentialId } = await setup('cancel');
    await ctx.app.listen({ port: 0, host: '127.0.0.1' }).catch(() => undefined);
    const addr = ctx.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const ac = new AbortController();
    seenSignals.length = 0;
    const res = await fetch(`http://127.0.0.1:${port}/projects/${projectId}/agent-console/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.c.cookie, 'x-csrf-token': owner.c.csrf },
      body: JSON.stringify(chat('slow-model', credentialId)),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.read();
    ac.abort();
    for (let i = 0; i < 100 && (await ctx.prisma.usageRecord.count({ where: { projectId } })) === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(seenSignals[0]?.aborted).toBe(true);
    const rec = await ctx.prisma.usageRecord.findFirstOrThrow({ where: { projectId } });
    expect(rec.reported).toBe(false);
    // Concurrency slot was released: three more runs in parallel still succeed.
    const runs = await Promise.all([1, 2, 3].map(() => owner.c.post(`/projects/${projectId}/agent-console/stream`, chat(undefined, credentialId))));
    expect(runs.map((r) => r.status)).toEqual([200, 200, 200]);
  });

  it('validates input', async () => {
    const { owner, projectId, credentialId } = await setup('valid');
    const res = await owner.c.post(`/projects/${projectId}/agent-console/stream`, { credentialId, model: 'm', messages: [] });
    expect(res.status).toBe(400);
  });
});
