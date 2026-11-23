'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Check, Play, Square, X } from 'lucide-react';
import { can, type TaskDetailDto, type TaskDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';
import { Alert, Button, Card, CardHeader, Skeleton, Textarea } from '@/components/ui';
import { MESSAGE_LABEL, TaskStateBadge, payloadText } from '@/components/collab';
import { useProject } from '../../project-context';

const EVENT_DOT: Record<string, string> = {
  state_changed: 'bg-info',
  model_call: 'bg-chart',
  tool_call: 'bg-accent',
  message: 'bg-success',
  note: 'bg-subtle',
  error: 'bg-danger',
};

export default function TaskDetailPage() {
  const { project } = useProject();
  const { taskId } = useParams<{ taskId: string }>();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const detail = useQuery({
    queryKey: ['project', project.id, 'task', taskId],
    queryFn: () => api<TaskDetailDto>(`/projects/${project.id}/tasks/${taskId}`),
  });
  const all = useQuery({ queryKey: ['project', project.id, 'tasks'], queryFn: () => api<{ tasks: TaskDto[] }>(`/projects/${project.id}/tasks`) });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['project', project.id] });
  const run = useMutation({ mutationFn: () => api(`/projects/${project.id}/tasks/${taskId}/run`, { method: 'POST' }), onSettled: invalidate });
  const cancel = useMutation({ mutationFn: () => api(`/projects/${project.id}/tasks/${taskId}/cancel`, { method: 'POST' }), onSettled: invalidate });
  const review = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => api(`/projects/${project.id}/tasks/${taskId}/review`, { method: 'POST', body: { decision, note: note.trim() || undefined } }),
    onSuccess: () => setNote(''),
    onSettled: invalidate,
  });

  if (detail.isPending) return <Skeleton className="h-64" />;
  if (detail.isError) {
    return <Alert>{detail.error instanceof ApiError && detail.error.status === 404 ? 'Task not found.' : detail.error.message}</Alert>;
  }
  const { task: t, events, messages } = detail.data;
  const byId = new Map((all.data?.tasks ?? []).map((x) => [x.id, x]));
  const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.state);
  const err = (run.error ?? cancel.error ?? review.error) as Error | null;

  return (
    <div className="space-y-6">
      <Link href={`/projects/${project.id}/tasks`} className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-3.5" /> All tasks
      </Link>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold">{t.title}</h2>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted">
            <TaskStateBadge state={t.state} />
            <span>{t.assignee ? `${t.assignee.name} · ${t.assignee.model}` : 'Unassigned'}</span>
            {t.attempt > 0 && <span>· attempt {t.attempt}</span>}
            <span>
              · {t.tokensUsed.toLocaleString()} tokens{t.tokenBudget ? ` of ${t.tokenBudget.toLocaleString()}` : ''}
            </span>
          </div>
        </div>
        <div className="flex gap-2">
          {can(project.role, 'agent.run') && (t.state === 'PENDING' || t.state === 'FAILED') && (
            <Button loading={run.isPending} onClick={() => run.mutate()} disabled={!t.assignee}>
              <Play className="size-4" /> {t.state === 'FAILED' ? 'Retry' : 'Run'}
            </Button>
          )}
          {can(project.role, 'task.assign') && !terminal && t.state !== 'PENDING' && (
            <Button variant="secondary" loading={cancel.isPending} onClick={() => cancel.mutate()}>
              <Square className="size-4" /> Cancel
            </Button>
          )}
        </div>
      </div>
      {err && <Alert>{err.message}</Alert>}

      {t.state === 'WAITING_APPROVAL' && (
        <Card className="border-accent/40">
          <CardHeader title="Approval needed" description="Dependent tasks start only after a human approves this result." />
          {can(project.role, 'task.approve') ? (
            <div className="space-y-3 p-5">
              <Textarea label="Feedback (sent to the agent if you request changes)" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flex gap-2">
                <Button loading={review.isPending && review.variables === 'approve'} onClick={() => review.mutate('approve')}>
                  <Check className="size-4" /> Approve
                </Button>
                <Button variant="secondary" loading={review.isPending && review.variables === 'reject'} onClick={() => review.mutate('reject')}>
                  <X className="size-4" /> Request changes
                </Button>
              </div>
            </div>
          ) : (
            <p className="p-5 text-sm text-muted">An admin or owner must approve it.</p>
          )}
        </Card>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-6">
          <Card>
            <CardHeader title="Task" />
            <div className="space-y-3 p-5 text-sm">
              <p className="whitespace-pre-wrap text-muted">{t.description || 'No description.'}</p>
              {t.dependsOn.length > 0 && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-subtle">Depends on</p>
                  <ul className="mt-1 space-y-1">
                    {t.dependsOn.map((id) => {
                      const d = byId.get(id);
                      return (
                        <li key={id} className="flex items-center gap-2">
                          {d && <TaskStateBadge state={d.state} />}
                          <Link href={`/projects/${project.id}/tasks/${id}`} className="hover:text-accent">
                            {d?.title ?? 'Task'}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              {t.summary && (
                <div className="rounded-md border border-success/30 bg-success/5 p-3">
                  <p className="text-xs font-medium text-success">Result</p>
                  <p className="mt-1 whitespace-pre-wrap">{t.summary}</p>
                </div>
              )}
              {t.failureReason && t.state !== 'COMPLETED' && <Alert>{t.failureReason}</Alert>}
              {t.reviewNote && <p className="text-xs text-muted">Reviewer note: {t.reviewNote}</p>}
            </div>
          </Card>

          <Card>
            <CardHeader title="Agent conversation" description="Structured messages routed by October Dev" />
            {messages.length === 0 ? (
              <p className="p-5 text-sm text-subtle">No messages yet.</p>
            ) : (
              <ol className="divide-y divide-border">
                {messages.map((m) => (
                  <li key={m.id} className="px-5 py-3 text-sm" style={{ paddingLeft: `${1.25 + Math.min(m.depth, 4) * 1}rem` }}>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 font-medium',
                          m.type === 'CONFLICT_DETECTED' || m.type === 'TASK_FAILED' ? 'bg-danger/15 text-danger' : 'bg-surface-2 text-fg',
                        )}
                      >
                        {MESSAGE_LABEL[m.type] ?? m.type}
                      </span>
                      <span className="text-muted">
                        {m.sender}
                        {m.receiver && (
                          <>
                            {' '}
                            <ArrowRight className="inline size-3" aria-label="to" /> {m.receiver}
                          </>
                        )}
                      </span>
                      <span className="ml-auto text-subtle">{timeAgo(m.createdAt)}</span>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-muted">{payloadText(m.type, m.payload)}</p>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>

        <Card className="h-fit">
          <CardHeader title="Timeline" description="Every step the agent took" />
          {events.length === 0 ? (
            <p className="p-5 text-sm text-subtle">Nothing has happened yet.</p>
          ) : (
            <ol className="space-y-3 p-5">
              {events.map((e) => (
                <li key={e.id} className="flex gap-2.5 text-xs">
                  <span className={cn('mt-1 size-2 shrink-0 rounded-full', EVENT_DOT[e.kind] ?? 'bg-subtle')} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="break-words">
                      {e.agentName && <span className="font-medium">{e.agentName} </span>}
                      <span className="text-muted">{e.kind === 'tool_call' ? `called ${e.message}` : e.message}</span>
                    </p>
                    <time className="text-subtle" dateTime={e.createdAt}>
                      {new Date(e.createdAt).toLocaleTimeString()}
                    </time>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>
    </div>
  );
}
