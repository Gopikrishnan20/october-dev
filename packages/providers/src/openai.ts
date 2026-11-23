import OpenAI from 'openai';
import type { AgentContext, AgentMessage, ModelInfo, StopReason, ToolRequest } from '@october/shared';
import { BaseProvider, type RawEvent, type RetryPolicy } from './base';
import { normalizeError } from './errors';
import { renderContent, splitSystem } from './prompt';

type Msg = OpenAI.Chat.ChatCompletionMessageParam;

export function toOpenAIMessages(messages: AgentMessage[]): Msg[] {
  const { system, rest } = splitSystem(messages);
  const out: Msg[] = system ? [{ role: 'system', content: system }] : [];
  for (const m of rest) {
    if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: renderContent(m) });
    else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolRequests?.length
          ? {
              tool_calls: m.toolRequests.map((t) => ({
                id: t.id,
                type: 'function' as const,
                function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
              })),
            }
          : {}),
      });
    } else out.push({ role: 'user', content: renderContent(m) });
  }
  return out;
}

/** The models endpoint lists every model type; keep only chat-capable text models. */
export function isChatModel(id: string): boolean {
  return /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|tts|transcribe|image|search|embedding|moderation|instruct)/.test(id);
}

const STOP: Record<string, StopReason> = { stop: 'end', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'end' };

function parseArgs(s: string): unknown {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return { _raw: s };
  }
}

export class OpenAIProvider extends BaseProvider {
  readonly id = 'openai' as const;
  readonly name = 'OpenAI GPT';

  constructor(private readonly client: OpenAI, retry?: RetryPolicy) {
    super(retry);
  }

  static fromApiKey(apiKey: string, retry?: RetryPolicy) {
    return new OpenAIProvider(new OpenAI({ apiKey, maxRetries: 0, timeout: 10 * 60_000 }), retry);
  }

  async validateCredentials(): Promise<boolean> {
    try {
      await this.client.models.list();
      return true;
    } catch (e) {
      const err = normalizeError(e);
      if (err.kind === 'auth') return false;
      throw err;
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = [];
      for await (const m of this.client.models.list()) {
        if (!isChatModel(m.id)) continue;
        out.push({
          id: m.id,
          displayName: m.id,
          contextWindow: null,
          capabilities: { toolCalling: true, streaming: true, reportsCachedTokens: true },
        });
      }
      return out.sort((a, b) => a.id.localeCompare(b.id));
    } catch (e) {
      throw normalizeError(e);
    }
  }

  protected async *streamOnce(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<RawEvent> {
    const stream = await this.client.chat.completions.create(
      {
        model: ctx.model,
        messages: toOpenAIMessages(messages),
        max_completion_tokens: ctx.maxOutputTokens,
        stream: true,
        stream_options: { include_usage: true },
        ...(ctx.tools?.length
          ? {
              tools: ctx.tools.map((t) => ({
                type: 'function' as const,
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
            }
          : {}),
      },
      { signal: ctx.signal },
    );
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finish: string | null = null;
    let usage: OpenAI.CompletionUsage | undefined;
    let model = ctx.model;
    for await (const chunk of stream) {
      model = chunk.model || model;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.delta.content) yield { type: 'text', text: choice.delta.content };
      for (const tc of choice.delta.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    const toolRequests: ToolRequest[] = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name, input: parseArgs(c.args) }));
    yield {
      type: 'final',
      toolRequests,
      stopReason: STOP[finish ?? ''] ?? 'end',
      usage: usage
        ? {
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
            cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? null,
            reported: true,
          }
        : null,
      model,
    };
  }
}
