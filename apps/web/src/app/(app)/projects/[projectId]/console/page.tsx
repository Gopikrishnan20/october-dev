'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, KeyRound, Send, Square, User } from 'lucide-react';
import { can, PROVIDER_NAMES, type ChatStreamEvent, type CredentialDto, type ModelInfoDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { streamAgentConsole } from '@/lib/stream';
import { cn } from '@/lib/utils';
import { Alert, Button, Card, EmptyState, Select, Skeleton, Textarea } from '@/components/ui';
import { buttonVariants } from '@/components/button-variants';
import { useProject } from '../project-context';

type Done = Extract<ChatStreamEvent, { type: 'done' }>;
interface Turn {
  role: 'user' | 'assistant';
  content: string;
  meta?: Done;
  error?: string;
  model?: string;
}

function formatCost(micros: number | null): string {
  if (micros === null) return 'not priced';
  const usd = micros / 1_000_000;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function UsageLine({ meta }: { meta: Done }) {
  const u = meta.usage;
  return (
    <p className="mt-2 font-mono text-[11px] text-subtle">
      {u.inputTokens.toLocaleString()} in · {u.outputTokens.toLocaleString()} out
      {u.cachedInputTokens ? ` · ${u.cachedInputTokens.toLocaleString()} cached` : ''} · {formatCost(meta.costMicros)} ·{' '}
      {(meta.durationMs / 1000).toFixed(1)}s{!u.reported && ' · estimated'}
      {meta.stopReason === 'cancelled' && ' · stopped'}
      {meta.stopReason === 'max_tokens' && ' · hit max tokens'}
    </p>
  );
}

export default function AgentConsolePage() {
  const { project } = useProject();
  const [credentialId, setCredentialId] = useState('');
  const [model, setModel] = useState('');
  const [system, setSystem] = useState('');
  const [maxTokens, setMaxTokens] = useState(2048);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const creds = useQuery({
    queryKey: ['credentials'],
    queryFn: () => api<{ credentials: CredentialDto[] }>('/me/credentials'),
  });
  const models = useQuery({
    queryKey: ['credential-models', credentialId],
    queryFn: () => api<{ models: ModelInfoDto[] }>(`/me/credentials/${credentialId}/models`),
    enabled: !!credentialId,
    staleTime: 10 * 60_000,
  });

  // Default selections once data arrives.
  useEffect(() => {
    const first = creds.data?.credentials[0];
    if (!credentialId && first) setCredentialId(first.id);
  }, [creds.data, credentialId]);
  useEffect(() => {
    const list = models.data?.models ?? [];
    if (list.length && !list.some((m) => m.id === model)) setModel((list.find((m) => m.priced) ?? list[0])!.id);
  }, [models.data, model]);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [turns]);
  useEffect(() => () => abortRef.current?.abort(), []);

  async function send(e?: FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || running || !credentialId || !model) return;
    setError(null);
    const history: Turn[] = [...turns.filter((t) => !t.error), { role: 'user', content: text }];
    setTurns([...history, { role: 'assistant', content: '', model }]);
    setDraft('');
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;
    const patchLast = (fn: (t: Turn) => Turn) => setTurns((ts) => [...ts.slice(0, -1), fn(ts[ts.length - 1]!)]);
    try {
      for await (const ev of streamAgentConsole(
        project.id,
        {
          credentialId,
          model,
          system: system.trim() || undefined,
          maxOutputTokens: maxTokens,
          messages: history.filter((t) => t.content).map((t) => ({ role: t.role, content: t.content })),
        },
        ac.signal,
      )) {
        if (ev.type === 'text') patchLast((t) => ({ ...t, content: t.content + ev.text }));
        else if (ev.type === 'done') patchLast((t) => ({ ...t, meta: ev }));
        else if (ev.type === 'error') patchLast((t) => ({ ...t, error: ev.message }));
      }
    } catch (err) {
      if (ac.signal.aborted) {
        patchLast((t) => ({ ...t, error: t.content ? undefined : 'Stopped before any output.' }));
      } else {
        // Pre-stream failure (budget, permissions, credential): drop the empty turn and show why.
        setTurns((ts) => ts.slice(0, -1));
        setDraft(text);
        setError(err instanceof ApiError ? err.message : 'Could not reach the server');
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  }

  if (!can(project.role, 'agent.run')) {
    return <Alert kind="info">Viewers can&apos;t run agents in this project. Ask an admin for developer access.</Alert>;
  }
  if (creds.isPending) return <Skeleton className="h-64" />;
  if (creds.isError) return <Alert>{creds.error.message}</Alert>;
  if (creds.data.credentials.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<KeyRound className="size-5" />}
          title="Connect an AI provider"
          description="Add your own Anthropic, OpenAI or Gemini API key to run agents. Your usage is billed to your key."
          action={
            <Link href="/providers" className={buttonVariants()}>
              Add an API key
            </Link>
          }
        />
      </Card>
    );
  }

  const cred = creds.data.credentials.find((c) => c.id === credentialId);
  const selectedModel = models.data?.models.find((m) => m.id === model);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <Card className="h-fit space-y-4 p-4">
        <Select label="API key" value={credentialId} onChange={(e) => setCredentialId(e.target.value)} disabled={running}>
          {creds.data.credentials.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label} ({PROVIDER_NAMES[c.provider]})
            </option>
          ))}
        </Select>
        {models.isError ? (
          <Alert>{models.error.message}</Alert>
        ) : (
          <Select label="Model" value={model} onChange={(e) => setModel(e.target.value)} disabled={running || models.isPending}>
            {models.isPending && <option>Loading models…</option>}
            {models.data?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
                {m.priced ? '' : ' (not priced)'}
              </option>
            ))}
          </Select>
        )}
        {selectedModel && !selectedModel.priced && (
          <p className="text-xs text-subtle">
            October Dev has no price for this model yet, so cost shows as $0 and doesn&apos;t count toward budgets. Token counts are still recorded.
          </p>
        )}
        <Textarea label="System prompt" value={system} onChange={(e) => setSystem(e.target.value)} placeholder="Optional instructions" disabled={running} />
        <Select label="Max output tokens" value={String(maxTokens)} onChange={(e) => setMaxTokens(Number(e.target.value))} disabled={running}>
          {[512, 1024, 2048, 4096, 8192].map((n) => (
            <option key={n} value={n}>
              {n.toLocaleString()}
            </option>
          ))}
        </Select>
        <p className="text-xs text-subtle">Requests run on {cred ? <span className="text-muted">{cred.label}</span> : 'your key'} and are billed to you by the provider.</p>
        {turns.length > 0 && (
          <Button variant="ghost" size="sm" className="w-full" disabled={running} onClick={() => setTurns([])}>
            Clear conversation
          </Button>
        )}
      </Card>

      <Card className="flex min-h-[32rem] flex-col">
        <div className="flex-1 space-y-5 overflow-y-auto p-5" aria-live="polite">
          {turns.length === 0 ? (
            <EmptyState icon={<Bot className="size-5" />} title="Talk to your model" description="Messages stream in real time. Each response shows its tokens and estimated cost." />
          ) : (
            turns.map((t, i) => (
              <div key={i} className="flex gap-3 animate-fade-in">
                <div className={cn('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full', t.role === 'user' ? 'bg-surface-2 text-muted' : 'bg-accent/15 text-accent')}>
                  {t.role === 'user' ? <User className="size-3.5" aria-hidden /> : <Bot className="size-3.5" aria-hidden />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="mb-1 text-xs text-subtle">{t.role === 'user' ? 'You' : t.model}</p>
                  <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                    {t.content}
                    {running && i === turns.length - 1 && t.role === 'assistant' && !t.meta && (
                      <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-accent align-middle" aria-hidden />
                    )}
                  </div>
                  {t.error && <p className="mt-2 text-xs text-danger">{t.error}</p>}
                  {t.meta && <UsageLine meta={t.meta} />}
                </div>
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>
        <form onSubmit={send} className="border-t border-border p-3">
          {error && (
            <div className="mb-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="flex items-end gap-2">
            <label htmlFor="console-input" className="sr-only">
              Message
            </label>
            <textarea
              id="console-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              rows={2}
              placeholder={model ? `Message ${model} (Enter to send, Shift+Enter for a new line)` : 'Choose a model'}
              className="min-h-11 flex-1 resize-none rounded-md border border-border bg-bg px-3 py-2 text-sm focus:border-accent focus:outline-none"
            />
            {running ? (
              <Button type="button" variant="secondary" onClick={() => abortRef.current?.abort()} aria-label="Stop generating">
                <Square className="size-4" /> Stop
              </Button>
            ) : (
              <Button type="submit" disabled={!draft.trim() || !model} aria-label="Send">
                <Send className="size-4" />
              </Button>
            )}
          </div>
        </form>
      </Card>
    </div>
  );
}
