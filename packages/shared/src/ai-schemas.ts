import { z } from 'zod';
import { PROVIDER_IDS } from './agents';

export const ProviderIdSchema = z.enum(PROVIDER_IDS);

// ---------- credentials (BYOK) ----------
export const CreateCredentialInput = z.object({
  provider: ProviderIdSchema,
  label: z.string().trim().min(1).max(60),
  apiKey: z.string().trim().min(8).max(500),
  /** Check the key against the provider (a free model-list call) before saving. */
  validate: z.boolean().default(true),
});
export type CreateCredentialInput = z.infer<typeof CreateCredentialInput>;

export const CredentialDto = z.object({
  id: z.string(),
  provider: ProviderIdSchema,
  label: z.string(),
  /** Masked, e.g. "sk-…abcd". The raw key is never returned. */
  hint: z.string(),
  lastValidatedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type CredentialDto = z.infer<typeof CredentialDto>;

export const ModelInfoDto = z.object({
  id: z.string(),
  displayName: z.string(),
  contextWindow: z.number().nullable(),
  capabilities: z.object({ toolCalling: z.boolean(), streaming: z.boolean(), reportsCachedTokens: z.boolean() }),
  priced: z.boolean(),
});
export type ModelInfoDto = z.infer<typeof ModelInfoDto>;

// ---------- agent console (streaming) ----------
export const ChatMessageInput = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(100_000),
});

export const ChatStreamInput = z.object({
  credentialId: z.string().min(1),
  model: z.string().min(1).max(200),
  system: z.string().max(20_000).optional(),
  messages: z.array(ChatMessageInput).min(1).max(200),
  maxOutputTokens: z.number().int().min(1).max(32_000).default(2048),
});
export type ChatStreamInput = z.infer<typeof ChatStreamInput>;

/** Server-sent events emitted by POST /projects/:id/agent-console/stream. */
export type ChatStreamEvent =
  | { type: 'start'; requestId: string }
  | { type: 'text'; text: string }
  | {
      type: 'done';
      stopReason: string;
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number | null; reported: boolean };
      costMicros: number | null;
      durationMs: number;
    }
  | { type: 'error'; code: string; message: string };

// ---------- budgets ----------
export const UpdateBudgetInput = z.object({
  /** Whole-project monthly cap in USD; null removes the cap. */
  monthlyCostLimitUsd: z.number().min(0).max(1_000_000).nullable(),
  perUserMonthlyCostLimitUsd: z.number().min(0).max(1_000_000).nullable(),
});
export type UpdateBudgetInput = z.infer<typeof UpdateBudgetInput>;

export const BudgetDto = z.object({
  monthlyCostLimitUsd: z.number().nullable(),
  perUserMonthlyCostLimitUsd: z.number().nullable(),
  sharedCreditsEnabled: z.boolean(),
  monthToDateUsd: z.number(),
  myMonthToDateUsd: z.number(),
});
export type BudgetDto = z.infer<typeof BudgetDto>;

// ---------- usage dashboard ----------
export interface UsageBucket {
  key: string;
  label: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface UsageSummaryDto {
  since: string;
  totals: Omit<UsageBucket, 'key' | 'label'> & { unpricedRequests: number };
  byUser: UsageBucket[];
  byModel: UsageBucket[];
  daily: Array<{ date: string; inputTokens: number; outputTokens: number; costUsd: number }>;
  recent: Array<{
    id: string;
    user: string | null;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number | null;
    costUsd: number;
    priced: boolean;
    reported: boolean;
    durationMs: number;
    createdAt: string;
  }>;
}
