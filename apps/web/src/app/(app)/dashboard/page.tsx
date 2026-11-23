'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderGit2, Plus, Users, X } from 'lucide-react';
import type { OrganizationDto, ProjectDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { slugify, timeAgo } from '@/lib/utils';
import { Alert, Button, Card, EmptyState, Input, RoleBadge, Select, Skeleton, Textarea } from '@/components/ui';
import { VerifyBanner } from '@/components/verify-banner';

function CreateProject({ orgs, onClose }: { orgs: OrganizationDto[]; onClose: () => void }) {
  const qc = useQueryClient();
  const router = useRouter();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const eligible = orgs.filter((o) => o.role !== 'VIEWER');

  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ project: ProjectDto }>('/projects', { method: 'POST', body }),
    onSuccess: ({ project }) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      router.push(`/projects/${project.id}`);
    },
  });
  const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors : {};

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    create.mutate({ organizationId: f.get('organizationId'), name, slug, description: f.get('description') ?? '' });
  }

  return (
    <Card className="animate-fade-in">
      <form onSubmit={onSubmit} className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">New project</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted hover:bg-surface-2" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        {create.error && <Alert>{create.error.message}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label="Name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (!slugEdited) setSlug(slugify(e.target.value));
            }}
            required
            autoFocus
            error={fieldErrors.name}
          />
          <Input
            label="Slug"
            value={slug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value);
            }}
            required
            error={fieldErrors.slug}
            className="font-mono"
          />
        </div>
        <Select label="Organization" name="organizationId" defaultValue={eligible[0]?.id}>
          {eligible.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
        <Textarea label="Description" name="description" placeholder="What are you building? Agents read this as shared context." />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.isPending} disabled={!eligible.length}>
            Create project
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function DashboardPage() {
  const { data: session } = useSession();
  const [creating, setCreating] = useState(false);
  const orgs = useQuery({ queryKey: ['orgs'], queryFn: () => api<{ organizations: OrganizationDto[] }>('/orgs') });
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<{ projects: ProjectDto[] }>('/projects') });
  const orgName = new Map(orgs.data?.organizations.map((o) => [o.id, o.name]));

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {session ? `Hi, ${session.user.name.split(' ')[0]}` : 'Dashboard'}
          </h1>
          <p className="mt-1 text-sm text-muted">Your projects and the teams you build with.</p>
        </div>
        {!creating && (
          <Button onClick={() => setCreating(true)} disabled={!orgs.data}>
            <Plus className="size-4" /> New project
          </Button>
        )}
      </div>

      <VerifyBanner />

      {creating && orgs.data && <CreateProject orgs={orgs.data.organizations} onClose={() => setCreating(false)} />}

      <Card>
        {projects.isPending ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : projects.isError ? (
          <div className="p-5">
            <Alert>Couldn&apos;t load projects: {projects.error.message}</Alert>
          </div>
        ) : projects.data.projects.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 className="size-5" />}
            title="No projects yet"
            description="Create a project, invite your team, and connect the AI agents each of you prefers."
            action={
              !creating && (
                <Button onClick={() => setCreating(true)}>
                  <Plus className="size-4" /> Create your first project
                </Button>
              )
            }
          />
        ) : (
          <ul className="divide-y divide-border">
            {projects.data.projects.map((p) => (
              <li key={p.id}>
                <Link href={`/projects/${p.id}`} className="flex items-center gap-4 px-5 py-4 transition-colors hover:bg-surface-2/60">
                  <div className="flex size-9 items-center justify-center rounded-md bg-accent/15 font-mono text-sm font-semibold text-accent">
                    {p.name.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate font-medium">{p.name}</p>
                      <RoleBadge role={p.role} />
                    </div>
                    <p className="truncate text-sm text-muted">{p.description || <span className="text-subtle">No description</span>}</p>
                  </div>
                  <div className="hidden text-right text-xs text-subtle sm:block">
                    <p className="flex items-center justify-end gap-1">
                      <Users className="size-3" /> {p.memberCount}
                    </p>
                    <p className="mt-1">{orgName.get(p.organizationId) ?? ''} · {timeAgo(p.updatedAt)}</p>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
