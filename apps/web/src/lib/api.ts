import type { ApiErrorDto } from '@october/shared';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
  get fieldErrors(): Record<string, string> {
    if (!Array.isArray(this.details)) return {};
    return Object.fromEntries(
      (this.details as Array<{ path: string; message: string }>).map((d) => [d.path, d.message]),
    );
  }
}

let csrfToken = '';
export function setCsrfToken(t: string) {
  csrfToken = t;
}

let csrfLoad: Promise<void> | null = null;

/** After a full page load the token isn't in memory yet; fetch it once before the first mutation. */
function ensureCsrf(): Promise<void> {
  if (csrfToken) return Promise.resolve();
  csrfLoad ??= fetch('/api/auth/session', { credentials: 'same-origin' })
    .then(async (r) => {
      if (r.ok) setCsrfToken(((await r.json()) as { csrfToken: string }).csrfToken);
    })
    .catch(() => undefined)
    .finally(() => {
      csrfLoad = null;
    });
  return csrfLoad;
}

/** For callers that use fetch directly (e.g. streaming). */
export async function getCsrfToken(): Promise<string> {
  await ensureCsrf();
  return csrfToken;
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  if (method !== 'GET') await ensureCsrf();
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' && csrfToken ? { 'x-csrf-token': csrfToken } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(res.status, 'BAD_RESPONSE', res.ok ? 'Unexpected response from server' : `Server error (${res.status})`);
  }
  if (!res.ok) {
    const err = (data as ApiErrorDto | null)?.error;
    throw new ApiError(res.status, err?.code ?? 'UNKNOWN', err?.message ?? `Request failed (${res.status})`, err?.details);
  }
  if (data && typeof data === 'object' && 'csrfToken' in data) setCsrfToken(String((data as { csrfToken: string }).csrfToken));
  return data as T;
}

export const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:4000/ws';
