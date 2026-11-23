import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export interface SandboxRun {
  image: string;
  /** Shell command executed inside the container (`sh -c`). Configured by admins only. */
  command: string;
  /** Host directory mounted at /workspace — always a disposable copy, never a live worktree or mirror. */
  workdir: string;
  network: 'none' | 'bridge';
  timeoutMs: number;
  onLine: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}

export interface SandboxResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
}

export const SANDBOX_LIMITS = { memory: '1g', cpus: '1', pids: '256', tmpfs: '/tmp:rw,size=256m,exec' } as const;

/** Builds the docker argv. Exposed for tests so the isolation flags are verifiable. */
export function dockerArgs(name: string, run: Pick<SandboxRun, 'image' | 'command' | 'workdir' | 'network'>): string[] {
  return [
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    run.network,
    '--memory',
    SANDBOX_LIMITS.memory,
    '--memory-swap',
    SANDBOX_LIMITS.memory,
    '--cpus',
    SANDBOX_LIMITS.cpus,
    '--pids-limit',
    SANDBOX_LIMITS.pids,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    SANDBOX_LIMITS.tmpfs,
    '--mount',
    `type=bind,src=${run.workdir},dst=/workspace`,
    '--workdir',
    '/workspace',
    // No host environment is forwarded: secrets never enter the container.
    '--env',
    'HOME=/tmp',
    '--env',
    'CI=1',
    '--label',
    'october.sandbox=1',
    run.image,
    'sh',
    '-c',
    run.command,
  ];
}

const MAX_LINES = 5000;

/** Runs a command in a locked-down, throwaway container and streams its output. */
export function runInSandbox(run: SandboxRun): Promise<SandboxResult> {
  const name = `october-job-${randomBytes(6).toString('hex')}`;
  return new Promise((resolve) => {
    // The docker CLI needs its normal environment; the *container* only gets the --env values above.
    const child = spawn('docker', dockerArgs(name, run), { windowsHide: true });
    let lines = 0;
    let timedOut = false;
    let cancelled = false;
    const emit = (stream: 'stdout' | 'stderr') => {
      let buf = '';
      return (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() ?? '';
        for (const l of parts) {
          if (lines++ < MAX_LINES) run.onLine(stream, l.slice(0, 2000));
          else if (lines === MAX_LINES + 1) run.onLine('system', `[output truncated after ${MAX_LINES} lines]`);
        }
      };
    };
    child.stdout.on('data', emit('stdout'));
    child.stderr.on('data', emit('stderr'));
    const kill = () => execFile('docker', ['kill', name], { windowsHide: true }, () => undefined);
    const timer = setTimeout(() => {
      timedOut = true;
      run.onLine('system', `Timed out after ${Math.round(run.timeoutMs / 1000)}s; stopping container`);
      kill();
    }, run.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      kill();
    };
    run.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      clearTimeout(timer);
      run.onLine('system', `Could not start the sandbox: ${e.message}`);
      resolve({ exitCode: null, timedOut: false, cancelled: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      run.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, timedOut, cancelled });
    });
  });
}

export async function dockerAvailable(): Promise<boolean> {
  return new Promise((r) => execFile('docker', ['info', '--format', '{{.ServerVersion}}'], { windowsHide: true, timeout: 10_000 }, (err) => r(!err)));
}
