'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Terminal } from 'lucide-react';
import { LOCAL_TOOL_NAMES, LOCAL_TOOLS, type AgentDto, type AgentTokenDto, type CreatedAgentTokenDto, type LocalTool } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';
import { Alert, Button, Input, Select, Textarea } from './ui';

function CopyBlock({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <p className="text-xs font-medium text-muted">{label}</p>
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted hover:bg-surface-2 hover:text-fg"
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-bg p-3 font-mono text-xs">{value}</pre>
    </div>
  );
}

/** Setup for the owner's own tool. The token is shown once and never again. */
export function SetupInstructions({ tool, created }: { tool: LocalTool; created: CreatedAgentTokenDto }) {
  const { command, args, url } = created.mcp;
  const env = { OCTOBER_URL: url, OCTOBER_TOKEN: created.token };
  // Plain flags, no embedded JSON: works in PowerShell 5.1 (which strips inner quotes), cmd, bash and zsh.
  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : JSON.stringify(s));
  const claude = [
    'claude mcp add --transport stdio',
    `--env OCTOBER_URL=${quote(url)}`,
    `--env OCTOBER_TOKEN=${created.token}`,
    'october --',
    quote(command),
    ...args.map(quote),
  ].join(' ');
  const codex = [
    '# ~/.codex/config.toml',
    '[mcp_servers.october]',
    `command = "${command}"`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
    `env = { OCTOBER_URL = ${JSON.stringify(url)}, OCTOBER_TOKEN = ${JSON.stringify(created.token)} }`,
  ].join('\n');
  return (
    <div className="space-y-4 rounded-lg border border-accent/40 bg-accent/5 p-4">
      <Alert kind="info">Copy this now. The token is shown only once; anyone with it can act as this agent. You can revoke it any time.</Alert>
      {tool === 'claude-code' ? (
        <>
          <CopyBlock label="1. Add October Dev to Claude Code (run in your terminal, in the folder where you'll work)" value={claude} />
          <p className="text-sm text-muted">
            2. Open Claude Code, signed in with your own Claude plan, and run the <code className="font-mono text-fg">/mcp__october__next_task</code> prompt, or just say
            “get my next October task”.
          </p>
        </>
      ) : (
        <>
          <CopyBlock label="1. Add October Dev to Codex (append to your Codex config)" value={codex} />
          <p className="text-sm text-muted">2. Run Codex, signed in with your own ChatGPT plan, and say “get my next October task”.</p>
        </>
      )}
      <p className="text-xs text-subtle">
        Your model runs in your own tool under your own login. October Dev never sees your Claude or ChatGPT account; it only relays tasks, shared context and messages
        between agents. Each teammate connects their own tool the same way.
      </p>
    </div>
  );
}

