/**
 * Provider-independent agent interface. Implemented by @october/providers
 * (Anthropic / OpenAI / Google adapters). Types only — no SDK imports here so the
 * web app can share them.
 */

export const PROVIDER_IDS = ['anthropic', 'openai', 'google'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  anthropic: 'Anthropic Claude',
  openai: 'OpenAI GPT',
  google: 'Google Gemini',
};

export interface ModelInfo {
  id: string;
  displayName: string;
  /** null when the provider's list endpoint doesn't report it. */
  contextWindow: number | null;
  capabilities: {
    toolCalling: boolean;
    streaming: boolean;
    reportsCachedTokens: boolean;
  };
}

export type AgentRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: AgentRole;
  content: string;
  /**
   * Untrusted content (repository files, other agents' output, tool results) is
   * fenced and labelled as data when rendered into a prompt. System messages are
   * always trusted.
   */
  trusted: boolean;
  /** Assistant messages: tool calls the model made in that turn. */
  toolRequests?: ToolRequest[];
  /** Tool messages: which call this answers. */
  toolCallId?: string;
  toolName?: string;
}

export interface AgentContext {
  projectId: string;
  taskId: string | null;
  agentId: string | null;
  userId: string;
  model: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
  tools?: ToolDefinition[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the input. */
  inputSchema: Record<string, unknown>;
}

export interface ToolRequest {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResult {
  id: string;
  ok: boolean;
  output: string;
}

export interface UsageReport {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache; null if not reported. */
  cachedInputTokens: number | null;
  /** True when the provider reported the numbers; false when we estimated them. */
  reported: boolean;
}

export type StopReason = 'end' | 'max_tokens' | 'tool_use' | 'cancelled' | 'error';

export interface AgentResponse {
  text: string;
  toolRequests: ToolRequest[];
  stopReason: StopReason;
  usage: UsageReport;
  model: string;
  durationMs: number;
}

export type ProviderErrorKind = 'auth' | 'rate_limit' | 'invalid_request' | 'not_found' | 'server' | 'network' | 'cancelled' | 'unknown';

export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_request'; request: ToolRequest }
  | { type: 'done'; response: AgentResponse }
  | { type: 'error'; kind: ProviderErrorKind; message: string; retryable: boolean };

export interface AgentProvider {
  id: ProviderId;
  name: string;
  validateCredentials(): Promise<boolean>;
  listModels(): Promise<ModelInfo[]>;
  generate(messages: AgentMessage[], context: AgentContext): Promise<AgentResponse>;
  /** Always ends with exactly one `done` or `error` event. */
  stream(messages: AgentMessage[], context: AgentContext): AsyncIterable<AgentEvent>;
  executeTools?(requests: ToolRequest[], context: AgentContext): Promise<ToolResult[]>;
}
