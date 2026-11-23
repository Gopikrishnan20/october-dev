import { z } from 'zod';
import { ProviderIdSchema } from './ai-schemas';
import type { TaskState } from './tasks';

// ---------- agents ----------
export const AgentNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, 'Letters, numbers, spaces, dots, dashes and underscores');

export const CreateAgentInput = z.object({
  name: AgentNameSchema,
  credentialId: z.string().min(1),
  model: z.string().min(1).max(200),
  systemPrompt: z.string().max(8000).default(''),
  maxSteps: z.number().int().min(1).max(40).default(12),
});
export type CreateAgentInput = z.infer<typeof CreateAgentInput>;

export const UpdateAgentInput = z.object({
  model: z.string().min(1).max(200).optional(),
  credentialId: z.string().min(1).optional(),
  systemPrompt: z.string().max(8000).optional(),
  maxSteps: z.number().int().min(1).max(40).optional(),
  disabled: z.boolean().optional(),
});

/** Tools a person can run on their own machine (with their own subscription) as a local agent. */
export const LOCAL_TOOLS = ['claude-code', 'codex'] as const;
export type LocalTool = (typeof LOCAL_TOOLS)[number];
export const LOCAL_TOOL_NAMES: Record<LocalTool, string> = { 'claude-code': 'Claude Code', codex: 'Codex CLI' };

export const CreateLocalAgentInput = z.object({
  name: AgentNameSchema,
  tool: z.enum(LOCAL_TOOLS),
  /** Free-text label for whatever model the owner's plan runs, e.g. "Opus". Display only. */
  modelLabel: z.string().trim().min(1).max(80),
  systemPrompt: z.string().max(8000).default(''),
});
export type CreateLocalAgentInput = z.infer<typeof CreateLocalAgentInput>;

export interface AgentTokenDto {
  id: string;
  prefix: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

/** Returned once when a token is created; the raw token is never shown again. */
export interface CreatedAgentTokenDto {
  token: string;
  tokenInfo: AgentTokenDto;
  /** How to launch the October MCP server on the owner's machine. */
  mcp: { command: string; args: string[]; url: string };
}

export interface AgentDto {
  id: string;
  name: string;
  /** "api": October Dev calls the model with the owner's key. "local": the owner's own tool connects via MCP. */
  runtime: 'api' | 'local';
  localTool: LocalTool | null;
  /** Local agents: the owner's tool contacted October Dev in the last 2 minutes. */
  online: boolean;
  provider: z.infer<typeof ProviderIdSchema>;
  model: string;
  status: 'IDLE' | 'BUSY' | 'OFFLINE' | 'DISABLED';
  owner: { id: string; name: string };
  /** Only true for the agent's owner; credentials are never shared. */
  isMine: boolean;
  credentialLabel: string | null;
  systemPrompt: string;
  maxSteps: number;
  activeTaskId: string | null;
  createdAt: string;
}

// ---------- tasks ----------
export const CreateTaskInput = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(8000).default(''),
  assigneeAgentId: z.string().min(1).nullable().default(null),
  dependsOn: z.array(z.string().min(1)).max(20).default([]),
  requiresApproval: z.boolean().default(false),
  tokenBudget: z.number().int().min(1000).max(5_000_000).nullable().default(null),
  parentId: z.string().min(1).nullable().default(null),
  repositoryId: z.string().min(1).nullable().default(null),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

export const UpdateTaskInput = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(8000).optional(),
  assigneeAgentId: z.string().min(1).nullable().optional(),
  dependsOn: z.array(z.string().min(1)).max(20).optional(),
  requiresApproval: z.boolean().optional(),
  tokenBudget: z.number().int().min(1000).max(5_000_000).nullable().optional(),
  repositoryId: z.string().min(1).nullable().optional(),
});

export const ReviewTaskInput = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(4000).optional(),
});

export interface TaskDto {
  id: string;
  title: string;
  description: string;
  state: TaskState;
  assignee: { id: string; name: string; model: string } | null;
  dependsOn: string[];
  requiresApproval: boolean;
  parentId: string | null;
  repositoryId: string | null;
  tokenBudget: number | null;
  tokensUsed: number;
  summary: string | null;
  failureReason: string | null;
  reviewNote: string | null;
  attempt: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskEventDto {
  id: string;
  kind: string;
  message: string;
  agentName: string | null;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface AgentMessageDto {
  id: string;
  type: string;
  sender: string;
  receiver: string | null;
  depth: number;
  inReplyTo: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface TaskDetailDto {
  task: TaskDto;
  events: TaskEventDto[];
  messages: AgentMessageDto[];
}

// ---------- shared context ----------
export const CONTEXT_KINDS = ['DESCRIPTION', 'API_CONTRACT', 'DECISION', 'PROGRESS', 'TEST_RESULT', 'SUMMARY', 'NOTE'] as const;
export const ContextKindSchema = z.enum(CONTEXT_KINDS);
export type ContextKind = z.infer<typeof ContextKindSchema>;

export const ContextKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9._/-]*$/, 'Lowercase letters, numbers, dots, slashes and dashes');

export const UpsertContextInput = z.object({
  kind: ContextKindSchema,
  key: ContextKeySchema,
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(50_000),
});

export interface ContextEntryDto {
  id: string;
  kind: ContextKind;
  key: string;
  title: string;
  content: string;
  version: number;
  approved: boolean;
  author: { type: 'user' | 'agent'; name: string } | null;
  taskId: string | null;
  updatedAt: string;
}

// ---------- planning ----------
export const PlanInput = z.object({
  goal: z.string().trim().min(5).max(4000),
  plannerAgentId: z.string().min(1),
});

/** What a planner agent must return through its propose_plan tool. */
export const ProposedPlanSchema = z.object({
  tasks: z
    .array(
      z.object({
        ref: z.string().min(1).max(40),
        title: z.string().min(1).max(200),
        description: z.string().max(4000).default(''),
        suggestedAgent: z.string().max(60).optional(),
        dependsOn: z.array(z.string().max(40)).max(10).default([]),
      }),
    )
    .min(1)
    .max(15),
});
export type ProposedPlan = z.infer<typeof ProposedPlanSchema>;


