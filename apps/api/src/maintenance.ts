import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineDeps } from './agents/deps';
import type { CodeService } from './code/service';
import { git } from './code/git';

const DAY = 86_400_000;
const SCRATCH_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export interface MaintenanceReport {
  sessions: number;
  tokens: number;
  invitations: number;
  worktrees: number;
  scratch: number;
}

/**
 * Periodic cleanup. Every step is idempotent and safe to run on several workers at once.
 * Worktrees are kept while their task might still need them (running, in review, or
 * failed and retryable); they're removed once the work is merged, rejected, rolled back,
 * or the task finished without code.
 */
export async function runMaintenance(deps: EngineDeps, code: CodeService): Promise<MaintenanceReport> {
  const { prisma, env } = deps;
  const now = new Date();
  const report: MaintenanceReport = { sessions: 0, tokens: 0, invitations: 0, worktrees: 0, scratch: 0 };

  report.sessions = (await prisma.session.deleteMany({ where: { expiresAt: { lt: now } } })).count;
  report.tokens = (
    await prisma.verificationToken.deleteMany({
      where: { OR: [{ expiresAt: { lt: new Date(now.getTime() - DAY) } }, { usedAt: { lt: new Date(now.getTime() - 7 * DAY) } }] },
    })
  ).count;
  report.invitations = (await prisma.invitation.updateMany({ where: { status: 'PENDING', expiresAt: { lt: now } }, data: { status: 'EXPIRED' } })).count;

  // Task worktrees.
  const wtRoot = join(env.DATA_DIR, 'worktrees');
  const dirs = await readdir(wtRoot).catch(() => [] as string[]);
  if (dirs.length) {
    const tasks = await prisma.task.findMany({
      where: { id: { in: dirs } },
      include: { repository: true, codeChanges: { select: { status: true }, orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const touchedRepos = new Set<string>();
    for (const dir of dirs) {
      const t = byId.get(dir);
      const change = t?.codeChanges[0]?.status;
      const done =
        !t || // task deleted
        !t.repository ||
        t.state === 'CANCELLED' ||
        (t.state === 'COMPLETED' && (!change || ['MERGED', 'REJECTED', 'ROLLED_BACK'].includes(change)));
      if (!done) continue;
      if (t?.repository) {
        await code.ws.removeWorktree(t.repository, t.id);
        touchedRepos.add(t.repository.id);
      } else {
        await rm(join(wtRoot, dir), { recursive: true, force: true });
      }
      report.worktrees++;
    }
    // Let each mirror forget worktrees whose directories were removed.
    const mirrors = await readdir(join(env.DATA_DIR, 'repos')).catch(() => [] as string[]);
    for (const m of mirrors) await git(['worktree', 'prune'], { cwd: join(env.DATA_DIR, 'repos', m) }).catch(() => undefined);
    void touchedRepos;
  }

  // Sandbox scratch copies left behind by crashed jobs.
  const sbRoot = join(env.DATA_DIR, 'sandbox');
  for (const dir of await readdir(sbRoot).catch(() => [] as string[])) {
    const p = join(sbRoot, dir);
    const st = await stat(p).catch(() => null);
    if (st && now.getTime() - st.mtimeMs > SCRATCH_MAX_AGE_MS) {
      await rm(p, { recursive: true, force: true });
      report.scratch++;
    }
  }
  return report;
}
