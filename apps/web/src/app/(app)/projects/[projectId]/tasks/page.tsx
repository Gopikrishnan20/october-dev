'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ListTodo, Play, Plus, Sparkles, Square, X } from 'lucide-react';
import { can, type AgentDto, type RepositoryDto, type TaskDto, type TaskState } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, Textarea } from '@/components/ui';
import { TaskStateBadge } from '@/components/collab';
import { useProject } from '../project-context';

const COLUMNS: Array<{ title: string; states: TaskState[] }> = [
  { title: 'To do', states: ['PENDING'] },
  { title: 'Waiting', states: ['WAITING_DEPENDENCY', 'ASSIGNED'] },
  { title: 'Running', states: ['RUNNING'] },
  { title: 'Needs approval', states: ['WAITING_APPROVAL'] },
  { title: 'Done', states: ['COMPLETED'] },
  { title: 'Failed / cancelled', states: ['FAILED', 'CANCELLED'] },
];

function useTaskActions(projectId: string) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ['project', projectId] });
  const run = useMutation({ mutationFn: (id: string) => api(`/projects/${projectId}/tasks/${id}/run`, { method: 'POST' }), onSettled: invalidate });
  const cancel = useMutation({ mutationFn: (id: string) => api(`/projects/${projectId}/tasks/${id}/cancel`, { method: 'POST' }), onSettled: invalidate });
  return { run, cancel };
}

function NewTask({ projectId, agents, tasks, onDone }: { projectId: string; agents: AgentDto[]; tasks: TaskDto[]; onDone: () => void }) {
  const qc = useQueryClient();
  const repos = useQuery({ queryKey: ['project', projectId, 'code', 'repos'], queryFn: () => api<{ repositories: RepositoryDto[] }>(`/projects/${projectId}/repositories`) });
  const [deps, setDeps] = useState<string[]>([]);
  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/projects/${projectId}/tasks`, { method: 'POST', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'tasks'] });
      onDone();
    },
  });
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const budget = String(f.get('tokenBudget') ?? '').trim();
    create.mutate({
      title: f.get('title'),
      description: f.get('description') ?? '',
      assigneeAgentId: f.get('agent') || null,
      dependsOn: deps,
      requiresApproval: f.get('approval') === 'on',
      tokenBudget: budget ? Number(budget) : null,
      repositoryId: f.get('repo') || null,
    });
  }
  const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors : {};
  const candidates = tasks.filter((t) => t.state !== 'CANCELLED');
  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">New task</h2>
          <button type="button" onClick={onDone} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        {create.error && <Alert>{create.error.message}</Alert>}
        <Input label="Title" name="title" required autoFocus error={fieldErrors.title} placeholder="Build backend authentication" />
        <Textarea label="Description and acceptance criteria" name="description" placeholder="What should the agent produce? How will you know it's done?" />
        <div className="grid gap-4 sm:grid-cols-2">
          <Select label="Assign to agent" name="agent" defaultValue="">
            <option value="">Unassigned</option>
            {agents
              .filter((a) => a.status !== 'DISABLED')
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.model}, {a.runtime === 'local' ? `${a.isMine ? 'your' : `${a.owner.name}'s`} own ${a.localTool === 'codex' ? 'Codex' : 'Claude Code'}` : a.isMine ? 'your key' : `${a.owner.name}'s key`})
                </option>
              ))}
          </Select>
          <Input label="Token budget (optional)" name="tokenBudget" type="number" min={1000} step={1000} placeholder="No limit" />
        </div>
        {!!repos.data?.repositories.length && (
          <Select label="Repository" name="repo" defaultValue={repos.data.repositories[0]!.id}>
            <option value="">None: text output only</option>
            {repos.data.repositories.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName}: agent works on its own branch, changes go to code review
              </option>
            ))}
          </Select>
        )}
        {candidates.length > 0 && (
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">Depends on</legend>
            <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
              {candidates.map((t) => {
                const on = deps.includes(t.id);
                return (
                  <button
                    type="button"
                    key={t.id}
                    aria-pressed={on}
                    onClick={() => setDeps((d) => (on ? d.filter((x) => x !== t.id) : [...d, t.id]))}
                    className={cn('rounded-full border px-2.5 py-1 text-xs', on ? 'border-accent bg-accent/15 text-fg' : 'border-border text-muted hover:text-fg')}
                  >
                    {t.title}
                  </button>
                );
              })}
            </div>
          </fieldset>
        )}
        <label className="flex items-center gap-2 text-sm text-muted">
          <input type="checkbox" name="approval" className="accent-[var(--color-accent)]" />
          Require human approval before dependent tasks can use the result
        </label>
        <div className="flex justify-end">
          <Button type="submit" loading={create.isPending}>
            Create task
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PlanWithAgent({ projectId, agents, onDone }: { projectId: string; agents: AgentDto[]; onDone: () => void }) {
  const qc = useQueryClient();
  const plan = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ tasks: TaskDto[] }>(`/projects/${projectId}/plan`, { method: 'POST', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['project', projectId] });
      onDone();
    },
  });
  const usable = agents.filter((a) => a.status !== 'DISABLED');
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    plan.mutate({ goal: f.get('goal'), plannerAgentId: f.get('planner') });
  }
  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Plan with an agent</h2>
          <button type="button" onClick={onDone} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        <p className="text-sm text-muted">Describe the goal. The agent proposes tasks, dependencies and who should do each. Nothing runs until you review and press Run.</p>
        {plan.error && <Alert>{plan.error.message}</Alert>}
        <Textarea label="Goal" name="goal" required placeholder="Build an e-commerce application with authentication, product catalog, cart, and checkout." />
        <Select label="Planner" name="planner" defaultValue={usable[0]?.id}>
          {usable.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ({a.model})
            </option>
          ))}
        </Select>
        <div className="flex justify-end">
          <Button type="submit" loading={plan.isPending} disabled={!usable.length}>
            <Sparkles className="size-4" /> Propose tasks
          </Button>
        </div>
      </form>
    </Card>
  );
}

