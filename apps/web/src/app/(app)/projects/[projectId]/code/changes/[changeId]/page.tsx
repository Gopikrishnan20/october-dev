'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, ExternalLink, FlaskConical, GitMerge, GitPullRequest, RotateCcw, X } from 'lucide-react';
import { can, type CodeChangeDetailDto, type ExecutionJobDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';
import { Alert, Button, Card, CardHeader, Skeleton, Textarea } from '@/components/ui';
import { ChangeStatusBadge, EDITOR_OPTIONS, JobStatusBadge, MonacoDiff, languageFor } from '@/components/code';
import { useProject } from '../../../project-context';

function JobLog({ projectId, jobId }: { projectId: string; jobId: string }) {
  const job = useQuery({
    queryKey: ['project', projectId, 'code', 'job', jobId],
    queryFn: () => api<{ job: ExecutionJobDto }>(`/projects/${projectId}/jobs/${jobId}`),
    refetchInterval: (q) => (['QUEUED', 'RUNNING'].includes(q.state.data?.job.status ?? 'QUEUED') ? 1500 : false),
  });
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [job.data?.job.logs?.length]);
  if (!job.data) return <Skeleton className="h-24" />;
  const j = job.data.job;
  return (
    <div>
      <div className="flex items-center gap-2 border-b border-border px-5 py-2 text-xs text-muted">
        <JobStatusBadge status={j.status} />
        <span className="font-mono">{j.image}</span>
        {j.exitCode !== null && <span>exit {j.exitCode}</span>}
        {j.finishedAt && <span className="ml-auto">{timeAgo(j.finishedAt)}</span>}
      </div>
      <pre className="max-h-80 overflow-auto bg-bg p-4 font-mono text-xs leading-relaxed" aria-live="polite">
        {(j.logs ?? []).map((l, i) => (
          <div key={i} className={cn(l.stream === 'stderr' && 'text-danger', l.stream === 'system' && 'text-info')}>
            {l.line}
          </div>
        ))}
        {!j.logs?.length && <span className="text-subtle">Waiting for output…</span>}
        <div ref={end} />
      </pre>
    </div>
  );
}

