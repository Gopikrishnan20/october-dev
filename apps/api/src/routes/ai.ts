import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import {
  ChatStreamInput,
  UpdateBudgetInput,
  type BudgetDto,
  type ChatStreamEvent,
  type UsageBucket,
  type UsageSummaryDto,
} from '@october/shared';
import { requireUser } from '../auth/session';
import { requireProjectPermission } from '../auth/access';
import { parse } from '../lib/errors';
import { audit } from '../lib/audit';
import { ConcurrencyLimiter, ModelRuntime, monthToDateMicros } from '../ai/runtime';

const ProjectParams = z.object({ projectId: z.string().min(1) });
const usd = (micros: bigint | number | null | undefined) => Number(micros ?? 0) / 1_000_000;
const toMicros = (v: number | null) => (v === null ? null : BigInt(Math.round(v * 1_000_000)));

export async function aiRoutes(app: FastifyInstance) {
  const { prisma, env, providers } = app.deps;
  const runtime = new ModelRuntime({ prisma, env, providers, limiter: new ConcurrencyLimiter() });

  // ---------------- agent console: streamed model call (SSE) ----------------
  app.post(
    '/projects/:projectId/agent-console/stream',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: (req) => req.auth?.user.id ?? req.ip } } },
    async (req, reply) => {
      const { user } = requireUser(req);
      const { projectId } = parse(ProjectParams, req.params);
      await requireProjectPermission(prisma, user.id, projectId, 'agent.run');
      const input = parse(ChatStreamInput, req.body);

      // Credential ownership, budget and concurrency fail as ordinary JSON errors.
      const run = await runtime.prepare({
        userId: user.id,
        projectId,
        credentialId: input.credentialId,
        model: input.model,
        maxOutputTokens: input.maxOutputTokens,
        messages: [
          ...(input.system ? [{ role: 'system' as const, content: input.system, trusted: true }] : []),
          // Typed by the signed-in developer, so trusted; the model's own prior turns are its output.
          ...input.messages.map((m) => ({ role: m.role, content: m.content, trusted: true })),
        ],
      });

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      const emit = (ev: ChatStreamEvent) => {
        if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      };
      emit({ type: 'start', requestId: req.id });
      try {
        await run.execute(ac.signal, emit);
      } catch (e) {
        req.log.error({ err: e }, 'agent console run failed');
        emit({ type: 'error', code: 'INTERNAL', message: 'The run failed unexpectedly' });
      } finally {
        if (!res.writableEnded) res.end();
      }
    },
  );

  // ---------------- budgets ----------------
  async function budgetDto(projectId: string, userId: string): Promise<BudgetDto> {
    const b = await prisma.projectBudget.findUnique({ where: { projectId } });
    return {
      monthlyCostLimitUsd: b?.monthlyCostLimitMicros != null ? usd(b.monthlyCostLimitMicros) : null,
      perUserMonthlyCostLimitUsd: b?.perUserMonthlyCostLimitMicros != null ? usd(b.perUserMonthlyCostLimitMicros) : null,
      sharedCreditsEnabled: b?.sharedCreditsEnabled ?? false,
      monthToDateUsd: usd(await monthToDateMicros(prisma, projectId)),
      myMonthToDateUsd: usd(await monthToDateMicros(prisma, projectId, userId)),
    };
  }

  app.get('/projects/:projectId/budget', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'usage.read');
    return { budget: await budgetDto(projectId, user.id) };
  });

  app.put('/projects/:projectId/budget', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'budget.update');
    const input = parse(UpdateBudgetInput, req.body);
    const data = {
      monthlyCostLimitMicros: toMicros(input.monthlyCostLimitUsd),
      perUserMonthlyCostLimitMicros: toMicros(input.perUserMonthlyCostLimitUsd),
    };
    await prisma.projectBudget.upsert({ where: { projectId }, update: data, create: { projectId, ...data } });
    await audit(prisma, { action: 'budget.updated', actorUserId: user.id, projectId, metadata: { ...input } });
    return { budget: await budgetDto(projectId, user.id) };
  });

  // ---------------- usage dashboard ----------------
  app.get('/projects/:projectId/usage', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'usage.read');
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    const since = new Date(Date.now() - days * 86_400_000);
    const where = { projectId, createdAt: { gte: since } };
    const sums = { inputTokens: true, outputTokens: true, cachedTokens: true, estimatedCostMicros: true } as const;

    const [totals, unpriced, byUserRaw, byModelRaw, daily, recent] = await Promise.all([
      prisma.usageRecord.aggregate({ where, _sum: sums, _count: true }),
      prisma.usageRecord.count({ where: { ...where, priceTableVersion: 'unpriced' } }),
      prisma.usageRecord.groupBy({ by: ['userId'], where, _sum: sums, _count: true }),
      prisma.usageRecord.groupBy({ by: ['provider', 'model'], where, _sum: sums, _count: true }),
      prisma.$queryRaw<Array<{ day: Date; input: bigint; output: bigint; cost: bigint }>>(Prisma.sql`
        SELECT date_trunc('day', "createdAt") AS day,
               SUM("inputTokens")::bigint AS input,
               SUM("outputTokens")::bigint AS output,
               SUM("estimatedCostMicros")::bigint AS cost
        FROM "UsageRecord"
        WHERE "projectId" = ${projectId} AND "createdAt" >= ${since}
        GROUP BY 1 ORDER BY 1`),
      prisma.usageRecord.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: { user: { select: { name: true } } },
      }),
    ]);

    const names = new Map(
      (
        await prisma.user.findMany({
          where: { id: { in: byUserRaw.flatMap((r) => (r.userId ? [r.userId] : [])) } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name]),
    );
    const bucket = (key: string, label: string, r: { _count: number; _sum: { inputTokens: number | null; outputTokens: number | null; cachedTokens: number | null; estimatedCostMicros: bigint | null } }): UsageBucket => ({
      key,
      label,
      requests: r._count,
      inputTokens: r._sum.inputTokens ?? 0,
      outputTokens: r._sum.outputTokens ?? 0,
      cachedTokens: r._sum.cachedTokens ?? 0,
      costUsd: usd(r._sum.estimatedCostMicros),
    });
    const byCost = (a: UsageBucket, b: UsageBucket) => b.costUsd - a.costUsd || b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens);

    const summary: UsageSummaryDto = {
      since: since.toISOString(),
      totals: { ...bucket('total', 'Total', totals), unpricedRequests: unpriced },
      byUser: byUserRaw
        .map((r) => bucket(r.userId ?? 'deleted', r.userId ? (names.get(r.userId) ?? 'Unknown') : 'Deleted user', r))
        .sort(byCost),
      byModel: byModelRaw.map((r) => bucket(`${r.provider}:${r.model}`, `${r.provider} · ${r.model}`, r)).sort(byCost),
      daily: daily.map((d) => ({
        date: d.day.toISOString().slice(0, 10),
        inputTokens: Number(d.input),
        outputTokens: Number(d.output),
        costUsd: usd(d.cost),
      })),
      recent: recent.map((r) => ({
        id: r.id,
        user: r.user?.name ?? null,
        provider: r.provider,
        model: r.model,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cachedTokens: r.cachedTokens,
        costUsd: usd(r.estimatedCostMicros),
        priced: r.priceTableVersion !== 'unpriced',
        reported: r.reported,
        durationMs: r.durationMs,
        createdAt: r.createdAt.toISOString(),
      })),
    };
    return summary;
  });
}
