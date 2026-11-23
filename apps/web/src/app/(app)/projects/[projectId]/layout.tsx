'use client';

import Link from 'next/link';
import { useParams, usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Radio } from 'lucide-react';
import type { ProjectDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { useProjectChannel } from '@/lib/realtime';
import { cn } from '@/lib/utils';
import { Alert, Avatar, RoleBadge, Skeleton } from '@/components/ui';
import { ProjectContext } from './project-context';

export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { projectId } = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<{ project: ProjectDto }>(`/projects/${projectId}`),
  });
  const { online, status } = useProjectChannel(projectId);

  if (project.isPending) {
    return (
      <div className="mx-auto max-w-6xl space-y-4 px-4 py-8 sm:px-8" aria-busy>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48" />
      </div>
    );
  }
  if (project.isError) {
    return (
      <div className="mx-auto max-w-xl px-4 py-16">
        <Alert>
          {project.error instanceof ApiError && project.error.status === 404
            ? 'Project not found, or you no longer have access.'
            : project.error.message}
        </Alert>
        <Link href="/dashboard" className="mt-4 inline-block text-sm text-accent hover:underline">
          Back to dashboard
        </Link>
      </div>
    );
  }

  const p = project.data.project;
  const base = `/projects/${projectId}`;
  const tabs = [
    { href: base, label: 'Overview' },
    { href: `${base}/tasks`, label: 'Tasks' },
    { href: `${base}/code`, label: 'Code' },
    { href: `${base}/agents`, label: 'Agents' },
    { href: `${base}/context`, label: 'Context' },
    { href: `${base}/console`, label: 'Agent console' },
    { href: `${base}/usage`, label: 'Usage' },
  ];

  return (
    <ProjectContext.Provider value={{ project: p, online }}>
      <div className="mx-auto max-w-6xl px-4 pt-8 sm:px-8">
        <Link href="/dashboard" className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
          <ArrowLeft className="size-3.5" /> Dashboard
        </Link>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">{p.name}</h1>
          <RoleBadge role={p.role} />
          <div className="ml-auto flex items-center gap-3">
            {online.length > 0 && (
              <div className="flex -space-x-2" aria-label={`Online: ${online.map((u) => u.name).join(', ')}`}>
                {online.slice(0, 5).map((u) => (
                  <span key={u.userId} title={u.name} className="rounded-full ring-2 ring-bg">
                    <Avatar name={u.name} src={u.avatarUrl} size={26} />
                  </span>
                ))}
              </div>
            )}
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs',
                status === 'live' ? 'border-success/30 text-success' : 'border-border text-subtle',
              )}
              role="status"
            >
              <Radio className="size-3" aria-hidden /> {status === 'live' ? 'Live' : status === 'connecting' ? 'Connecting…' : 'Offline, retrying'}
            </span>
          </div>
        </div>
        <nav className="mt-5 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-border" aria-label="Project">
          {tabs.map((t) => {
            const active = t.href === base ? pathname === base : pathname.startsWith(t.href);
            return (
              <Link
                key={t.href}
                href={t.href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  '-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors',
                  active ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg',
                )}
              >
                {t.label}
              </Link>
            );
          })}
        </nav>
      </div>
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-8">{children}</div>
    </ProjectContext.Provider>
  );
}
