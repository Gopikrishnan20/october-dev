import { execFile } from 'node:child_process';

export class GitError extends Error {
  constructor(
    message: string,
    public readonly code: number | null,
    public readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface GitOptions {
  cwd?: string;
  /** Extra HTTP header for authenticated remotes (kept out of .git/config and URLs). */
  authHeader?: string;
  timeoutMs?: number;
  /** Exit codes that are not errors (e.g. 1 for `diff --quiet`). */
  okCodes?: number[];
}

const BASE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};

function redactHeader(s: string) {
  return s.replace(/(Authorization:\s*\w+\s+)[A-Za-z0-9+/=._-]+/gi, '$1[redacted]');
}

/**
 * Runs git with an argument vector (no shell). Credentials are passed as a one-off
 * http.extraHeader and never written to disk or included in error messages.
 */
export function git(args: string[], opts: GitOptions = {}): Promise<{ stdout: string; code: number }> {
  return gitRaw(args, opts).then((r) => ({ stdout: r.stdout.toString('utf8'), code: r.code }));
}

export function gitRaw(args: string[], opts: GitOptions = {}): Promise<{ stdout: Buffer; code: number }> {
  const pre = ['-c', 'credential.helper=', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null'];
  if (opts.authHeader) pre.push('-c', `http.extraHeader=${opts.authHeader}`);
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...pre, ...args],
      {
        cwd: opts.cwd,
        env: { ...process.env, ...BASE_ENV },
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'buffer',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0;
        if (!err || (code !== null && opts.okCodes?.includes(code))) return resolve({ stdout, code: code ?? 0 });
        const msg = redactHeader(stderr.toString('utf8').trim() || err.message);
        reject(new GitError(`git ${args[0]} failed: ${msg.slice(0, 1000)}`, code, msg));
      },
    );
  });
}
