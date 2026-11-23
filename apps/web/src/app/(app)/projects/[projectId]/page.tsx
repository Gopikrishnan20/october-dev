'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Check, Copy, Trash2, UserPlus } from 'lucide-react';
import {
  can,
  canAssignRole,
  ROLES,
  type AuditLogDto,
  type CreatedInvitationDto,
  type InvitationDto,
  type ProjectDto,
  type ProjectMemberDto,
  type Role,
} from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { cn, timeAgo } from '@/lib/utils';
import { useProject } from './project-context';
import { Alert, Avatar, Button, Card, CardHeader, EmptyState, Input, RoleBadge, Select, Skeleton, Textarea } from '@/components/ui';

const ACTION_LABELS: Record<string, string> = {
  'project.created': 'created the project',
  'project.updated': 'updated project settings',
  'member.invited': 'sent an invitation',
  'member.invite_revoked': 'revoked an invitation',
  'member.joined': 'joined the project',
  'member.left': 'left the project',
  'member.removed': 'removed a member',
  'member.role_changed': 'changed a member role',
};

function describe(a: AuditLogDto): string {
  const base = ACTION_LABELS[a.action] ?? a.action;
  const m = a.metadata as Record<string, string | undefined>;
  if (a.action === 'member.invited' && m.email) return `invited ${m.email} as ${m.role?.toLowerCase()}`;
  if (a.action === 'member.role_changed' && m.to) return `changed a role ${m.from?.toLowerCase()} → ${m.to.toLowerCase()}`;
  if (a.action === 'member.joined' && m.role) return `joined as ${m.role.toLowerCase()}`;
  return base;
}

