'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3 } from 'lucide-react';
import { can, type BudgetDto, type UsageBucket, type UsageSummaryDto } from '@october/shared';
import { api } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';
import { Alert, Button, Card, CardHeader, EmptyState, Input, Skeleton } from '@/components/ui';
import { useProject } from '../project-context';

const RANGES = [7, 30, 90] as const;
const fmtUsd = (v: number) => (v === 0 ? '$0' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
const fmtNum = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${(v / 1e3).toFixed(1)}k` : v.toLocaleString());

function Segmented<T extends string | number>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-border bg-bg p-0.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn('rounded px-2.5 py-1 text-xs transition-colors', o.value === value ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg')}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-subtle">{sub}</p>}
    </Card>
  );
}

/** Single-series daily bar chart. Missing days are filled with zero so gaps read as "no usage". */
function DailyChart({ data, days, metric }: { data: UsageSummaryDto['daily']; days: number; metric: 'cost' | 'tokens' }) {
  const [hover, setHover] = useState<number | null>(null);
  const byDate = new Map(data.map((d) => [d.date, d]));
  const series = Array.from({ length: days }, (_, i) => {
    const date = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    const d = byDate.get(date);
    return { date, value: metric === 'cost' ? (d?.costUsd ?? 0) : (d ? d.inputTokens + d.outputTokens : 0) };
  });
  const max = Math.max(...series.map((s) => s.value), 0);
  const fmt = metric === 'cost' ? fmtUsd : fmtNum;
  const h = hover !== null ? series[hover] : null;

  return (
    <div>
      <div className="relative flex h-44">
        <div className="flex w-12 shrink-0 flex-col justify-between pr-2 text-right text-[10px] tabular-nums text-subtle" aria-hidden>
          <span>{fmt(max)}</span>
          <span>0</span>
        </div>
        <div className="relative flex flex-1 items-end gap-[2px] border-b border-border" onMouseLeave={() => setHover(null)}>
          <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-border/60" aria-hidden />
          {series.map((s, i) => (
            <div
              key={s.date}
              className="group relative flex h-full flex-1 items-end"
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
              tabIndex={0}
              aria-label={`${s.date}: ${fmt(s.value)}`}
            >
              <div
                className={cn('w-full rounded-t-[4px] bg-chart transition-opacity', hover !== null && hover !== i && 'opacity-50')}
                style={{ height: max > 0 && s.value > 0 ? `max(2px, ${(s.value / max) * 100}%)` : 0 }}
              />
            </div>
          ))}
          {h && hover !== null && (
            <div
              className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-xs shadow-lg"
              style={{ left: `${((hover + 0.5) / series.length) * 100}%` }}
              role="tooltip"
            >
              <p className="text-subtle">{new Date(`${h.date}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}</p>
              <p className="font-medium tabular-nums">{metric === 'cost' ? fmtUsd(h.value) : `${h.value.toLocaleString()} tokens`}</p>
            </div>
          )}
        </div>
      </div>
      <div className="ml-12 mt-1 flex justify-between text-[10px] text-subtle" aria-hidden>
        <span>{series[0]?.date.slice(5)}</span>
        <span>{series.at(-1)?.date.slice(5)}</span>
      </div>
    </div>
  );
}

