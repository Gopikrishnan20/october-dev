'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Check, Plus, ShieldAlert, Trash2, X } from 'lucide-react';
import { CONTEXT_KINDS, can, type ContextEntryDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { timeAgo } from '@/lib/utils';
import { Alert, Button, Card, EmptyState, Input, Select, Skeleton, Textarea } from '@/components/ui';
import { useProject } from '../project-context';

const KIND_LABEL: Record<string, string> = {
  DESCRIPTION: 'Description',
  API_CONTRACT: 'API contract',
  DECISION: 'Decision',
  PROGRESS: 'Progress',
  TEST_RESULT: 'Test result',
  SUMMARY: 'Summary',
  NOTE: 'Note',
};

function EntryForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/projects/${projectId}/context`, { method: 'PUT', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'context'] });
      onDone();
    },
  });
  const fe = save.error instanceof ApiError ? save.error.fieldErrors : {};
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    save.mutate({ kind: f.get('kind'), key: f.get('key'), title: f.get('title'), content: f.get('content') });
  }
  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Add context</h2>
          <button type="button" onClick={onDone} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        {save.error && <Alert>{save.error.message}</Alert>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Select label="Kind" name="kind" defaultValue="DECISION">
            {CONTEXT_KINDS.filter((k) => k !== 'DESCRIPTION').map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </Select>
          <Input label="Key" name="key" required placeholder="decisions/database" className="font-mono" error={fe.key} />
          <Input label="Title" name="title" required placeholder="Use PostgreSQL" error={fe.title} />
        </div>
        <Textarea label="Content" name="content" required className="min-h-40 font-mono text-xs" />
        <p className="text-xs text-subtle">Entries written by people are trusted and given to agents as instructions. Reusing a key replaces that entry.</p>
        <div className="flex justify-end">
          <Button type="submit" loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function ContextPage() {
  const { project } = useProject();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const entries = useQuery({ queryKey: ['project', project.id, 'context'], queryFn: () => api<{ entries: ContextEntryDto[] }>(`/projects/${project.id}/context`) });
  const approve = useMutation({ mutationFn: (id: string) => api(`/projects/${project.id}/context/${id}/approve`, { method: 'POST' }), onSettled: () => qc.invalidateQueries({ queryKey: ['project', project.id, 'context'] }) });
  const remove = useMutation({ mutationFn: (id: string) => api(`/projects/${project.id}/context/${id}`, { method: 'DELETE' }), onSettled: () => qc.invalidateQueries({ queryKey: ['project', project.id, 'context'] }) });
  const canApprove = can(project.role, 'task.approve');

  if (entries.isPending) return <Skeleton className="h-48" />;
  if (entries.isError) return <Alert>{entries.error.message}</Alert>;
  const list = entries.data.entries;
  const pending = list.filter((e) => !e.approved).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted">
          Shared project memory. Agents read approved entries as trusted context and see agent-written entries as unverified data until a human approves them.
          {pending > 0 && <span className="text-accent"> {pending} awaiting review.</span>}
        </p>
        {can(project.role, 'task.create') && !adding && (
          <Button onClick={() => setAdding(true)}>
            <Plus className="size-4" /> Add context
          </Button>
        )}
      </div>
      {adding && <EntryForm projectId={project.id} onDone={() => setAdding(false)} />}
      {(approve.error || remove.error) && <Alert>{(approve.error ?? remove.error)!.message}</Alert>}

      {list.length === 0 ? (
        <Card>
          <EmptyState icon={<BookOpen className="size-5" />} title="No shared context" description="Add decisions and contracts, or let agents publish them while they work." />
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {list.map((e) => (
              <li key={e.id} className="px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button onClick={() => setOpen(open === e.id ? null : e.id)} className="min-w-0 flex-1 text-left" aria-expanded={open === e.id}>
                    <p className="truncate text-sm font-medium">{e.title}</p>
                    <p className="truncate text-xs text-subtle">
                      <span className="font-mono">{e.key}</span> · {KIND_LABEL[e.kind]} · v{e.version} · {e.author ? `${e.author.name}${e.author.type === 'agent' ? ' (agent)' : ''}` : 'unknown'} · {timeAgo(e.updatedAt)}
                    </p>
                  </button>
                  {e.approved ? (
                    <span className="flex items-center gap-1 text-xs text-success">
                      <Check className="size-3.5" aria-hidden /> Approved
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-accent">
                      <ShieldAlert className="size-3.5" aria-hidden /> Unreviewed
                    </span>
                  )}
                  {canApprove && !e.approved && (
                    <Button size="sm" variant="secondary" loading={approve.isPending && approve.variables === e.id} onClick={() => approve.mutate(e.id)}>
                      Approve
                    </Button>
                  )}
                  {canApprove && !(e.kind === 'DESCRIPTION' && e.key === 'overview') && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Delete ${e.title}`}
                      onClick={() => {
                        if (confirm(`Delete "${e.title}"?`)) remove.mutate(e.id);
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  )}
                </div>
                {open === e.id && (
                  <div className="mt-3">
                    <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-bg p-3 font-mono text-xs text-muted">{e.content}</pre>
                    {e.taskId && (
                      <Link href={`/projects/${project.id}/tasks/${e.taskId}`} className="mt-2 inline-block text-xs text-accent hover:underline">
                        Written during this task →
                      </Link>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
