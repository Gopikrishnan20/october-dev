import { z } from 'zod';

/** Repo-relative POSIX path. Rejects absolute paths, traversal and the .git directory. */
export const RepoPathSchema = z
  .string()
  .min(1)
  .max(400)
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.includes('\\'), 'Use a relative path with forward slashes')
  .refine((p) => p.split('/').every((seg) => seg !== '..' && seg !== '.' && seg !== ''), 'Path segments may not be empty, "." or ".."')
  .refine((p) => p.split('/')[0] !== '.git', 'The .git directory is off-limits');

export const BranchNameSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]+(?<!\.lock)(?<!\/)$/, 'Invalid branch name');

export const ConnectRepositoryInput = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('github'),
    owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9-]+$/),
    name: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
    installationId: z.string().trim().regex(/^\d+$/, 'Numeric GitHub App installation id'),
    defaultBranch: BranchNameSchema.default('main'),
  }),
  z.object({
    provider: z.literal('git'),
    /** Plain remote without credentials. Only allowed when the server enables local remotes. */
    cloneUrl: z.string().trim().min(1).max(500),
    name: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
    defaultBranch: BranchNameSchema.default('main'),
  }),
]);
export type ConnectRepositoryInput = z.infer<typeof ConnectRepositoryInput>;

export const RepositorySettingsInput = z.object({
  sandboxImage: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/, 'Docker image reference, e.g. node:22-alpine'),
  setupCommand: z.string().max(2000),
  testCommand: z.string().max(2000),
  protectedBranches: z.array(BranchNameSchema).max(20),
});

export interface RepositoryDto {
  id: string;
  provider: 'github' | 'git';
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  installationId: string | null;
  cloneUrl: string | null;
  protectedBranches: string[];
  sandboxImage: string;
  setupCommand: string;
  testCommand: string;
  headSha: string | null;
  lastSyncedAt: string | null;
}

export interface TreeEntryDto {
  path: string;
  type: 'file' | 'dir';
  size: number | null;
}

export interface FileDto {
  path: string;
  ref: string;
  content: string;
  /** true when the file is binary or larger than the viewer limit. */
  truncated: boolean;
  binary: boolean;
}

export const CODE_CHANGE_STATUSES = ['DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'MERGED', 'REJECTED', 'ROLLED_BACK'] as const;
export type CodeChangeStatus = (typeof CODE_CHANGE_STATUSES)[number];

export interface CodeChangeDto {
  id: string;
  title: string;
  summary: string;
  status: CodeChangeStatus;
  branch: string;
  baseSha: string | null;
  headSha: string | null;
  filesChanged: string[];
  conflictPaths: string[];
  repository: { id: string; fullName: string; defaultBranch: string; provider: 'github' | 'git' };
  task: { id: string; title: string } | null;
  agent: { id: string; name: string } | null;
  reviewedBy: string | null;
  reviewNote: string | null;
  pullRequest: { number: number; url: string; state: string } | null;
  mergeCommitSha: string | null;
  revertCommitSha: string | null;
  lastTest: { id: string; status: string; exitCode: number | null } | null;
  createdAt: string;
  updatedAt: string;
}

export interface CodeChangeDetailDto extends CodeChangeDto {
  diff: string;
  /** Per-file before/after text for the diff viewer (capped). */
  files: Array<{ path: string; before: string | null; after: string | null; binary: boolean }>;
}

export const ReviewCodeChangeInput = z.object({
  decision: z.enum(['approve', 'request_changes', 'reject']),
  note: z.string().trim().max(4000).optional(),
});

export interface ExecutionJobDto {
  id: string;
  kind: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
  image: string;
  command: string[];
  exitCode: number | null;
  codeChangeId: string | null;
  taskId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  logs?: Array<{ stream: string; line: string }>;
}