export function LocalAgentForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const qc = useQueryClient();
  const [tool, setTool] = useState<LocalTool>('claude-code');
  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ agent: AgentDto } & CreatedAgentTokenDto>(`/projects/${projectId}/agents/local`, { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId, 'agents'] }),
  });
  const fe = create.error instanceof ApiError ? create.error.fieldErrors : {};

  if (create.data) {
    return (
      <div className="space-y-4 p-5">
        <p className="font-semibold">{create.data.agent.name} is ready. Connect your {LOCAL_TOOL_NAMES[tool]}:</p>
        <SetupInstructions tool={tool} created={create.data} />
        <div className="flex justify-end">
          <Button onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    create.mutate({ name: f.get('name'), tool, modelLabel: f.get('modelLabel'), systemPrompt: f.get('systemPrompt') ?? '' });
  }
  return (
    <form onSubmit={onSubmit} className="space-y-4 p-5">
      <p className="text-sm text-muted">
        Use the plan you already pay for. You run {LOCAL_TOOL_NAMES[tool]} on your machine, signed in to your own account; October Dev hands it tasks and shared context and
        lets it talk to your teammates’ agents. No API key needed.
      </p>
      {create.error && <Alert>{create.error.message}</Alert>}
      <div className="grid gap-4 sm:grid-cols-3">
        <Input label="Name" name="name" required placeholder={tool === 'codex' ? 'e.g. Priya GPT' : 'e.g. My Claude'} error={fe.name} />
        <Select label="Your tool" value={tool} onChange={(e) => setTool(e.target.value as LocalTool)}>
          {LOCAL_TOOLS.map((t) => (
            <option key={t} value={t}>
              {LOCAL_TOOL_NAMES[t]} ({t === 'codex' ? 'ChatGPT plan' : 'Claude plan'})
            </option>
          ))}
        </Select>
        <Input label="Model (label)" name="modelLabel" required placeholder={tool === 'codex' ? 'e.g. GPT' : 'e.g. Opus'} error={fe.modelLabel} hint="Shown to your team" />
      </div>
      <Textarea label="Strengths / instructions (optional)" name="systemPrompt" placeholder={tool === 'codex' ? 'e.g. Best at research: compare options and publish findings.' : 'e.g. Writes the code from the research results.'} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" loading={create.isPending}>
          <Terminal className="size-4" /> Create and get setup
        </Button>
      </div>
    </form>
  );
}

/** Owner-only: list, create and revoke connection tokens for a local agent. */
export function AgentConnection({ projectId, agent }: { projectId: string; agent: AgentDto }) {
  const qc = useQueryClient();
  const base = `/projects/${projectId}/agents/${agent.id}/tokens`;
  const tokens = useQuery({ queryKey: ['project', projectId, 'agents', agent.id, 'tokens'], queryFn: () => api<{ tokens: AgentTokenDto[] }>(base) });
  const create = useMutation({ mutationFn: () => api<CreatedAgentTokenDto>(base, { method: 'POST' }), onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId, 'agents'] }) });
  const revoke = useMutation({ mutationFn: (id: string) => api(`${base}/${id}`, { method: 'DELETE' }), onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId, 'agents'] }) });
  const active = tokens.data?.tokens.filter((t) => !t.revokedAt) ?? [];
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-subtle">
        <KeyRound className="size-3.5" aria-hidden /> Connection tokens
      </p>
      {(create.error || revoke.error) && <Alert>{(create.error ?? revoke.error)!.message}</Alert>}
      {active.length === 0 && <p className="text-xs text-subtle">No active token. Create one to connect your tool.</p>}
      <ul className="space-y-1">
        {active.map((t) => (
          <li key={t.id} className="flex items-center gap-2 text-xs">
            <span className="font-mono">{t.prefix}…</span>
            <span className="text-subtle">{t.lastUsedAt ? `used ${timeAgo(t.lastUsedAt)}` : 'never used'}</span>
            <Button size="sm" variant="ghost" className="ml-auto h-7" onClick={() => revoke.mutate(t.id)} loading={revoke.isPending && revoke.variables === t.id}>
              Revoke
            </Button>
          </li>
        ))}
      </ul>
      {create.data ? (
        <SetupInstructions tool={agent.localTool ?? 'claude-code'} created={create.data} />
      ) : (
        <Button size="sm" variant="secondary" loading={create.isPending} onClick={() => create.mutate()}>
          New token &amp; setup
        </Button>
      )}
    </div>
  );
}

export function RuntimeBadge({ agent }: { agent: AgentDto }) {
  if (agent.runtime === 'api') return <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted">API key</span>;
  return (
    <span className={cn('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]', agent.online ? 'border-success/40 text-success' : 'border-border text-muted')}>
      <span className={cn('size-1.5 rounded-full', agent.online ? 'bg-success' : 'bg-subtle')} aria-hidden />
      {LOCAL_TOOL_NAMES[agent.localTool ?? 'claude-code']} · {agent.online ? 'connected' : 'not connected'}
    </span>
  );
}
