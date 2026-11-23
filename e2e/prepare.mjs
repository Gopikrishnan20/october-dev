// Prepares an isolated end-to-end environment without destroying any data:
// a brand-new, empty database per run (created, then migrated) and a local git
// "remote" for the code-collaboration spec. Old run databases are removed only by
// `pnpm --filter @october/e2e clean-dbs`, which a person runs deliberately.
import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const tmp = join(here, '.tmp');
const BASE = process.env.E2E_DATABASE_BASE_URL ?? 'postgresql://october:october@localhost:5432';
const name = `october_e2e_${Date.now()}`;
const databaseUrl = `${BASE}/${name}?schema=public`;
// Arguments are fixed strings (no user input), so a single command line is safe here.
const api = (args, env = {}, input) =>
  execSync(`pnpm --filter @october/api exec prisma ${args.join(' ')}`, {
    cwd: join(here, '..'),
    env: { ...process.env, ...env },
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

// Our own scratch directory from previous runs (repo copies, worktrees).
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

// New empty database, then apply migrations (both non-destructive).
api(['db', 'execute', '--url', `${BASE}/october?schema=public`, '--stdin'], {}, `CREATE DATABASE "${name}";`);
api(['migrate', 'deploy'], { DATABASE_URL: databaseUrl });
writeFileSync(join(tmp, 'e2e.json'), JSON.stringify({ databaseUrl }));

// Sample repository served as a plain git remote.
const seed = join(tmp, 'shop-seed');
mkdirSync(join(seed, 'src'), { recursive: true });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' });
git(seed, 'init', '-q', '-b', 'main');
writeFileSync(join(seed, 'README.md'), '# ShopFlow\n');
writeFileSync(join(seed, 'src', 'shared.ts'), 'export const VERSION = 1;\n');
git(seed, 'add', '-A');
git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '-q', '-m', 'initial');
git(tmp, 'clone', '-q', '--bare', seed, join(tmp, 'shop.git'));
console.log(`e2e environment ready (database ${name})`);
