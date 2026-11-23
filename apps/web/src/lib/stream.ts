import type { ChatStreamEvent, ChatStreamInput } from '@october/shared';
import { ApiError, getCsrfToken } from './api';

/**
 * POSTs to the SSE endpoint and yields parsed events. Pre-stream failures
 * (permissions, budget, bad credential) arrive as normal JSON errors and throw ApiError.
 */
export async function* streamAgentConsole(
  projectId: string,
  input: Omit<ChatStreamInput, 'maxOutputTokens'> & { maxOutputTokens?: number },
  signal: AbortSignal,
): AsyncGenerator<ChatStreamEvent> {
  const csrf = await getCsrfToken();
  const res = await fetch(`/api/projects/${projectId}/agent-console/stream`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'text/event-stream' },
    body: JSON.stringify(input),
    signal,
  });
  if (!res.ok || !res.body) {
    let body: { error?: { code?: string; message?: string } } = {};
    try {
      body = await res.json();
    } catch {
      /* non-JSON error */
    }
    throw new ApiError(res.status, body.error?.code ?? 'UNKNOWN', body.error?.message ?? `Request failed (${res.status})`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = block.split('\n').find((l) => l.startsWith('data: '));
      if (line) yield JSON.parse(line.slice(6)) as ChatStreamEvent;
    }
  }
}
