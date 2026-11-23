import type { ProviderErrorKind } from '@october/shared';

export class ProviderError extends Error {
  constructor(
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly retryable: boolean,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]+)/g;

/** Provider error text can echo request data; strip anything key-shaped and cap the length. */
export function redact(message: string): string {
  return message.replace(SECRET_PATTERN, '[redacted]').slice(0, 500);
}

function prop(e: unknown, key: string): unknown {
  return typeof e === 'object' && e !== null ? (e as Record<string, unknown>)[key] : undefined;
}

/** Maps SDK-specific errors (Anthropic, OpenAI, Google) onto one taxonomy. */
export function normalizeError(e: unknown, signal?: AbortSignal): ProviderError {
  if (e instanceof ProviderError) return e;
  const name = String(prop(e, 'name') ?? '');
  const raw = e instanceof Error ? e.message : String(e);
  const message = redact(raw || 'Provider request failed');

  if (signal?.aborted || name === 'AbortError' || name.includes('UserAbort')) {
    return new ProviderError('cancelled', 'Request cancelled', false);
  }
  const status = typeof prop(e, 'status') === 'number' ? (prop(e, 'status') as number) : undefined;
  if (status !== undefined) {
    if (status === 401 || status === 403) return new ProviderError('auth', message, false, status);
    // Gemini reports a bad key as 400 INVALID_ARGUMENT.
    if (status === 400 && /api key/i.test(raw)) return new ProviderError('auth', message, false, status);
    if (status === 404) return new ProviderError('not_found', message, false, status);
    if (status === 429) return new ProviderError('rate_limit', message, true, status);
    if (status === 408 || status === 409) return new ProviderError('server', message, true, status);
    if (status >= 500) return new ProviderError('server', message, true, status);
    if (status >= 400) return new ProviderError('invalid_request', message, false, status);
  }
  if (name.includes('Connection') || name.includes('Timeout') || /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket/i.test(raw)) {
    return new ProviderError('network', message, true);
  }
  return new ProviderError('unknown', message, false);
}
