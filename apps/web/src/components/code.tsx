'use client';

import dynamic from 'next/dynamic';
import type { CodeChangeStatus } from '@october/shared';
import { cn } from '@/lib/utils';
import { Skeleton } from './ui';

// Monaco is browser-only and large: load it on demand.
export const MonacoEditor = dynamic(() => import('@monaco-editor/react').then((m) => m.default), {
  ssr: false,
  loading: () => <Skeleton className="h-full min-h-64" />,
});
export const MonacoDiff = dynamic(() => import('@monaco-editor/react').then((m) => m.DiffEditor), {
  ssr: false,
  loading: () => <Skeleton className="h-full min-h-64" />,
});

const LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  md: 'markdown',
  css: 'css',
  scss: 'scss',
  html: 'html',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  rb: 'ruby',
  sh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  prisma: 'graphql',
  toml: 'ini',
};

export function languageFor(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return LANG[ext] ?? 'plaintext';
}

export const EDITOR_OPTIONS = {
  readOnly: true,
  minimap: { enabled: false },
  fontSize: 13,
  fontFamily: 'var(--font-mono), monospace',
  scrollBeyondLastLine: false,
  renderLineHighlight: 'none' as const,
  automaticLayout: true,
};

const STATUS: Record<CodeChangeStatus, [string, string]> = {
  DRAFT: ['Agent working', 'border-accent/50 text-accent'],
  IN_REVIEW: ['Needs review', 'border-accent/50 text-accent'],
  CHANGES_REQUESTED: ['Changes requested', 'border-info/40 text-info'],
  APPROVED: ['Approved', 'border-success/40 text-success'],
  MERGED: ['Merged', 'border-success/40 text-success'],
  REJECTED: ['Rejected', 'border-danger/50 text-danger'],
  ROLLED_BACK: ['Rolled back', 'border-border text-subtle'],
};

export function ChangeStatusBadge({ status }: { status: CodeChangeStatus }) {
  const [label, style] = STATUS[status];
  return <span className={cn('inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium', style)}>{label}</span>;
}

export function JobStatusBadge({ status }: { status: string }) {
  const style =
    status === 'SUCCEEDED' ? 'border-success/40 text-success' : status === 'RUNNING' || status === 'QUEUED' ? 'border-accent/50 text-accent' : 'border-danger/50 text-danger';
  const label = { SUCCEEDED: 'Tests passed', FAILED: 'Tests failed', TIMED_OUT: 'Timed out', RUNNING: 'Tests running', QUEUED: 'Tests queued', CANCELLED: 'Cancelled' }[status] ?? status;
  return <span className={cn('inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium', style)}>{label}</span>;
}
