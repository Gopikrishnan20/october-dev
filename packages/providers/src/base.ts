import {
  estimateTokens,
  type AgentContext,
  type AgentEvent,
  type AgentMessage,
  type AgentProvider,
  type AgentResponse,
  type ModelInfo,
  type ProviderId,
  type StopReason,
  type ToolRequest,
  type UsageReport,
} from '@october/shared';
import { normalizeError, ProviderError } from './errors';

/** What a concrete adapter yields from one streaming attempt. */
export type RawEvent =
  | { type: 'text'; text: string }
  | { type: 'final'; toolRequests: ToolRequest[]; stopReason: StopReason; usage: UsageReport | null; model: string };

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('cancelled', 'Request cancelled', false));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ProviderError('cancelled', 'Request cancelled', false));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function estimateUsage(messages: AgentMessage[], output: string): UsageReport {
  return {
    inputTokens: messages.reduce((n, m) => n + estimateTokens(m.content), 0),
    outputTokens: estimateTokens(output),
    cachedInputTokens: null,
    reported: false,
  };
}

/**
 * Shared behaviour for all adapters: retries (only before any output has been
 * streamed, so callers never see duplicated text), cancellation with partial
 * usage, error normalization, and generate() built on stream().
 */
export abstract class BaseProvider implements AgentProvider {
  abstract readonly id: ProviderId;
  abstract readonly name: string;

  constructor(protected readonly retry: RetryPolicy = DEFAULT_RETRY) {}

  abstract validateCredentials(): Promise<boolean>;
  abstract listModels(): Promise<ModelInfo[]>;
  protected abstract streamOnce(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<RawEvent>;

  async *stream(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<AgentEvent> {
    const started = Date.now();
    let text = '';
    for (let attempt = 0; ; attempt++) {
      let emitted = false;
      try {
        for await (const ev of this.streamOnce(messages, ctx)) {
          if (ev.type === 'text') {
            if (!ev.text) continue;
            emitted = true;
            text += ev.text;
            yield { type: 'text_delta', text: ev.text };
            continue;
          }
          for (const request of ev.toolRequests) yield { type: 'tool_request', request };
          const response: AgentResponse = {
            text,
            toolRequests: ev.toolRequests,
            stopReason: ev.stopReason,
            usage: ev.usage ?? estimateUsage(messages, text),
            model: ev.model,
            durationMs: Date.now() - started,
          };
          yield { type: 'done', response };
          return;
        }
        throw new ProviderError('server', 'Stream ended without a final message', true);
      } catch (e) {
        const err = normalizeError(e, ctx.signal);
        if (err.kind === 'cancelled') {
          // Partial output may still be billed by the provider: report an estimate.
          yield {
            type: 'done',
            response: {
              text,
              toolRequests: [],
              stopReason: 'cancelled',
              usage: estimateUsage(messages, text),
              model: ctx.model,
              durationMs: Date.now() - started,
            },
          };
          return;
        }
        if (err.retryable && !emitted && attempt < this.retry.maxRetries) {
          const delay = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** attempt);
          try {
            await sleep(delay * (0.5 + Math.random() / 2), ctx.signal);
          } catch {
            yield { type: 'error', kind: 'cancelled', message: 'Request cancelled', retryable: false };
            return;
          }
          continue;
        }
        yield { type: 'error', kind: err.kind, message: err.message, retryable: err.retryable };
        return;
      }
    }
  }

  async generate(messages: AgentMessage[], ctx: AgentContext): Promise<AgentResponse> {
    for await (const ev of this.stream(messages, ctx)) {
      if (ev.type === 'done') return ev.response;
      if (ev.type === 'error') throw new ProviderError(ev.kind, ev.message, ev.retryable);
    }
    throw new ProviderError('server', 'No response', false);
  }
}
