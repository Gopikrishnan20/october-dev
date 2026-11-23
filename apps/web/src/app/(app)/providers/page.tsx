'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { PROVIDER_IDS, PROVIDER_NAMES, type CredentialDto, type ProviderId } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { timeAgo } from '@/lib/utils';
import { Alert, Button, Card, CardHeader, EmptyState, Input, Select, Skeleton } from '@/components/ui';

const KEY_HELP: Record<ProviderId, string> = {
  anthropic: 'Create a key in the Anthropic Console (console.anthropic.com).',
  openai: 'Create a key in the OpenAI platform dashboard (platform.openai.com).',
  google: 'Create a Gemini API key in Google AI Studio (aistudio.google.com).',
};

type ListResponse = { credentials: CredentialDto[]; encryptionConfigured: boolean };

export default function ProvidersPage() {
  const qc = useQueryClient();
  const [provider, setProvider] = useState<ProviderId>('anthropic');
  const [checked, setChecked] = useState<Record<string, boolean | undefined>>({});
  const list = useQuery({ queryKey: ['credentials'], queryFn: () => api<ListResponse>('/me/credentials') });

  const add = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ credential: CredentialDto }>('/me/credentials', { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['credentials'] }),
  });
  const validate = useMutation({
    mutationFn: (id: string) => api<{ valid: boolean }>(`/me/credentials/${id}/validate`, { method: 'POST' }),
    onSuccess: (r, id) => {
      setChecked((c) => ({ ...c, [id]: r.valid }));
      void qc.invalidateQueries({ queryKey: ['credentials'] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/me/credentials/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['credentials'] }),
  });

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    add.mutate(
      { provider, label: f.get('label'), apiKey: f.get('apiKey'), validate: f.get('validate') === 'on' },
      { onSuccess: () => form.reset() },
    );
  }

  const fieldErrors = add.error instanceof ApiError ? add.error.fieldErrors : {};
  const disabled = list.data && !list.data.encryptionConfigured;

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-8 sm:px-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">AI providers</h1>
        <p className="mt-1 text-sm text-muted">
          Bring your own API keys. Usage is billed by the provider to whoever&apos;s key runs the request.
        </p>
      </div>

      <div className="flex gap-3 rounded-lg border border-border bg-surface px-4 py-3 text-sm text-muted">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
        <p>
          Keys are encrypted with AES-256-GCM before storage, decrypted only to make a request, and never shown to teammates,
          other agents, logs or this browser again. Consumer subscriptions such as Claude Pro or ChatGPT Plus don&apos;t include
          API access; you need a provider API key.
        </p>
      </div>

      {disabled && <Alert>Credential storage is disabled on this server: CREDENTIAL_ENCRYPTION_KEY is not set.</Alert>}

      <Card>
        <CardHeader title="Your keys" />
        {list.isPending ? (
          <div className="space-y-2 p-5">
            <Skeleton className="h-12" />
          </div>
        ) : list.isError ? (
          <div className="p-5">
            <Alert>{list.error.message}</Alert>
          </div>
        ) : list.data.credentials.length === 0 ? (
          <EmptyState icon={<KeyRound className="size-5" />} title="No keys yet" description="Add a key below to run agents in your projects." />
        ) : (
          <ul className="divide-y divide-border">
            {list.data.credentials.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">
                    {c.label} <span className="font-normal text-muted">· {PROVIDER_NAMES[c.provider]}</span>
                  </p>
                  <p className="font-mono text-xs text-subtle">
                    {c.hint} · {c.lastValidatedAt ? `checked ${timeAgo(c.lastValidatedAt)}` : 'not checked'}
                  </p>
                </div>
                {checked[c.id] === true && (
                  <span className="flex items-center gap-1 text-xs text-success">
                    <CheckCircle2 className="size-3.5" aria-hidden /> Valid
                  </span>
                )}
                {checked[c.id] === false && <span className="text-xs text-danger">Rejected by provider</span>}
                <Button size="sm" variant="secondary" loading={validate.isPending && validate.variables === c.id} onClick={() => validate.mutate(c.id)}>
                  Check
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${c.label}`}
                  onClick={() => {
                    if (confirm(`Remove "${c.label}"? Agents using it will stop working.`)) remove.mutate(c.id);
                  }}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {(validate.error || remove.error) && (
          <div className="px-5 pb-4">
            <Alert>{(validate.error ?? remove.error)!.message}</Alert>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader title="Add a key" description={KEY_HELP[provider]} />
        <form onSubmit={onSubmit} className="space-y-4 p-5">
          {add.error && <Alert>{add.error.message}</Alert>}
          {add.isSuccess && <Alert kind="success">Key saved.</Alert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Select label="Provider" value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)}>
              {PROVIDER_IDS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_NAMES[p]}
                </option>
              ))}
            </Select>
            <Input label="Label" name="label" required placeholder="Personal key" error={fieldErrors.label} />
          </div>
          <Input label="API key" name="apiKey" type="password" autoComplete="off" spellCheck={false} required className="font-mono" error={fieldErrors.apiKey} />
          <label className="flex items-center gap-2 text-sm text-muted">
            <input type="checkbox" name="validate" defaultChecked className="accent-[var(--color-accent)]" />
            Check the key with the provider before saving (lists models; no tokens used)
          </label>
          <div className="flex justify-end">
            <Button type="submit" loading={add.isPending} disabled={!!disabled}>
              Save key
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
