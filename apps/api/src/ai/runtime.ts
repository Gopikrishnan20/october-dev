import type { PrismaClient } from '@prisma/client';
import {
  PRICE_TABLE_VERSION,
  estimateCostMicros,
  estimateTokens,
  type AgentMessage,
  type AgentProvider,
  type ChatStreamEvent,
  type ProviderId,
} from '@october/shared';
import type { ProviderFactory } from '@october/providers';
import type { Env } from '../env';
import { HttpError } from '../lib/errors';
import { modelCalls, modelTokens } from '../lib/metrics';
import { loadOwnCredential, openApiKey } from './credentials';

export const MAX_CONCURRENT_RUNS_PER_USER = 3;

export interface UsageInput {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  reported: boolean;
}

/** One row per model call, attributed to the user whose credential paid for it. Returns cost in micro-USD or null if unpriced. */
export async function recordUsage(
  prisma: PrismaClient,
  r: {
    userId: string;
    projectId: string;
    credentialId: string;
    taskId: string | null;
    agentId: string | null;
    provider: ProviderId;
    model: string;
    usage: UsageInput;
    durationMs: number;
  },
): Promise<number | null> {
  const cost = estimateCostMicros(r.provider, r.model, r.usage);
  modelTokens.inc({ provider: r.provider, direction: 'input' }, r.usage.inputTokens);
  modelTokens.inc({ provider: r.provider, direction: 'output' }, r.usage.outputTokens);
  modelCalls.inc({ provider: r.provider, reported: String(r.usage.reported) });
  await prisma.usageRecord.create({
    data: {
      userId: r.userId,
      projectId: r.projectId,
      credentialId: r.credentialId,
      taskId: r.taskId,
      agentId: r.agentId,
      provider: r.provider,
      model: r.model,
      inputTokens: r.usage.inputTokens,
      outputTokens: r.usage.outputTokens,
      cachedTokens: r.usage.cachedInputTokens,
      estimatedCostMicros: BigInt(cost ?? 0),
      priceTableVersion: cost === null ? 'unpriced' : PRICE_TABLE_VERSION,
      reported: r.usage.reported,
      durationMs: r.durationMs,
    },
  });
  return cost;
}

export function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function monthToDateMicros(prisma: PrismaClient, projectId: string, userId?: string): Promise<bigint> {
  const agg = await prisma.usageRecord.aggregate({
    where: { projectId, createdAt: { gte: monthStart() }, ...(userId ? { userId } : {}) },
    _sum: { estimatedCostMicros: true },
  });
  return agg._sum.estimatedCostMicros ?? 0n;
}

/**
 * Soft caps, checked before each request. A single request can push spend past
 * the cap; the next one is refused. Unpriced models record $0 and aren't capped.
 */
export async function assertWithinBudget(prisma: PrismaClient, projectId: string, userId: string) {
  const budget = await prisma.projectBudget.findUnique({ where: { projectId } });
  if (!budget) return;
  if (budget.monthlyCostLimitMicros !== null) {
    if ((await monthToDateMicros(prisma, projectId)) >= budget.monthlyCostLimitMicros) {
      throw new HttpError(403, 'BUDGET_EXCEEDED', "This project has reached its monthly AI spending limit. An owner can raise it on the Usage page.");
    }
  }
  if (budget.perUserMonthlyCostLimitMicros !== null) {
    if ((await monthToDateMicros(prisma, projectId, userId)) >= budget.perUserMonthlyCostLimitMicros) {
      throw new HttpError(403, 'BUDGET_EXCEEDED', 'You have reached your monthly AI spending limit for this project.');
    }
  }
}

/** Per-user concurrent-run limiter (single instance; moves to Redis with the worker). */
export class ConcurrencyLimiter {
  private readonly running = new Map<string, number>();
  constructor(private readonly max = MAX_CONCURRENT_RUNS_PER_USER) {}
  acquire(userId: string): () => void {
    const n = this.running.get(userId) ?? 0;
    if (n >= this.max) {
      throw new HttpError(429, 'TOO_MANY_CONCURRENT_RUNS', `You already have ${n} model requests running. Wait for one to finish.`);
    }
    this.running.set(userId, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = (this.running.get(userId) ?? 1) - 1;
      if (cur <= 0) this.running.delete(userId);
      else this.running.set(userId, cur);
    };
  }
}

export interface RunRequest {
  userId: string;
  projectId: string;
  credentialId: string;
  model: string;
  messages: AgentMessage[];
  maxOutputTokens: number;
  taskId?: string | null;
  agentId?: string | null;
}

export interface PreparedRun {
  provider: ProviderId;
  execute(signal: AbortSignal, emit: (ev: ChatStreamEvent) => void): Promise<void>;
}

export class ModelRuntime {
  constructor(
    private readonly deps: { prisma: PrismaClient; env: Env; providers: ProviderFactory; limiter: ConcurrencyLimiter },
  ) {}

  /** Validates everything that should fail as a normal HTTP error before any streaming starts. */
  async prepare(req: RunRequest): Promise<PreparedRun> {
    const { prisma, env, providers, limiter } = this.deps;
    const cred = await loadOwnCredential(prisma, req.userId, req.credentialId);
    await assertWithinBudget(prisma, req.projectId, req.userId);
    const release = limiter.acquire(req.userId);
    let adapter: AgentProvider;
    try {
      // Decrypted only here, used only to construct the SDK client, never logged or returned.
      adapter = providers(cred.provider, openApiKey(env, cred));
    } catch (e) {
      release();
      throw e;
    }

    const record = (u: UsageInput, model: string, durationMs: number) =>
      recordUsage(prisma, {
        userId: req.userId,
        projectId: req.projectId,
        credentialId: cred.id,
        taskId: req.taskId ?? null,
        agentId: req.agentId ?? null,
        provider: cred.provider,
        model,
        usage: u,
        durationMs,
      });

    return {
      provider: cred.provider,
      execute: async (signal, emit) => {
        const started = Date.now();
        let text = '';
        try {
          for await (const ev of adapter.stream(req.messages, {
            projectId: req.projectId,
            taskId: req.taskId ?? null,
            agentId: req.agentId ?? null,
            userId: req.userId,
            model: req.model,
            maxOutputTokens: req.maxOutputTokens,
            signal,
          })) {
            if (ev.type === 'text_delta') {
              text += ev.text;
              emit({ type: 'text', text: ev.text });
            } else if (ev.type === 'done') {
              const r = ev.response;
              const costMicros = await record(r.usage, r.model, r.durationMs);
              emit({ type: 'done', stopReason: r.stopReason, usage: r.usage, costMicros, durationMs: r.durationMs });
            } else if (ev.type === 'error') {
              // If output was produced before the failure, the provider likely billed it: record an estimate.
              if (text) {
                await record(
                  {
                    inputTokens: req.messages.reduce((n, m) => n + estimateTokens(m.content), 0),
                    outputTokens: estimateTokens(text),
                    cachedInputTokens: null,
                    reported: false,
                  },
                  req.model,
                  Date.now() - started,
                );
              }
              emit({ type: 'error', code: `PROVIDER_${ev.kind.toUpperCase()}`, message: ev.message });
            }
          }
        } finally {
          release();
        }
      },
    };
  }
}