function BucketTable({ title, rows, total }: { title: string; rows: UsageBucket[]; total: number }) {
  return (
    <Card>
      <CardHeader title={title} />
      {rows.length === 0 ? (
        <p className="p-5 text-sm text-subtle">No usage in this period.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-subtle">
              <th className="px-5 py-2 font-normal">Name</th>
              <th className="px-2 py-2 text-right font-normal">Requests</th>
              <th className="px-2 py-2 text-right font-normal">Tokens in / out</th>
              <th className="px-5 py-2 text-right font-normal">Cost</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="max-w-0 px-5 py-2.5">
                  <p className="truncate">{r.label}</p>
                  <div className="mt-1 h-1 rounded-full bg-surface-2" aria-hidden>
                    <div className="h-1 rounded-full bg-chart" style={{ width: `${total > 0 ? (r.costUsd / total) * 100 : 0}%` }} />
                  </div>
                </td>
                <td className="px-2 py-2.5 text-right tabular-nums text-muted">{r.requests}</td>
                <td className="px-2 py-2.5 text-right tabular-nums text-muted">
                  {fmtNum(r.inputTokens)} / {fmtNum(r.outputTokens)}
                </td>
                <td className="px-5 py-2.5 text-right tabular-nums">{fmtUsd(r.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function BudgetCard({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const budget = useQuery({ queryKey: ['project', projectId, 'budget'], queryFn: () => api<{ budget: BudgetDto }>(`/projects/${projectId}/budget`) });
  const save = useMutation({
    mutationFn: (body: { monthlyCostLimitUsd: number | null; perUserMonthlyCostLimitUsd: number | null }) =>
      api<{ budget: BudgetDto }>(`/projects/${projectId}/budget`, { method: 'PUT', body }),
    onSuccess: (r) => qc.setQueryData(['project', projectId, 'budget'], r),
  });
  if (budget.isPending) return <Skeleton className="h-40" />;
  if (budget.isError) return <Alert>{budget.error.message}</Alert>;
  const b = budget.data.budget;
  const pct = b.monthlyCostLimitUsd ? Math.min(100, (b.monthToDateUsd / b.monthlyCostLimitUsd) * 100) : null;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const num = (k: string) => {
      const v = String(f.get(k) ?? '').trim();
      return v === '' ? null : Number(v);
    };
    save.mutate({ monthlyCostLimitUsd: num('project'), perUserMonthlyCostLimitUsd: num('user') });
  }

  return (
    <Card>
      <CardHeader title="Monthly budget" description="Soft limits on estimated spend, checked before each request." />
      <div className="space-y-4 p-5">
        <div>
          <div className="flex items-baseline justify-between text-sm">
            <span className="text-muted">Project this month</span>
            <span className="tabular-nums">
              {fmtUsd(b.monthToDateUsd)}
              {b.monthlyCostLimitUsd !== null && <span className="text-subtle"> / {fmtUsd(b.monthlyCostLimitUsd)}</span>}
            </span>
          </div>
          {pct !== null && (
            <div className="mt-2 h-1.5 rounded-full bg-surface-2" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Project budget used">
              <div className={cn('h-1.5 rounded-full', pct >= 100 ? 'bg-danger' : pct >= 80 ? 'bg-accent' : 'bg-success')} style={{ width: `${pct}%` }} />
            </div>
          )}
          <p className="mt-2 text-xs text-subtle">
            Your share: {fmtUsd(b.myMonthToDateUsd)}
            {b.perUserMonthlyCostLimitUsd !== null && ` of ${fmtUsd(b.perUserMonthlyCostLimitUsd)} per-person limit`}
          </p>
        </div>
        {canEdit ? (
          <form onSubmit={onSubmit} className="space-y-3" key={`${b.monthlyCostLimitUsd}-${b.perUserMonthlyCostLimitUsd}`}>
            {save.error && <Alert>{save.error.message}</Alert>}
            <Input label="Project limit (USD / month)" name="project" type="number" min="0" step="0.01" defaultValue={b.monthlyCostLimitUsd ?? ''} placeholder="No limit" />
            <Input label="Per-person limit (USD / month)" name="user" type="number" min="0" step="0.01" defaultValue={b.perUserMonthlyCostLimitUsd ?? ''} placeholder="No limit" />
            <Button type="submit" size="sm" loading={save.isPending}>
              Save limits
            </Button>
          </form>
        ) : (
          <p className="text-xs text-subtle">Only project owners can change limits.</p>
        )}
        <p className="border-t border-border pt-3 text-xs text-subtle">
          Shared project credits (a pooled wallet) aren&apos;t available yet. Today, each request is billed to the key of the person who runs it.
        </p>
      </div>
    </Card>
  );
}

export default function UsagePage() {
  const { project } = useProject();
  const [days, setDays] = useState<number>(30);
  const [metric, setMetric] = useState<'cost' | 'tokens'>('cost');
  const usage = useQuery({
    queryKey: ['project', project.id, 'usage', days],
    queryFn: () => api<UsageSummaryDto>(`/projects/${project.id}/usage?days=${days}`),
  });

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0 space-y-6">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented label="Time range" value={days} onChange={setDays} options={RANGES.map((d) => ({ value: d, label: `${d} days` }))} />
          <Segmented label="Metric" value={metric} onChange={setMetric} options={[{ value: 'cost', label: 'Cost' }, { value: 'tokens', label: 'Tokens' }]} />
        </div>

        {usage.isPending ? (
          <Skeleton className="h-72" />
        ) : usage.isError ? (
          <Alert>{usage.error.message}</Alert>
        ) : usage.data.totals.requests === 0 ? (
          <Card>
            <EmptyState icon={<BarChart3 className="size-5" />} title="No model usage yet" description="Requests from the agent console and, later, agents running tasks will show up here." />
          </Card>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label="Estimated cost" value={fmtUsd(usage.data.totals.costUsd)} sub={usage.data.totals.unpricedRequests ? `${usage.data.totals.unpricedRequests} unpriced requests` : undefined} />
              <Stat label="Requests" value={usage.data.totals.requests.toLocaleString()} />
              <Stat label="Input tokens" value={fmtNum(usage.data.totals.inputTokens)} sub={usage.data.totals.cachedTokens ? `${fmtNum(usage.data.totals.cachedTokens)} cached` : undefined} />
              <Stat label="Output tokens" value={fmtNum(usage.data.totals.outputTokens)} />
            </div>
            <Card>
              <CardHeader title={metric === 'cost' ? 'Estimated cost per day' : 'Tokens per day'} description="UTC days" />
              <div className="p-5">
                <DailyChart data={usage.data.daily} days={days} metric={metric} />
              </div>
            </Card>
            <BucketTable title="By person" rows={usage.data.byUser} total={usage.data.totals.costUsd} />
            <BucketTable title="By model" rows={usage.data.byModel} total={usage.data.totals.costUsd} />
            <Card>
              <CardHeader title="Recent requests" />
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-subtle">
                      <th className="px-5 py-2 font-normal">When</th>
                      <th className="px-2 py-2 font-normal">Who</th>
                      <th className="px-2 py-2 font-normal">Model</th>
                      <th className="px-2 py-2 text-right font-normal">In / out</th>
                      <th className="px-5 py-2 text-right font-normal">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {usage.data.recent.map((r) => (
                      <tr key={r.id}>
                        <td className="whitespace-nowrap px-5 py-2 text-muted">{timeAgo(r.createdAt)}</td>
                        <td className="px-2 py-2">{r.user ?? 'Deleted user'}</td>
                        <td className="px-2 py-2 font-mono text-xs">{r.model}</td>
                        <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-muted">
                          {fmtNum(r.inputTokens)} / {fmtNum(r.outputTokens)}
                          {!r.reported && <span title="Estimated: the provider didn't report usage (e.g. the request was stopped)"> *</span>}
                        </td>
                        <td className="px-5 py-2 text-right tabular-nums">{r.priced ? fmtUsd(r.costUsd) : <span className="text-subtle">not priced</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="px-5 py-3 text-xs text-subtle">* estimated token count. Costs are estimates from list prices; your provider invoice is authoritative.</p>
            </Card>
          </>
        )}
      </div>
      <BudgetCard projectId={project.id} canEdit={can(project.role, 'budget.update')} />
    </div>
  );
}
