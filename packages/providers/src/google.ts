import { GoogleGenAI, type Content, type GenerateContentResponseUsageMetadata, type Part } from '@google/genai';
import type { AgentContext, AgentMessage, ModelInfo, StopReason, ToolRequest } from '@october/shared';
import { BaseProvider, type RawEvent, type RetryPolicy } from './base';
import { normalizeError } from './errors';
import { mergeAdjacent, renderContent, splitSystem } from './prompt';

export function toGeminiContents(messages: AgentMessage[]): Content[] {
  const turns = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user',
        parts: [{ functionResponse: { id: m.toolCallId, name: m.toolName ?? 'tool', response: { output: renderContent(m) } } }] as Part[],
      };
    }
    if (m.role === 'assistant') {
      const parts: Part[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const t of m.toolRequests ?? []) {
        parts.push({ functionCall: { id: t.id, name: t.name, args: (t.input ?? {}) as Record<string, unknown> } });
      }
      return { role: 'model', parts };
    }
    return { role: 'user', parts: [{ text: renderContent(m) }] as Part[] };
  });
  return mergeAdjacent(turns);
}

const STOP: Record<string, StopReason> = { STOP: 'end', MAX_TOKENS: 'max_tokens' };

export class GoogleProvider extends BaseProvider {
  readonly id = 'google' as const;
  readonly name = 'Google Gemini';

  constructor(private readonly client: GoogleGenAI, retry?: RetryPolicy) {
    super(retry);
  }

  static fromApiKey(apiKey: string, retry?: RetryPolicy) {
    return new GoogleProvider(new GoogleGenAI({ apiKey }), retry);
  }

  async validateCredentials(): Promise<boolean> {
    try {
      await this.client.models.list({ config: { pageSize: 1 } });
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
      const pager = await this.client.models.list({ config: { pageSize: 100 } });
      for await (const m of pager) {
        if (!m.name || !m.supportedActions?.includes('generateContent')) continue;
        const id = m.name.replace(/^models\//, '');
        if (!id.startsWith('gemini')) continue;
        out.push({
          id,
          displayName: m.displayName ?? id,
          contextWindow: m.inputTokenLimit ?? null,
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
    const stream = await this.client.models.generateContentStream({
      model: ctx.model,
      contents: toGeminiContents(rest),
      config: {
        maxOutputTokens: ctx.maxOutputTokens,
        abortSignal: ctx.signal,
        ...(system ? { systemInstruction: system } : {}),
        ...(ctx.tools?.length
          ? {
              tools: [
                {
                  functionDeclarations: ctx.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parametersJsonSchema: t.inputSchema,
                  })),
                },
              ],
            }
          : {}),
      },
    });
    const toolRequests: ToolRequest[] = [];
    let usage: GenerateContentResponseUsageMetadata | undefined;
    let finish: string | undefined;
    let model = ctx.model;
    for await (const chunk of stream) {
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      if (chunk.modelVersion) model = chunk.modelVersion;
      const cand = chunk.candidates?.[0];
      if (cand?.finishReason) finish = cand.finishReason;
      for (const part of cand?.content?.parts ?? []) {
        // Skip internal reasoning parts; only surface answer text.
        if (part.text && !part.thought) yield { type: 'text', text: part.text };
        if (part.functionCall?.name) {
          toolRequests.push({
            id: part.functionCall.id ?? `call_${toolRequests.length}`,
            name: part.functionCall.name,
            input: part.functionCall.args ?? {},
          });
        }
      }
    }
    yield {
      type: 'final',
      toolRequests,
      stopReason: toolRequests.length ? 'tool_use' : (STOP[finish ?? ''] ?? 'end'),
      usage: usage
        ? {
            inputTokens: usage.promptTokenCount ?? 0,
            // Thinking tokens are billed as output.
            outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
            cachedInputTokens: usage.cachedContentTokenCount ?? null,
            reported: true,
          }
        : null,
      model,
    };
  }
}
