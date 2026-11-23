import Anthropic from '@anthropic-ai/sdk';
import type { AgentContext, AgentMessage, ModelInfo, StopReason, ToolRequest } from '@october/shared';
import { BaseProvider, type RawEvent, type RetryPolicy } from './base';
import { normalizeError } from './errors';
import { mergeAdjacent, renderContent, splitSystem } from './prompt';

type Block = Anthropic.ContentBlockParam;

export function toAnthropicMessages(messages: AgentMessage[]): Anthropic.MessageParam[] {
  const turns = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user' as const,
        parts: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: renderContent(m) } satisfies Block] as Block[],
      };
    }
    if (m.role === 'assistant') {
      const parts: Block[] = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const t of m.toolRequests ?? []) parts.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input ?? {} });
      return { role: 'assistant' as const, parts };
    }
    return { role: 'user' as const, parts: [{ type: 'text', text: renderContent(m) }] as Block[] };
  });
  return mergeAdjacent(turns).map((t) => ({ role: t.role, content: t.parts }));
}

const STOP: Record<string, StopReason> = { end_turn: 'end', stop_sequence: 'end', max_tokens: 'max_tokens', tool_use: 'tool_use' };

export class AnthropicProvider extends BaseProvider {
  readonly id = 'anthropic' as const;
  readonly name = 'Anthropic Claude';

  constructor(private readonly client: Anthropic, retry?: RetryPolicy) {
    super(retry);
  }

  static fromApiKey(apiKey: string, retry?: RetryPolicy) {
    // SDK retries are disabled: BaseProvider owns the retry policy so it's uniform across providers.
    return new AnthropicProvider(new Anthropic({ apiKey, maxRetries: 0, timeout: 10 * 60_000 }), retry);
  }

  async validateCredentials(): Promise<boolean> {
    try {
      await this.client.models.list({ limit: 1 });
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
      for await (const m of this.client.models.list({ limit: 100 })) {
        out.push({
          id: m.id,
          displayName: m.display_name,
          contextWindow: null,
          capabilities: { toolCalling: true, streaming: true, reportsCachedTokens: true },
        });
      }
      return out;
    } catch (e) {
      throw normalizeError(e);
    }
  }

  protected async *streamOnce(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<RawEvent> {
    const { system, rest } = splitSystem(messages);
    const stream = this.client.messages.stream(
      {
        model: ctx.model,
        max_tokens: ctx.maxOutputTokens,
        ...(system ? { system } : {}),
        messages: toAnthropicMessages(rest),
        ...(ctx.tools?.length
          ? {
              tools: ctx.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
              })),
            }
          : {}),
      },
      { signal: ctx.signal },
    );
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield { type: 'text', text: ev.delta.text };
    }
    const msg = await stream.finalMessage();
    const toolRequests: ToolRequest[] = msg.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, input: b.input }));
    const cacheRead = msg.usage.cache_read_input_tokens ?? 0;
    const cacheWrite = msg.usage.cache_creation_input_tokens ?? 0;
    yield {
      type: 'final',
      toolRequests,
      stopReason: STOP[msg.stop_reason ?? ''] ?? 'end',
      // Anthropic's input_tokens excludes cache reads/writes; report the total.
      usage: {
        inputTokens: msg.usage.input_tokens + cacheRead + cacheWrite,
        outputTokens: msg.usage.output_tokens,
        cachedInputTokens: cacheRead,
        reported: true,
      },
      model: msg.model,
    };
  }
}