function Members({ projectId, role, online }: { projectId: string; role: Role; online: Set<string> }) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const members = useQuery({
    queryKey: ['project', projectId, 'members'],
    queryFn: () => api<{ members: ProjectMemberDto[] }>(`/projects/${projectId}/members`),
  });
  const change = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) =>
      api(`/projects/${projectId}/members/${userId}`, { method: 'PATCH', body: { role } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
  const remove = useMutation({
    mutationFn: (userId: string) => api(`/projects/${projectId}/members/${userId}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
  const err = change.error ?? remove.error;

  return (
    <Card>
      <CardHeader title="Team" description={`${online.size} online now`} />
      {err && (
        <div className="px-5 pt-4">
          <Alert>{err.message}</Alert>
        </div>
      )}
      {members.isPending ? (
        <div className="space-y-2 p-5">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      ) : members.isError ? (
        <div className="p-5">
          <Alert>{members.error.message}</Alert>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {members.data.members.map((m) => {
            const me = m.userId === session?.user.id;
            const editable = !me && can(role, 'member.updateRole') && canAssignRole(role, m.role, m.role);
            return (
              <li key={m.userId} className="flex items-center gap-3 px-5 py-3">
                <Avatar name={m.name} src={m.avatarUrl} online={online.has(m.userId)} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {m.name} {me && <span className="text-subtle">(you)</span>}
                  </p>
                  <p className="truncate text-xs text-subtle">{m.email}</p>
                </div>
                {editable ? (
                  <label className="sr-only" htmlFor={`role-${m.userId}`}>
                    Role for {m.name}
                  </label>
                ) : null}
                {editable ? (
                  <select
                    id={`role-${m.userId}`}
                    value={m.role}
                    disabled={change.isPending}
                    onChange={(e) => change.mutate({ userId: m.userId, role: e.target.value as Role })}
                    className="h-8 rounded-md border border-border bg-bg px-2 text-xs"
                  >
                    {ROLES.filter((r) => canAssignRole(role, r, m.role)).map((r) => (
                      <option key={r} value={r}>
                        {r.toLowerCase()}
                      </option>
                    ))}
                  </select>
                ) : (
                  <RoleBadge role={m.role} />
                )}
                {(me || (can(role, 'member.remove') && (m.role !== 'OWNER' || role === 'OWNER'))) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={me ? 'Leave project' : `Remove ${m.name}`}
                    onClick={() => {
                      if (confirm(me ? 'Leave this project?' : `Remove ${m.name} from the project?`)) remove.mutate(m.userId);
                    }}
                  >
                    {me ? 'Leave' : <Trash2 className="size-4" />}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function Invites({ projectId, role }: { projectId: string; role: Role }) {
  const qc = useQueryClient();
  const [created, setCreated] = useState<CreatedInvitationDto | null>(null);
  const [copied, setCopied] = useState(false);
  const list = useQuery({
    queryKey: ['project', projectId, 'invitations'],
    queryFn: () => api<{ invitations: InvitationDto[] }>(`/projects/${projectId}/invitations`),
  });
  const invite = useMutation({
    mutationFn: (body: { email: string; role: string }) =>
      api<{ invitation: CreatedInvitationDto }>(`/projects/${projectId}/invitations`, { method: 'POST', body }),
    onSuccess: ({ invitation }) => {
      setCreated(invitation);
      setCopied(false);
      void qc.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/projects/${projectId}/invitations/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    invite.mutate({ email: String(f.get('email')), role: String(f.get('role')) });
    e.currentTarget.reset();
  }

  return (
    <Card>
      <CardHeader title="Invite teammates" description="They'll get an email link valid for 7 days." />
      <form onSubmit={onSubmit} className="grid grid-cols-[1fr_auto] items-end gap-3 p-5">
        <div className="col-span-2">
          <Input label="Email" name="email" type="email" required placeholder="dev@company.com" />
        </div>
        <Select label="Role" name="role" defaultValue="DEVELOPER">
          {ROLES.filter((r) => r !== 'OWNER' && canAssignRole(role, r)).map((r) => (
            <option key={r} value={r}>
              {r.toLowerCase()}
            </option>
          ))}
        </Select>
        <Button type="submit" loading={invite.isPending}>
          <UserPlus className="size-4" /> Invite
        </Button>
      </form>
      <div className="space-y-3 px-5 pb-5">
        {invite.error && <Alert>{invite.error instanceof ApiError ? (invite.error.fieldErrors.email ?? invite.error.message) : 'Failed'}</Alert>}
        {created && (
          <div className="rounded-md border border-border bg-bg p-3 text-sm">
            <p className="text-muted">
              Invitation sent to <strong className="text-fg">{created.email}</strong>. You can also share this link directly:
            </p>
            <div className="mt-2 flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-surface-2 px-2 py-1 font-mono text-xs">{created.acceptUrl}</code>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void navigator.clipboard.writeText(created.acceptUrl).then(() => setCopied(true))}
                aria-label="Copy invitation link"
              >
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
              </Button>
            </div>
          </div>
        )}
        {list.data && list.data.invitations.length > 0 && (
          <ul className="divide-y divide-border rounded-md border border-border">
            {list.data.invitations.map((i) => (
              <li key={i.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{i.email}</span>
                <RoleBadge role={i.role} />
                <span className={cn('text-xs', i.status === 'EXPIRED' ? 'text-danger' : 'text-subtle')}>
                  {i.status === 'EXPIRED' ? 'expired' : `sent ${timeAgo(i.createdAt)}`}
                </span>
                <Button variant="ghost" size="sm" onClick={() => revoke.mutate(i.id)} aria-label={`Revoke invitation for ${i.email}`}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function ActivityFeed({ projectId }: { projectId: string }) {
  const activity = useQuery({
    queryKey: ['project', projectId, 'activity'],
    queryFn: () => api<{ activity: AuditLogDto[] }>(`/projects/${projectId}/activity`),
  });
  return (
    <Card>
      <CardHeader title="Activity" description="Live project events" />
      {activity.isPending ? (
        <div className="space-y-2 p-5">
          <Skeleton className="h-6" />
          <Skeleton className="h-6" />
        </div>
      ) : activity.isError ? (
        <div className="p-5">
          <Alert>{activity.error.message}</Alert>
        </div>
      ) : activity.data.activity.length === 0 ? (
        <EmptyState icon={<Activity className="size-5" />} title="No activity yet" description="Events will appear here as your team works." />
      ) : (
        <ol className="space-y-3 p-5">
          {activity.data.activity.map((a) => (
            <li key={a.id} className="flex gap-3 text-sm animate-fade-in">
              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-accent" aria-hidden />
              <p className="flex-1">
                <span className="font-medium">{a.actor?.name ?? 'Someone'}</span> <span className="text-muted">{describe(a)}</span>
              </p>
              <time className="shrink-0 text-xs text-subtle" dateTime={a.createdAt}>
                {timeAgo(a.createdAt)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

function ProjectSettings({ project }: { project: ProjectDto }) {
  const qc = useQueryClient();
  const router = useRouter();
  const update = useMutation({
    mutationFn: (body: { name: string; description: string }) => api(`/projects/${project.id}`, { method: 'PATCH', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', project.id] }),
  });
  const del = useMutation({
    mutationFn: () => api(`/projects/${project.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      router.replace('/dashboard');
    },
  });
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    update.mutate({ name: String(f.get('name')), description: String(f.get('description')) });
  }
  return (
    <Card>
      <CardHeader title="Project settings" />
      <form onSubmit={onSubmit} className="space-y-4 p-5" key={project.updatedAt}>
        {update.error && <Alert>{update.error.message}</Alert>}
        {update.isSuccess && <Alert kind="success">Saved.</Alert>}
        <Input label="Name" name="name" defaultValue={project.name} required />
        <Textarea label="Description" name="description" defaultValue={project.description} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          {can(project.role, 'project.delete') ? (
            <Button
              type="button"
              variant="danger"
              loading={del.isPending}
              onClick={() => {
                if (prompt(`Type "${project.slug}" to permanently delete this project.`) === project.slug) del.mutate();
              }}
            >
              Delete project
            </Button>
          ) : (
            <span />
          )}
          <Button type="submit" loading={update.isPending}>
            Save changes
          </Button>
        </div>
        {del.error && <Alert>{del.error.message}</Alert>}
      </form>
    </Card>
  );
}

export default function ProjectPage() {
  const { project: p, online } = useProject();
  const projectId = p.id;
  const onlineIds = new Set(online.map((u) => u.userId));

  return (
    <div className="space-y-6">
      <p className="max-w-2xl text-sm text-muted">{p.description || 'No description yet.'}</p>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-6">
          <Members projectId={projectId} role={p.role} online={onlineIds} />
          {can(p.role, 'member.invite') && <Invites projectId={projectId} role={p.role} />}
          {can(p.role, 'project.update') && <ProjectSettings project={p} />}
        </div>
        <ActivityFeed projectId={projectId} />
      </div>
    </div>
  );
}
