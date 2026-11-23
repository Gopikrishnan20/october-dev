import { cp, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Repository } from '@prisma/client';
import type { TreeEntryDto } from '@october/shared';
import { git, gitRaw, GitError } from './git';

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 2000;

/** Supplies the remote URL and (for GitHub) a short-lived auth header. */
export type RemoteResolver = (repo: Repository) => Promise<{ url: string; authHeader?: string }>;

export interface Author {
  name: string;
  email: string;
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

/**
 * One bare mirror per repository (remote branches under refs/remotes/origin/*),
 * plus one git worktree per task on its own branch. Agents only ever touch their
 * own worktree; merges and reverts are computed with `git merge-tree` and
 * `git commit-tree`, never in a shared working directory.
 */
export class Workspaces {
  constructor(
    private readonly dataDir: string,
    private readonly remote: RemoteResolver,
  ) {}

  mirrorPath(repoId: string) {
    return join(this.dataDir, 'repos', `${repoId}.git`);
  }

  worktreePath(taskId: string) {
    return join(this.dataDir, 'worktrees', taskId);
  }

  /** Clone (first time) or fetch. Returns the default branch head. */
  async sync(repo: Repository): Promise<string> {
    const mirror = this.mirrorPath(repo.id);
    const { url, authHeader } = await this.remote(repo);
    const exists = await stat(join(mirror, 'HEAD')).then(() => true, () => false);
    if (!exists) {
      await mkdir(dirname(mirror), { recursive: true });
      await git(['init', '--bare', '--quiet', mirror]);
      await git(['remote', 'add', 'origin', url], { cwd: mirror });
      await git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], { cwd: mirror });
    } else {
      await git(['remote', 'set-url', 'origin', url], { cwd: mirror });
    }
    await git(['fetch', '--prune', '--quiet', 'origin'], { cwd: mirror, authHeader, timeoutMs: 300_000 });
    return this.revParse(repo, `refs/remotes/origin/${repo.defaultBranch}`);
  }

  async revParse(repo: Repository, ref: string): Promise<string> {
    return (await git(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: this.mirrorPath(repo.id) })).stdout.trim();
  }

  /** Resolves a user-supplied branch name to a ref in the mirror (remote first, then local agent branch). */
  async resolveRef(repo: Repository, branch: string): Promise<string> {
    for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
      const ok = await git(['rev-parse', '--verify', '--quiet', ref], { cwd: this.mirrorPath(repo.id), okCodes: [1] });
      if (ok.code === 0) return ref;
    }
    throw new GitError(`Unknown branch ${branch}`, 1, '');
  }

  async listTree(repo: Repository, ref: string, dir = ''): Promise<TreeEntryDto[]> {
    const args = ['ls-tree', '-l', ref];
    if (dir) args.push('--', `${dir.replace(/\/$/, '')}/`);
    const out = (await git(args, { cwd: this.mirrorPath(repo.id) })).stdout;
    return out
      .split('\n')
      .filter(Boolean)
      .slice(0, MAX_LIST_ENTRIES)
      .map((line) => {
        const [meta, path] = line.split('\t') as [string, string];
        const [, type, , size] = meta.split(/\s+/);
        return { path, type: type === 'tree' ? 'dir' : 'file', size: size && size !== '-' ? Number(size) : null } as TreeEntryDto;
      })
      .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1));
  }

  async readBlob(repo: Repository, ref: string, path: string): Promise<{ content: string; binary: boolean; truncated: boolean } | null> {
    const cwd = this.mirrorPath(repo.id);
    const size = await git(['cat-file', '-s', `${ref}:${path}`], { cwd, okCodes: [128] });
    if (size.code !== 0) return null;
    const bytes = Number(size.stdout.trim());
    const raw = (await gitRaw(['cat-file', 'blob', `${ref}:${path}`], { cwd })).stdout;
    if (isBinary(raw)) return { content: '', binary: true, truncated: false };
    const truncated = bytes > MAX_FILE_BYTES;
    return { content: raw.subarray(0, MAX_FILE_BYTES).toString('utf8'), binary: false, truncated };
  }

  // ------------------------------------------------------------------ task worktrees

  /** Creates (or reuses, on retry) the task's isolated worktree on its own branch. */
  async ensureWorktree(repo: Repository, taskId: string, branch: string): Promise<{ path: string; baseSha: string }> {
    const mirror = this.mirrorPath(repo.id);
    const path = this.worktreePath(taskId);
    const baseSha = await this.sync(repo);
    if (await stat(join(path, '.git')).then(() => true, () => false)) return { path, baseSha };
    await mkdir(dirname(path), { recursive: true });
    await git(['worktree', 'prune'], { cwd: mirror });
    const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: mirror, okCodes: [1] });
    if (local.code === 0) await git(['worktree', 'add', '--quiet', path, branch], { cwd: mirror });
    else await git(['worktree', 'add', '--quiet', '-b', branch, path, `refs/remotes/origin/${repo.defaultBranch}`], { cwd: mirror });
    return { path, baseSha };
  }

  async removeWorktree(repo: Repository, taskId: string) {
    const path = this.worktreePath(taskId);
    await git(['worktree', 'remove', '--force', path], { cwd: this.mirrorPath(repo.id), okCodes: [128] }).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
  }

  /**
   * Maps a validated repo-relative path into the worktree and refuses anything that
   * escapes it — including via symlinks — or touches .git.
   */
  async safePath(worktree: string, repoPath: string, forWrite: boolean): Promise<string> {
    const root = await realpath(worktree);
    const target = resolve(root, repoPath);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || rel.split(sep)[0] === '.git') throw new Error('Path is outside the workspace');
    // Walk existing ancestors: none may be a symlink.
    let cur = root;
    for (const seg of rel.split(sep)) {
      cur = join(cur, seg);
      const st = await lstat(cur).catch(() => null);
      if (!st) break;
      if (st.isSymbolicLink()) throw new Error('Symbolic links are not allowed');
    }
    if (forWrite) await mkdir(dirname(target), { recursive: true });
    return target;
  }

  async listWorktree(worktree: string, dir = ''): Promise<TreeEntryDto[]> {
    const base = dir ? await this.safePath(worktree, dir, false) : await realpath(worktree);
    const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
    const out: TreeEntryDto[] = [];
    for (const e of entries) {
      if (e.name === '.git' || e.isSymbolicLink()) continue;
      const p = dir ? `${dir}/${e.name}` : e.name;
      out.push({ path: p, type: e.isDirectory() ? 'dir' : 'file', size: e.isFile() ? (await stat(join(base, e.name))).size : null });
    }
    return out.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1)).slice(0, MAX_LIST_ENTRIES);
  }

  async readWorktreeFile(worktree: string, path: string): Promise<string | null> {
    const p = await this.safePath(worktree, path, false);
    const buf = await readFile(p).catch(() => null);
    if (!buf) return null;
    if (isBinary(buf)) return '[binary file]';
    return buf.subarray(0, MAX_FILE_BYTES).toString('utf8') + (buf.length > MAX_FILE_BYTES ? '\n…[truncated]' : '');
  }

  async writeWorktreeFile(worktree: string, path: string, content: string) {
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES / 1024} KB`);
    await writeFile(await this.safePath(worktree, path, true), content, 'utf8');
  }

  async deleteWorktreeFile(worktree: string, path: string): Promise<boolean> {
    const p = await this.safePath(worktree, path, false);
    const st = await lstat(p).catch(() => null);
    if (!st || !st.isFile()) return false;
    await rm(p);
    return true;
  }

  /** Paths changed in the worktree relative to its branch head (uncommitted). */
  async pendingChanges(worktree: string): Promise<string[]> {
    const out = (await git(['status', '--porcelain', '--untracked-files=all', '-z'], { cwd: worktree })).stdout;
    return out
      .split('\0')
      .filter(Boolean)
      .map((l) => l.slice(3));
  }

  /** Commits everything in the worktree. Returns the new head, or null if nothing changed. */
  async commitAll(worktree: string, message: string, author: Author): Promise<string | null> {
    await git(['add', '-A'], { cwd: worktree });
    const diff = await git(['diff', '--cached', '--quiet'], { cwd: worktree, okCodes: [1] });
    if (diff.code === 0) return null;
    await git(['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '--quiet', '--no-verify', '-m', message], { cwd: worktree });
    return (await git(['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim();
  }

  /** Copies the worktree (without .git) to a scratch directory for sandboxed execution. */
  async snapshot(worktree: string, dest: string) {
    await rm(dest, { recursive: true, force: true });
    await cp(worktree, dest, {
      recursive: true,
      filter: (src) => !src.split(sep).includes('.git') && !src.split(sep).includes('node_modules'),
      verbatimSymlinks: true,
    });
  }

  // ------------------------------------------------------------------ diffs, merges, reverts

  async diff(repo: Repository, base: string, head: string): Promise<{ diff: string; files: string[]; truncated: boolean }> {
    const cwd = this.mirrorPath(repo.id);
    const raw = (await gitRaw(['diff', '--no-color', '--no-ext-diff', `${base}...${head}`], { cwd })).stdout;
    const files = (await git(['diff', '--name-only', `${base}...${head}`], { cwd })).stdout.split('\n').filter(Boolean);
    const truncated = raw.length > MAX_DIFF_BYTES;
    return { diff: raw.subarray(0, MAX_DIFF_BYTES).toString('utf8'), files, truncated };
  }

  async fileAt(repo: Repository, ref: string, path: string): Promise<string | null> {
    const b = await this.readBlob(repo, ref, path);
    if (!b) return null;
    return b.binary ? null : b.content;
  }

  /** Dry-run merge of `head` into `target`; returns the resulting tree and any conflicted paths. */
  async mergeTree(repo: Repository, target: string, head: string, mergeBase?: string): Promise<{ tree: string | null; conflicts: string[] }> {
    const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages'];
    if (mergeBase) args.push(`--merge-base=${mergeBase}`);
    args.push(target, head);
    const r = await git(args, { cwd: this.mirrorPath(repo.id), okCodes: [1] });
    const lines = r.stdout.split('\n').filter(Boolean);
    if (r.code === 0) return { tree: lines[0] ?? null, conflicts: [] };
    return { tree: null, conflicts: lines.slice(1) };
  }

  /** Creates a merge commit of `branchRef` into the remote target without a working directory. */
  async createMergeCommit(repo: Repository, targetRef: string, branchRef: string, message: string, author: Author): Promise<string> {
    const target = await this.revParse(repo, targetRef);
    const head = await this.revParse(repo, branchRef);
    const { tree, conflicts } = await this.mergeTree(repo, target, head);
    if (!tree) throw new GitError(`Merge conflicts in: ${conflicts.join(', ')}`, 1, '');
    return this.commitTree(repo, tree, [target, head], message, author);
  }

  /** Commit that undoes `mergeSha` on top of the current target head (works even if the target moved on). */
  async createRevertCommit(repo: Repository, targetRef: string, mergeSha: string, message: string, author: Author): Promise<string> {
    const head = await this.revParse(repo, targetRef);
    const firstParent = await this.revParse(repo, `${mergeSha}^1`);
    // Three-way merge of "before the change" into head, using the change itself as the base.
    const { tree, conflicts } = await this.mergeTree(repo, head, firstParent, mergeSha);
    if (!tree) throw new GitError(`Revert conflicts in: ${conflicts.join(', ')}`, 1, '');
    return this.commitTree(repo, tree, [head], message, author);
  }

  private async commitTree(repo: Repository, tree: string, parents: string[], message: string, author: Author): Promise<string> {
    const env = ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`];
    const args = [...env, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message];
    return (await git(args, { cwd: this.mirrorPath(repo.id) })).stdout.trim();
  }

  /** Pushes a commit or local branch to a remote branch, then refreshes the mirror. */
  async push(repo: Repository, source: string, remoteBranch: string, opts: { force?: boolean } = {}) {
    const { authHeader } = await this.remote(repo);
    const spec = `${opts.force ? '+' : ''}${source}:refs/heads/${remoteBranch}`;
    await git(['push', '--quiet', 'origin', spec], { cwd: this.mirrorPath(repo.id), authHeader, timeoutMs: 300_000 });
    await git(['fetch', '--prune', '--quiet', 'origin'], { cwd: this.mirrorPath(repo.id), authHeader, timeoutMs: 300_000 });
  }
}