function TaskCard({ t, byId, projectId, canRun, canCancel }: { t: TaskDto; byId: Map<string, TaskDto>; projectId: string; canRun: boolean; canCancel: boolean }) {
  const { run, cancel } = useTaskActions(projectId);
  const deps = t.dependsOn.map((id) => byId.get(id)).filter(Boolean) as TaskDto[];
  const err = (run.error ?? cancel.error) as Error | null;
  const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.state);
  return (
    <div className="rounded-md border border-border bg-bg p-3 text-sm animate-fade-in">
      <Link href={`/projects/${projectId}/tasks/${t.id}`} className="font-medium hover:text-accent">
        {t.title}
      </Link>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <TaskStateBadge state={t.state} />
        {t.requiresApproval && <span className="text-[11px] text-subtle">approval</span>}
      </div>
      <p className="mt-1.5 text-xs text-muted">{t.assignee ? `${t.assignee.name} · ${t.assignee.model}` : 'Unassigned'}</p>
      {deps.length > 0 && (
        <p className="mt-1 text-xs text-subtle">
          After: {deps.map((d) => `${d.title}${d.state === 'COMPLETED' ? ' ✓' : ''}`).join(', ')}
        </p>
      )}
      {t.failureReason && t.state !== 'COMPLETED' && <p className="mt-1 line-clamp-2 text-xs text-danger">{t.failureReason}</p>}
      {err && <p className="mt-1 text-xs text-danger">{err.message}</p>}
      <div className="mt-2 flex gap-1.5">
        {canRun && (t.state === 'PENDING' || t.state === 'FAILED') && (
          <Button size="sm" variant="secondary" loading={run.isPending} onClick={() => run.mutate(t.id)} disabled={!t.assignee} title={t.assignee ? undefined : 'Assign an agent first'}>
            <Play className="size-3.5" /> {t.state === 'FAILED' ? 'Retry' : 'Run'}
          </Button>
        )}
        {canCancel && !terminal && t.state !== 'PENDING' && (
          <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate(t.id)}>
            <Square className="size-3.5" /> Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

export default function TasksPage() {
  const { project } = useProject();
  const [panel, setPanel] = useState<'none' | 'task' | 'plan'>('none');
  const tasks = useQuery({ queryKey: ['project', project.id, 'tasks'], queryFn: () => api<{ tasks: TaskDto[] }>(`/projects/${project.id}/tasks`) });
  const agents = useQuery({ queryKey: ['project', project.id, 'agents'], queryFn: () => api<{ agents: AgentDto[] }>(`/projects/${project.id}/agents`) });
  const { run } = useTaskActions(project.id);

  if (tasks.isPending || agents.isPending) return <Skeleton className="h-64" />;
  if (tasks.isError) return <Alert>{tasks.error.message}</Alert>;
  if (agents.isError) return <Alert>{agents.error.message}</Alert>;

  const all = tasks.data.tasks;
  const byId = new Map(all.map((t) => [t.id, t]));
  const parents = new Set(all.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const plans = all.filter((t) => parents.has(t.id));
  const work = all.filter((t) => !parents.has(t.id));
  const canCreate = can(project.role, 'task.create');
  const canRun = can(project.role, 'agent.run');
  const canCancel = can(project.role, 'task.assign');
  const runnable = (ids: string[]) => ids.map((id) => byId.get(id)!).filter((t) => t.state === 'PENDING' && t.assignee);

  return (
    <div className="space-y-6">
      {canCreate && panel === 'none' && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setPanel('task')}>
            <Plus className="size-4" /> New task
          </Button>
          <Button variant="secondary" onClick={() => setPanel('plan')} disabled={!agents.data.agents.length} title={agents.data.agents.length ? undefined : 'Add an agent first'}>
            <Sparkles className="size-4" /> Plan with an agent
          </Button>
        </div>
      )}
      {panel === 'task' && <NewTask projectId={project.id} agents={agents.data.agents} tasks={work} onDone={() => setPanel('none')} />}
      {panel === 'plan' && <PlanWithAgent projectId={project.id} agents={agents.data.agents} onDone={() => setPanel('none')} />}

      {plans.map((p) => {
        const children = work.filter((t) => t.parentId === p.id);
        const done = children.filter((t) => t.state === 'COMPLETED').length;
        const ready = runnable(children.map((c) => c.id));
        return (
          <Card key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <Sparkles className="size-4 text-accent" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{p.title}</p>
              <p className="text-xs text-muted">
                Plan · {done}/{children.length} tasks done
              </p>
            </div>
            <div className="h-1.5 w-32 rounded-full bg-surface-2" aria-hidden>
              <div className="h-1.5 rounded-full bg-success" style={{ width: `${children.length ? (done / children.length) * 100 : 0}%` }} />
            </div>
            {canRun && ready.length > 0 && (
              <Button
                size="sm"
                loading={run.isPending}
                onClick={async () => {
                  for (const t of ready) await run.mutateAsync(t.id).catch(() => undefined);
                }}
              >
                <Play className="size-3.5" /> Run {ready.length} assigned
              </Button>
            )}
          </Card>
        );
      })}

      {work.length === 0 ? (
        <Card>
          <EmptyState icon={<ListTodo className="size-5" />} title="No tasks yet" description="Create tasks and assign them to agents, or ask an agent to plan the work for you." />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {COLUMNS.map((col) => {
            const items = work.filter((t) => col.states.includes(t.state));
            return (
              <section key={col.title} aria-label={col.title} className="rounded-lg border border-border bg-surface p-3">
                <h2 className="mb-3 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-muted">
                  {col.title} <span className="tabular-nums text-subtle">{items.length}</span>
                </h2>
                <div className="space-y-2">
                  {items.length === 0 && <p className="py-4 text-center text-xs text-subtle">Nothing here</p>}
                  {items.map((t) => (
                    <TaskCard key={t.id} t={t} byId={byId} projectId={project.id} canRun={canRun} canCancel={canCancel} />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
