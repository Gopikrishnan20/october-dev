// Drops databases left behind by previous e2e runs (names starting with october_e2e_).
// Destructive by design: run it yourself when you want the space back.
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.E2E_DATABASE_BASE_URL ?? 'postgresql://october:october@localhost:5432';
const sql = `DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT datname FROM pg_database WHERE datname LIKE 'october\\_e2e\\_%' LOOP
    EXECUTE format('DROP DATABASE %I WITH (FORCE)', r.datname);
  END LOOP; END $$;`;
execSync(`pnpm --filter @october/api exec prisma db execute --url "${BASE}/october?schema=public" --stdin`, {
  cwd: join(here, '..'),
  input: sql,
  stdio: ['pipe', 'inherit', 'inherit'],
});
console.log('Dropped old october_e2e_* databases');
