import type { AgentContext, AgentMessage, ModelInfo, ProviderId, ToolRequest } from '@october/shared';
import { BaseProvider, type RawEvent } from './base';
import { ProviderError } from './errors';

/**
 * DEVELOPMENT/TEST ONLY. A deterministic stand-in model so the whole pipeline
 * (streaming, tools, agent collaboration, usage) can be exercised locally without
 * contacting a provider. Enabled only when the server sets OCTOBER_DEV_FAKE_PROVIDER=1
 * (rejected in production), and only for keys starting with "fake-".
 *
 * Behaviour:
 * - plain chat: echoes the last user message back word by word
 * - working a task: publishes a NOTE context entry, then calls complete_task
 * - answering another agent: replies "Echo answer: …"
 * - planning: splits the goal on commas / "and" into tasks; the last depends on the others
 */
export class DevEchoProvider extends BaseProvider {
  readonly name = 'Development echo';
  constructor(
    readonly id: ProviderId,
    private readonly apiKey: string,
    private readonly delayMs = 40,
  ) {
    super();
  }

  async validateCredentials() {
    return this.apiKey !== 'fake-invalid';
  }

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: 'dev-echo', displayName: 'Dev echo (no provider call)', contextWindow: null, capabilities: { toolCalling: true, streaming: true, reportsCachedTokens: false } }];
  }

  protected async *streamOnce(messages: AgentMessage[], ctx: AgentContext): AsyncGenerator<RawEvent> {
    if (ctx.model !== 'dev-echo') throw new ProviderError('not_found', `Unknown model ${ctx.model}`, false, 404);
    const tools = new Set((ctx.tools ?? []).map((t) => t.name));
    const step = messages.filter((m) => m.role === 'assistant').length + 1;
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    let text = '';
    let calls: ToolRequest[] = [];

    if (tools.has('propose_plan')) {
      const goal = lastUser.split('Goal:\n').pop()?.trim() ?? lastUser;
      const agents = [...lastUser.matchAll(/^- (.+?) \(/gm)].map((m) => m[1]!);
      const parts = goal
        .replace(/^build\s+/i, '')
        .split(/,|;|\band\b|\bwith\b/i)
        .map((s) => s.trim().replace(/\.$/, ''))
        .filter((s) => s.length > 2)
        .slice(0, 6);
      const items = (parts.length ? parts : [goal]).map((p, i) => ({
        ref: `t${i + 1}`,
        title: p.charAt(0).toUpperCase() + p.slice(1),
        description: `Dev echo plan item for: ${p}`,
        ...(agents.length ? { suggestedAgent: agents[i % agents.length] } : {}),
        dependsOn: [] as string[],
      }));
      if (items.length >= 3) items[items.length - 1]!.dependsOn = items.slice(0, -1).map((t) => t.ref);
      text = `Dev echo plan with ${items.length} tasks.`;
      calls = [{ id: 'plan_1', name: 'propose_plan', input: { tasks: items } }];
    } else if (tools.has('complete_task')) {
      const title = messages.find((m) => m.content.startsWith('# Your task: '))?.content.split('\n')[0]!.slice('# Your task: '.length) ?? 'task';
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
      if (step === 1 && tools.has('write_file')) {
        // Repository task: make a small, reviewable change on the agent's branch.
        text = `Writing notes for "${title}" in the repository.`;
        calls = [{ id: `write_${step}`, name: 'write_file', input: { path: `october-notes/${slug}.md`, content: `# ${title}\n\nDev echo output. No real model was called.\n` } }];
      } else if (step === 1) {
        text = `Working on "${title}".`;
        calls = [{ id: `pub_${step}`, name: 'publish_context', input: { kind: 'NOTE', key: `notes/${slug}`, title: `Notes: ${title}`, content: `Dev echo notes for "${title}". No real model was called.` } }];
      } else {
        text = 'Done.';
        const wrote = tools.has('write_file') ? `wrote october-notes/${slug}.md` : `published notes/${slug}`;
        calls = [{ id: `done_${step}`, name: 'complete_task', input: { summary: `Dev echo completed "${title}" and ${wrote}.` } }];
      }
    } else if (tools.has('read_context')) {
      const q = lastUser.split('\n').slice(1).join(' ').trim() || lastUser;
      text = `${/VERDICT/.test(messages[0]?.content ?? '') ? 'VERDICT: comment\n' : ''}Echo answer: ${q}`;
    } else {
      text = `Echo: ${lastUser}`;
    }

    for (const w of text.split(/(\s+)/)) {
      if (ctx.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      yield { type: 'text', text: w };
    }
    const input = messages.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
    yield {
      type: 'final',
      toolRequests: calls,
      stopReason: calls.length ? 'tool_use' : 'end',
      usage: { inputTokens: input, outputTokens: Math.ceil(text.length / 4) + calls.length * 20, cachedInputTokens: null, reported: true },
      model: 'dev-echo',
    };
  }
}
