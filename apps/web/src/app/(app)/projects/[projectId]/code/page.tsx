'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, File, FileCode2, Folder, GitBranch, GitPullRequest, RefreshCw, Settings2, X } from 'lucide-react';
import { can, type CodeChangeDto, type FileDto, type RepositoryDto, type TreeEntryDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';
import { Alert, Button, Card, CardHeader, EmptyState, Input, Select, Skeleton } from '@/components/ui';
import { ChangeStatusBadge, EDITOR_OPTIONS, JobStatusBadge, MonacoEditor, languageFor } from '@/components/code';
import { useProject } from '../project-context';

type RepoList = { repositories: RepositoryDto[]; capabilities: { github: boolean; localRemotes: boolean; sandbox: boolean } };

function ConnectRepo({ projectId, caps }: { projectId: string; caps: RepoList['capabilities'] }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'github' | 'git'>(caps.github ? 'github' : 'git');
  const connect = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/projects/${projectId}/repositories`, { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId, 'code'] }),
  });
  const fe = connect.error instanceof ApiError ? connect.error.fieldErrors : {};
  if (!caps.github && !caps.localRemotes) {
    return (
      <Alert kind="info">
        No repository integration is configured on this server. Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY to connect GitHub repositories.
      </Alert>
    );
  }
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget));
    connect.mutate(mode === 'github' ? { provider: 'github', owner: f.owner, name: f.name, installationId: f.installationId, defaultBranch: 'main' } : { provider: 'git', name: f.name, cloneUrl: f.cloneUrl, defaultBranch: f.defaultBranch || 'main' });
  }
  return (
    <Card>
      <CardHeader title="Connect a repository" description="Agents work on isolated branches; only people can merge." />
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        {caps.github && caps.localRemotes && (
          <div className="flex gap-2" role="radiogroup" aria-label="Repository source">
            {(['github', 'git'] as const).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={cn('rounded-md border px-3 py-1.5 text-sm', mode === m ? 'border-accent bg-accent/10' : 'border-border text-muted')}>
                {m === 'github' ? 'GitHub App' : 'Local git remote (dev)'}
              </button>
            ))}
          </div>
        )}
        {connect.error && <Alert>{connect.error.message}</Alert>}
        {mode === 'github' ? (
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label="Owner" name="owner" required placeholder="acme" error={fe.owner} />
            <Input label="Repository" name="name" required placeholder="shopflow" error={fe.name} />
            <Input label="Installation ID" name="installationId" required inputMode="numeric" error={fe.installationId} hint="From your GitHub App installation URL" />
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-[1fr_2fr_8rem]">
            <Input label="Name" name="name" required placeholder="shopflow" error={fe.name} />
            <Input label="Clone URL or path" name="cloneUrl" required placeholder="/path/to/repo.git" className="font-mono" error={fe.cloneUrl} />
            <Input label="Default branch" name="defaultBranch" defaultValue="main" />
          </div>
        )}
        <div className="flex justify-end">
          <Button type="submit" loading={connect.isPending}>
            Connect
          </Button>
        </div>
      </form>
    </Card>
  );
}

function RepoSettings({ projectId, repo, onDone }: { projectId: string; repo: RepositoryDto; onDone: () => void }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/projects/${projectId}/repositories/${repo.id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'code'] });
      onDone();
    },
  });
  const fe = save.error instanceof ApiError ? save.error.fieldErrors : {};
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    save.mutate({
      sandboxImage: f.sandboxImage,
      setupCommand: f.setupCommand,
      testCommand: f.testCommand,
      protectedBranches: (f.protectedBranches ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    });
  }
  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Sandbox &amp; branch settings</h2>
          <button type="button" onClick={onDone} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        {save.error && <Alert>{save.error.message}</Alert>}
        <Input label="Container image" name="sandboxImage" defaultValue={repo.sandboxImage} className="font-mono" error={fe.sandboxImage} />
        <Input label="Setup command (runs with network)" name="setupCommand" defaultValue={repo.setupCommand} placeholder="npm ci" className="font-mono" />
        <Input label="Test command (runs without network)" name="testCommand" defaultValue={repo.testCommand} placeholder="npm test" className="font-mono" />
        <Input label="Protected branches" name="protectedBranches" defaultValue={repo.protectedBranches.join(', ')} hint="Agents never write to these; merges need an admin and passing tests." />
        <p className="text-xs text-subtle">
          Commands run in a throwaway container: 1 CPU, 1 GB memory, no host secrets, read-only root filesystem. Agents can trigger these commands but never change them.
        </p>
        <div className="flex justify-end">
          <Button type="submit" loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Card>
  );
}

function TreeNode({ entry, depth, projectId, repoId, gitRef, selected, onSelect }: { entry: TreeEntryDto; depth: number; projectId: string; repoId: string; gitRef: string; selected: string | null; onSelect: (p: string) => void }) {
  const [open, setOpen] = useState(false);
  const name = entry.path.split('/').pop();
  const children = useQuery({
    queryKey: ['project', projectId, 'code', 'tree', repoId, gitRef, entry.path],
    queryFn: () => api<{ entries: TreeEntryDto[] }>(`/projects/${projectId}/repositories/${repoId}/tree?ref=${encodeURIComponent(gitRef)}&path=${encodeURIComponent(entry.path)}`),
    enabled: open && entry.type === 'dir',
  });
  const pad = { paddingLeft: `${0.5 + depth * 0.9}rem` };
  if (entry.type === 'file') {
    return (
      <button onClick={() => onSelect(entry.path)} style={pad} className={cn('flex w-full items-center gap-1.5 truncate rounded py-1 pr-2 text-left text-sm', selected === entry.path ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/60 hover:text-fg')}>
        <File className="size-3.5 shrink-0" aria-hidden /> <span className="truncate">{name}</span>
      </button>
    );
  }
  return (
    <div>
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} style={pad} className="flex w-full items-center gap-1.5 truncate rounded py-1 pr-2 text-left text-sm text-fg hover:bg-surface-2/60">
        {open ? <ChevronDown className="size-3.5 shrink-0" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden />}
        <Folder className="size-3.5 shrink-0 text-accent" aria-hidden /> <span className="truncate">{name}</span>
      </button>
      {open && children.isPending && <p className="py-1 text-xs text-subtle" style={{ paddingLeft: `${1.5 + depth * 0.9}rem` }}>Loading…</p>}
      {open &&
        children.data?.entries.map((c) => <TreeNode key={c.path} entry={c} depth={depth + 1} projectId={projectId} repoId={repoId} gitRef={gitRef} selected={selected} onSelect={onSelect} />)}
    </div>
  );
}

function Explorer({ projectId, repo, branches }: { projectId: string; repo: RepositoryDto; branches: string[] }) {
  const [ref, setRef] = useState(repo.defaultBranch);
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    setPath(null);
  }, [ref]);
  const tree = useQuery({
    queryKey: ['project', projectId, 'code', 'tree', repo.id, ref, ''],
    queryFn: () => api<{ entries: TreeEntryDto[] }>(`/projects/${projectId}/repositories/${repo.id}/tree?ref=${encodeURIComponent(ref)}`),
  });
  const file = useQuery({
    queryKey: ['project', projectId, 'code', 'file', repo.id, ref, path],
    queryFn: () => api<{ file: FileDto }>(`/projects/${projectId}/repositories/${repo.id}/file?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path!)}`),
    enabled: !!path,
  });
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2.5">
        <GitBranch className="size-4 text-muted" aria-hidden />
        <label htmlFor="branch" className="sr-only">
          Branch
        </label>
        <select id="branch" value={ref} onChange={(e) => setRef(e.target.value)} className="h-8 max-w-xs rounded-md border border-border bg-bg px-2 font-mono text-xs">
          {[repo.defaultBranch, ...branches.filter((b) => b !== repo.defaultBranch)].map((b) => (
            <option key={b} value={b}>
              {b}
              {b === repo.defaultBranch ? ' (default)' : ''}
            </option>
          ))}
        </select>
        {path && <span className="truncate font-mono text-xs text-muted">{path}</span>}
      </div>
      <div className="grid min-h-[28rem] grid-cols-1 md:grid-cols-[16rem_minmax(0,1fr)]">
        <nav className="max-h-[32rem] overflow-y-auto border-b border-border p-2 md:border-r md:border-b-0" aria-label="Files">
          {tree.isPending ? <Skeleton className="h-40" /> : tree.isError ? <Alert>{tree.error.message}</Alert> : tree.data.entries.map((e) => <TreeNode key={e.path} entry={e} depth={0} projectId={projectId} repoId={repo.id} gitRef={ref} selected={path} onSelect={setPath} />)}
        </nav>
        <div className="min-h-[28rem]">
          {!path ? (
            <EmptyState icon={<FileCode2 className="size-5" />} title="Select a file" description="Browse the default branch or any agent branch." />
          ) : file.isPending ? (
            <Skeleton className="m-4 h-64" />
          ) : file.isError ? (
            <div className="p-4">
              <Alert>{file.error.message}</Alert>
            </div>
          ) : file.data.file.binary ? (
            <p className="p-4 text-sm text-muted">Binary file, not shown.</p>
          ) : (
            <div className="h-[32rem]">
              {file.data.file.truncated && <p className="border-b border-border px-4 py-1.5 text-xs text-accent">Showing the first 512 KB.</p>}
              <MonacoEditor theme="vs-dark" path={`${ref}/${path}`} language={languageFor(path)} value={file.data.file.content} options={EDITOR_OPTIONS} />
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

export default function CodePage() {
  const { project } = useProject();
  const qc = useQueryClient();
  const [settings, setSettings] = useState(false);
  const repos = useQuery({ queryKey: ['project', project.id, 'code', 'repos'], queryFn: () => api<RepoList>(`/projects/${project.id}/repositories`) });
  const changes = useQuery({ queryKey: ['project', project.id, 'code', 'changes'], queryFn: () => api<{ changes: CodeChangeDto[] }>(`/projects/${project.id}/code-changes`) });
  const sync = useMutation({
    mutationFn: (repoId: string) => api(`/projects/${project.id}/repositories/${repoId}/sync`, { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', project.id, 'code'] }),
  });

  if (repos.isPending) return <Skeleton className="h-64" />;
  if (repos.isError) return <Alert>{repos.error.message}</Alert>;
  const repo = repos.data.repositories[0];
  const isAdmin = can(project.role, 'project.update');

  if (!repo) {
    return isAdmin ? (
      <ConnectRepo projectId={project.id} caps={repos.data.capabilities} />
    ) : (
      <Card>
        <EmptyState icon={<GitBranch className="size-5" />} title="No repository connected" description="Ask a project admin to connect one." />
      </Card>
    );
  }

  const list = changes.data?.changes ?? [];
  const branches = list.filter((c) => c.status !== 'ROLLED_BACK' && c.status !== 'MERGED').map((c) => c.branch);
  const open = list.filter((c) => ['DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED'].includes(c.status));
  const closed = list.filter((c) => !open.includes(c));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 font-semibold">
            <GitBranch className="size-4 text-accent" aria-hidden /> {repo.fullName}
            <span className="rounded border border-border px-1.5 py-0.5 text-[11px] font-normal text-muted">{repo.provider === 'github' ? 'GitHub' : 'git'}</span>
          </h2>
          <p className="text-xs text-subtle">
            {repo.defaultBranch} @ <span className="font-mono">{repo.headSha?.slice(0, 7) ?? '—'}</span>
            {repo.lastSyncedAt && ` · synced ${timeAgo(repo.lastSyncedAt)}`}
            {repo.testCommand ? ` · tests: ${repo.testCommand}` : ' · no test command'}
          </p>
        </div>
        <Button variant="secondary" size="sm" loading={sync.isPending} onClick={() => sync.mutate(repo.id)}>
          <RefreshCw className="size-3.5" /> Sync
        </Button>
        {isAdmin && !settings && (
          <Button variant="secondary" size="sm" onClick={() => setSettings(true)}>
            <Settings2 className="size-3.5" /> Settings
          </Button>
        )}
      </div>
      {sync.error && <Alert>{sync.error.message}</Alert>}
      {settings && <RepoSettings projectId={project.id} repo={repo} onDone={() => setSettings(false)} />}

      <Card>
        <CardHeader title="Changes" description="Agent work waiting for review, and history" />
        {changes.isPending ? (
          <div className="p-5">
            <Skeleton className="h-16" />
          </div>
        ) : list.length === 0 ? (
          <EmptyState icon={<GitPullRequest className="size-5" />} title="No changes yet" description="Create a task linked to this repository and run it. The agent's work shows up here for review." />
        ) : (
          <ul className="divide-y divide-border">
            {[...open, ...closed].map((c) => (
              <li key={c.id}>
                <Link href={`/projects/${project.id}/code/changes/${c.id}`} className="flex flex-wrap items-center gap-3 px-5 py-3 hover:bg-surface-2/60">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{c.title}</p>
                    <p className="truncate font-mono text-xs text-subtle">
                      {c.branch} · {c.filesChanged.length} file{c.filesChanged.length === 1 ? '' : 's'}
                      {c.agent && <span className="font-sans"> · {c.agent.name}</span>}
                    </p>
                  </div>
                  {c.conflictPaths.length > 0 && <span className="text-xs text-danger">conflicts</span>}
                  {c.lastTest && <JobStatusBadge status={c.lastTest.status} />}
                  <ChangeStatusBadge status={c.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Explorer projectId={project.id} repo={repo} branches={branches} />
    </div>
  );
}