export default function ChangePage() {
  const { project } = useProject();
  const { changeId } = useParams<{ changeId: string }>();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [file, setFile] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const base = `/projects/${project.id}/code-changes/${changeId}`;
  const detail = useQuery({ queryKey: ['project', project.id, 'code', 'change', changeId], queryFn: () => api<CodeChangeDetailDto>(base) });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['project', project.id] });
  const review = useMutation({
    mutationFn: (decision: 'approve' | 'request_changes' | 'reject') => api(`${base}/review`, { method: 'POST', body: { decision, note: note.trim() || undefined } }),
    onSuccess: () => setNote(''),
    onSettled: invalidate,
  });
  const tests = useMutation({ mutationFn: () => api<{ job: ExecutionJobDto }>(`${base}/tests`, { method: 'POST' }), onSuccess: (r) => setJobId(r.job.id), onSettled: invalidate });
  const pr = useMutation({ mutationFn: () => api(`${base}/pull-request`, { method: 'POST' }), onSettled: invalidate });
  const merge = useMutation({ mutationFn: () => api(`${base}/merge`, { method: 'POST' }), onSettled: invalidate });
  const revert = useMutation({ mutationFn: () => api<{ prUrl: string | null }>(`${base}/revert`, { method: 'POST' }), onSettled: invalidate });

  useEffect(() => {
    const d = detail.data;
    if (d && !file && d.files[0]) setFile(d.files[0].path);
    if (d?.lastTest && !jobId) setJobId(d.lastTest.id);
  }, [detail.data, file, jobId]);

  if (detail.isPending) return <Skeleton className="h-96" />;
  if (detail.isError) return <Alert>{detail.error instanceof ApiError && detail.error.status === 404 ? 'Change not found.' : detail.error.message}</Alert>;
  const c = detail.data;
  const current = c.files.find((f) => f.path === file);
  const err = (review.error ?? tests.error ?? pr.error ?? merge.error ?? revert.error) as Error | null;
  const reviewable = ['IN_REVIEW', 'APPROVED'].includes(c.status);
  const isGithub = c.repository.provider === 'github';

  return (
    <div className="space-y-6">
      <Link href={`/projects/${project.id}/code`} className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-3.5" /> Code
      </Link>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold">{c.title}</h2>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
            <ChangeStatusBadge status={c.status} />
            <span className="font-mono text-xs">
              {c.branch} → {c.repository.defaultBranch}
            </span>
            {c.agent && <span>by {c.agent.name}</span>}
            {c.task && (
              <Link href={`/projects/${project.id}/tasks/${c.task.id}`} className="text-accent hover:underline">
                task
              </Link>
            )}
            {c.reviewedBy && <span>· reviewed by {c.reviewedBy}</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {c.headSha && can(project.role, 'code.review') && !['MERGED', 'ROLLED_BACK', 'REJECTED'].includes(c.status) && (
            <Button variant="secondary" loading={tests.isPending} onClick={() => tests.mutate()}>
              <FlaskConical className="size-4" /> Run tests
            </Button>
          )}
          {isGithub && !c.pullRequest && reviewable && can(project.role, 'code.review') && (
            <Button variant="secondary" loading={pr.isPending} onClick={() => pr.mutate()}>
              <GitPullRequest className="size-4" /> Open pull request
            </Button>
          )}
          {c.pullRequest && (
            <a href={c.pullRequest.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-accent hover:underline">
              PR #{c.pullRequest.number} ({c.pullRequest.state}) <ExternalLink className="size-3.5" />
            </a>
          )}
          {c.status === 'APPROVED' && can(project.role, 'code.merge') && (
            <Button loading={merge.isPending} onClick={() => confirm(`Merge ${c.branch} into ${c.repository.defaultBranch}?`) && merge.mutate()}>
              <GitMerge className="size-4" /> Merge
            </Button>
          )}
          {c.status === 'MERGED' && can(project.role, 'code.merge') && (
            <Button variant="danger" loading={revert.isPending} onClick={() => confirm(`Revert this change on ${c.repository.defaultBranch}?`) && revert.mutate()}>
              <RotateCcw className="size-4" /> Revert
            </Button>
          )}
        </div>
      </div>
      {err && <Alert>{err.message}</Alert>}
      {revert.data?.prUrl && (
        <Alert kind="success">
          Revert pull request opened:{' '}
          <a href={revert.data.prUrl} className="underline" target="_blank" rel="noreferrer">
            {revert.data.prUrl}
          </a>
        </Alert>
      )}
      {c.conflictPaths.length > 0 && <Alert>Conflicts with {c.repository.defaultBranch} in: {c.conflictPaths.join(', ')}. Request changes so the agent can rework it.</Alert>}
      {c.mergeCommitSha && (
        <p className="text-xs text-muted">
          Merge commit <span className="font-mono">{c.mergeCommitSha.slice(0, 10)}</span>
          {c.revertCommitSha && (
            <>
              {' '}
              · reverted by <span className="font-mono">{c.revertCommitSha.slice(0, 10)}</span>
            </>
          )}
        </p>
      )}

      {c.summary && (
        <Card className="p-5">
          <p className="text-xs font-medium uppercase tracking-wide text-subtle">Agent summary</p>
          <p className="mt-1 whitespace-pre-wrap text-sm">{c.summary}</p>
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="flex gap-1 overflow-x-auto border-b border-border px-2 py-1.5" role="tablist" aria-label="Changed files">
          {c.files.map((f) => (
            <button
              key={f.path}
              role="tab"
              aria-selected={file === f.path}
              onClick={() => setFile(f.path)}
              className={cn('whitespace-nowrap rounded px-2.5 py-1 font-mono text-xs', file === f.path ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg')}
            >
              {f.before === null && !f.binary ? '+ ' : f.after === null && !f.binary ? '− ' : ''}
              {f.path}
            </button>
          ))}
          {c.filesChanged.length > c.files.length && <span className="px-2 py-1 text-xs text-subtle">+{c.filesChanged.length - c.files.length} more in the raw diff</span>}
        </div>
        <div className="h-[30rem]">
          {!current ? (
            <p className="p-5 text-sm text-subtle">{c.status === 'DRAFT' ? 'The agent is still working on this change.' : 'No file selected.'}</p>
          ) : current.binary ? (
            <p className="p-5 text-sm text-muted">Binary file changed.</p>
          ) : (
            <MonacoDiff theme="vs-dark" language={languageFor(current.path)} original={current.before ?? ''} modified={current.after ?? ''} options={{ ...EDITOR_OPTIONS, renderSideBySide: true }} />
          )}
        </div>
      </Card>

      {reviewable && can(project.role, 'code.review') && (
        <Card>
          <CardHeader title="Review" description="Approving releases dependent tasks. Merging is a separate step." />
          <div className="space-y-3 p-5">
            <Textarea label="Comment (sent to the agent when you request changes)" value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              {can(project.role, 'task.approve') && c.status === 'IN_REVIEW' && (
                <Button loading={review.isPending && review.variables === 'approve'} onClick={() => review.mutate('approve')}>
                  <Check className="size-4" /> Approve
                </Button>
              )}
              <Button variant="secondary" loading={review.isPending && review.variables === 'request_changes'} onClick={() => review.mutate('request_changes')}>
                Request changes
              </Button>
              <Button variant="ghost" loading={review.isPending && review.variables === 'reject'} onClick={() => confirm('Reject this change? The task will fail.') && review.mutate('reject')}>
                <X className="size-4" /> Reject
              </Button>
            </div>
          </div>
        </Card>
      )}

      {jobId && (
        <Card className="overflow-hidden">
          <CardHeader title="Sandbox test run" description="Throwaway container · no network · no secrets" />
          <JobLog projectId={project.id} jobId={jobId} />
        </Card>
      )}
    </div>
  );
}
