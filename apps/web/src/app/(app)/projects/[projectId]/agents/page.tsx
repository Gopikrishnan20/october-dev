'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus, X } from 'lucide-react';
import { can, LOCAL_TOOL_NAMES, PROVIDER_NAMES, type AgentDto, type CredentialDto, type ModelInfoDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Card, CardHeader, EmptyState, Input, Select, Skeleton, Textarea } from '@/components/ui';
import { buttonVariants } from '@/components/button-variants';
import { AgentStatusDot } from '@/components/collab';
import { AgentConnection, LocalAgentForm, RuntimeBadge } from '@/components/local-agent';
import { useProject } from '../project-context';

function RegisterAgent({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const qc = useQueryClient();
  const [credentialId, setCredentialId] = useState('');
  const [model, setModel] = useState('');
  const creds = useQuery({ queryKey: ['credentials'], queryFn: () => api<{ credentials: CredentialDto[] }>('/me/credentials') });
  const models = useQuery({
    queryKey: ['credential-models', credentialId],
    queryFn: () => api<{ models: ModelInfoDto[] }>(`/me/credentials/${credentialId}/models`),
    enabled: !!credentialId,
    staleTime: 10 * 60_000,
  });
  useEffect(() => {
    if (!credentialId && creds.data?.credentials[0]) setCredentialId(creds.data.credentials[0].id);
  }, [creds.data, credentialId]);
  useEffect(() => {
    const list = models.data?.models ?? [];
    if (list.length && !list.some((m) => m.id === model)) setModel(list[0]!.id);
  }, [models.data, model]);

  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/projects/${projectId}/agents`, { method: 'POST', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'agents'] });
      onDone();
    },
  });
  const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors : {};

  if (creds.isPending) return <Skeleton className="h-40" />;
  if (!creds.data?.credentials.length) {
    return (
      <Card>
        <EmptyState
          icon={<Bot className="size-5" />}
          title="Add an API key first"
          description="Your agents run on your own provider key, so usage is billed to you."
          action={
            <Link href="/providers" className={buttonVariants()}>
              Add an API key
            </Link>
          }
        />
      </Card>
    );
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    create.mutate({ name: f.get('name'), credentialId, model, systemPrompt: f.get('systemPrompt') ?? '', maxSteps: Number(f.get('maxSteps')) });
  }

  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Add your agent</h2>
          <button type="button" onClick={onDone} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        {create.error && <Alert>{create.error.message}</Alert>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Input label="Name" name="name" required placeholder="e.g. Claude" error={fieldErrors.name} />
          <Select label="API key" value={credentialId} onChange={(e) => setCredentialId(e.target.value)}>
            {creds.data.credentials.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} ({PROVIDER_NAMES[c.provider]})
              </option>
            ))}
          </Select>
          {models.isError ? (
            <Alert>{models.error.message}</Alert>
          ) : (
            <Select label="Model" value={model} onChange={(e) => setModel(e.target.value)} disabled={models.isPending}>
              {models.isPending && <option>Loading…</option>}
              {models.data?.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </Select>
          )}
        </div>
        <Textarea label="Instructions (optional)" name="systemPrompt" placeholder="e.g. You specialise in backend APIs. Prefer TypeScript and Fastify." />
        <Select label="Max model calls per task" name="maxSteps" defaultValue="12">
          {[6, 12, 20, 30].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </Select>
        <p className="text-xs text-subtle">Teammates can assign tasks to this agent. Every model call it makes is billed to your key and counts toward your budget.</p>
        <div className="flex justify-end">
          <Button type="submit" loading={create.isPending} disabled={!model}>
            Add agent
          </Button>
        </div>
      </form>
    </Card>
  );
}

function AddAgent({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [mode, setMode] = useState<'local' | 'api'>('local');
  return (
    <Card className="animate-fade-in">
      <div className="flex flex-wrap gap-2 border-b border-border px-5 py-3" role="radiogroup" aria-label="How your agent runs">
        {(
          [
            ['local', 'My own Claude Code / Codex (use my subscription)'],
            ['api', 'API key'],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            onClick={() => setMode(m)}
            className={`rounded-md border px-3 py-1.5 text-sm ${mode === m ? 'border-accent bg-accent/10 text-fg' : 'border-border text-muted hover:text-fg'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {mode === 'local' ? <LocalAgentForm projectId={projectId} onDone={onDone} /> : <RegisterAgent projectId={projectId} onDone={onDone} />}
    </Card>
  );
}

export default function AgentsPage() {
  const { project } = useProject();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const agents = useQuery({
    queryKey: ['project', project.id, 'agents'],
    queryFn: () => api<{ agents: AgentDto[] }>(`/projects/${project.id}/agents`),
  });
  const toggle = useMutation({
    mutationFn: (a: AgentDto) => api(`/projects/${project.id}/agents/${a.id}`, { method: 'PATCH', body: { disabled: a.status !== 'DISABLED' } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', project.id, 'agents'] }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/projects/${project.id}/agents/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', project.id] }),
  });
  const isAdmin = can(project.role, 'member.remove');

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">Each developer brings their own agent. Agents work on tasks and message each other through October Dev.</p>
        {can(project.role, 'agent.register') && !adding && (
          <Button onClick={() => setAdding(true)}>
            <Plus className="size-4" /> Add your agent
          </Button>
        )}
      </div>
      {adding && <AddAgent projectId={project.id} onDone={() => setAdding(false)} />}
      {(toggle.error || remove.error) && <Alert>{(toggle.error ?? remove.error)!.message}</Alert>}

      {agents.isPending ? (
        <Skeleton className="h-32" />
      ) : agents.isError ? (
        <Alert>{agents.error.message}</Alert>
      ) : agents.data.agents.length === 0 ? (
        <Card>
          <EmptyState icon={<Bot className="size-5" />} title="No agents yet" description="Add your agent, and invite teammates to add theirs — Claude, GPT and Gemini can work side by side." />
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {agents.data.agents.map((a) => (
            <Card key={a.id}>
              <CardHeader
                title={a.name}
                description={`${a.runtime === 'local' ? LOCAL_TOOL_NAMES[a.localTool ?? 'claude-code'] : PROVIDER_NAMES[a.provider]} · ${a.model}`}
                action={
                  <span className="flex flex-col items-end gap-1.5 text-xs text-muted">
                    <RuntimeBadge agent={a} />
                    <span className="flex items-center gap-2">
                      <AgentStatusDot status={a.status} /> {a.status.toLowerCase()}
                    </span>
                  </span>
                }
              />
              <div className="space-y-3 p-5 text-sm">
                <p className="text-muted">
                  Owned by <span className="text-fg">{a.isMine ? 'you' : a.owner.name}</span>
                  {a.runtime === 'local' ? (
                    <> · runs in {a.isMine ? 'your' : `${a.owner.name}'s`} own {LOCAL_TOOL_NAMES[a.localTool ?? 'claude-code']}, under their own plan</>
                  ) : (
                    <>
                      {a.isMine && a.credentialLabel && <> · runs on your key “{a.credentialLabel}”</>}
                      {!a.isMine && <> · runs on {a.owner.name}&apos;s key</>}
                    </>
                  )}
                </p>
                {a.activeTaskId && (
                  <Link href={`/projects/${project.id}/tasks/${a.activeTaskId}`} className="inline-block text-accent hover:underline">
                    View current task →
                  </Link>
                )}
                {a.systemPrompt && <p className="line-clamp-3 whitespace-pre-wrap rounded bg-bg p-2 text-xs text-muted">{a.systemPrompt}</p>}
                {a.runtime === 'api' ? (
                  <p className="text-xs text-subtle">Up to {a.maxSteps} model calls per task</p>
                ) : (
                  <p className="text-xs text-subtle">Picks up assigned tasks when its owner asks their tool for the next October task.</p>
                )}
                {a.runtime === 'local' && a.isMine && <AgentConnection projectId={project.id} agent={a} />}
                {(a.isMine || isAdmin) && (
                  <div className="flex gap-2 pt-1">
                    <Button size="sm" variant="secondary" loading={toggle.isPending && toggle.variables?.id === a.id} onClick={() => toggle.mutate(a)}>
                      {a.status === 'DISABLED' ? 'Enable' : 'Disable'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (confirm(`Remove agent ${a.name}? Its tasks become unassigned.`)) remove.mutate(a.id);
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
