'use client';

import type { TaskState } from '@october/shared';
import { cn } from '@/lib/utils';

const STATE_STYLE: Record<TaskState, string> = {
  PENDING: 'border-border text-muted',
  ASSIGNED: 'border-info/40 text-info',
  RUNNING: 'border-accent/50 text-accent',
  WAITING_DEPENDENCY: 'border-border text-subtle',
  WAITING_APPROVAL: 'border-accent/50 text-accent',
  COMPLETED: 'border-success/40 text-success',
  FAILED: 'border-danger/50 text-danger',
  CANCELLED: 'border-border text-subtle line-through',
};

const STATE_LABEL: Record<TaskState, string> = {
  PENDING: 'To do',
  ASSIGNED: 'Queued',
  RUNNING: 'Running',
  WAITING_DEPENDENCY: 'Waiting on dependencies',
  WAITING_APPROVAL: 'Needs approval',
  COMPLETED: 'Done',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
};

export function TaskStateBadge({ state }: { state: TaskState }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium', STATE_STYLE[state])}>
      {state === 'RUNNING' && <span className="size-1.5 animate-pulse rounded-full bg-accent" aria-hidden />}
      {STATE_LABEL[state]}
    </span>
  );
}

export function AgentStatusDot({ status }: { status: string }) {
  const color = status === 'BUSY' ? 'bg-accent animate-pulse' : status === 'IDLE' ? 'bg-success' : 'bg-subtle';
  return <span className={cn('inline-block size-2 rounded-full', color)} aria-label={status.toLowerCase()} title={status.toLowerCase()} />;
}

export const MESSAGE_LABEL: Record<string, string> = {
  TASK_ASSIGNED: 'Task assigned',
  TASK_ACCEPTED: 'Accepted',
  TASK_COMPLETED: 'Completed',
  TASK_FAILED: 'Failed',
  CONTEXT_REQUEST: 'Question',
  CONTEXT_RESPONSE: 'Answer',
  HELP_REQUEST: 'Help request',
  REVIEW_REQUEST: 'Review request',
  REVIEW_RESPONSE: 'Review',
  CONFLICT_DETECTED: 'Conflict',
  EXECUTION_STATUS: 'Status',
};

/** Human-readable text for a protocol payload. */
export function payloadText(type: string, p: Record<string, unknown>): string {
  const s = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '');
  switch (type) {
    case 'TASK_ASSIGNED':
      return s('title');
    case 'TASK_COMPLETED':
      return s('summary');
    case 'TASK_FAILED':
      return s('reason');
    case 'CONTEXT_REQUEST':
      return s('question');
    case 'CONTEXT_RESPONSE':
      return s('answer');
    case 'HELP_REQUEST':
      return s('problem');
    case 'REVIEW_REQUEST':
      return s('focus');
    case 'REVIEW_RESPONSE': {
      const comments = Array.isArray(p.comments) ? (p.comments as Array<{ body?: string }>).map((c) => c.body).join('\n') : '';
      return `Verdict: ${s('verdict').replace('_', ' ')}\n${comments}`;
    }
    case 'CONFLICT_DETECTED':
      return s('detail');
    default:
      return JSON.stringify(p, null, 2);
  }
}
