import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const MAX_AGENT_MESSAGE_DEPTH = 4;
export const DEFAULT_TASK_MESSAGE_LIMIT = 50;

const text = (max = 8000) => z.string().min(1).max(max);

const payloads = {
  TASK_ASSIGNED: z.object({
    title: text(200),
    description: text(),
    acceptanceCriteria: z.array(text(500)).max(20).default([]),
  }),
  TASK_ACCEPTED: z.object({ plan: text().optional() }),
  TASK_COMPLETED: z.object({
    summary: text(),
    artifacts: z
      .array(z.object({ kind: z.enum(['code_change', 'context_entry', 'pull_request']), id: z.string() }))
      .max(50)
      .default([]),
  }),
  TASK_FAILED: z.object({ reason: text(2000), retryable: z.boolean() }),
  CONTEXT_REQUEST: z.object({ question: text(4000), scope: z.array(z.string().max(200)).max(20).optional() }),
  CONTEXT_RESPONSE: z.object({
    answer: text(),
    sources: z.array(z.object({ kind: z.string().max(40), ref: z.string().max(500) })).max(50).default([]),
  }),
  HELP_REQUEST: z.object({ problem: text(4000), attempted: z.array(text(1000)).max(20).default([]) }),
  REVIEW_REQUEST: z.object({
    subject: z.object({ kind: z.enum(['code_change', 'context_entry', 'task_result']), id: z.string().min(1) }),
    focus: text(2000).optional(),
  }),
  REVIEW_RESPONSE: z.object({
    verdict: z.enum(['approve', 'request_changes', 'comment']),
    comments: z
      .array(z.object({ path: z.string().max(500).optional(), line: z.number().int().positive().optional(), body: text(4000) }))
      .max(100)
      .default([]),
  }),
  CONFLICT_DETECTED: z.object({
    paths: z.array(z.string().max(500)).min(1).max(200),
    otherTaskId: z.string().min(1),
    detail: text(2000),
  }),
  EXECUTION_STATUS: z.object({
    phase: z.enum(['queued', 'starting', 'thinking', 'editing', 'testing', 'waiting', 'done', 'cancelled', 'error']),
    progress: z.number().min(0).max(1).optional(),
    message: text(1000).optional(),
  }),
} as const;

export type AgentMessageType = keyof typeof payloads;
export const AGENT_MESSAGE_TYPES = Object.keys(payloads) as AgentMessageType[];

/** Types that must reference an earlier message via `inReplyTo`. */
export const REPLY_TYPES: ReadonlySet<AgentMessageType> = new Set(['CONTEXT_RESPONSE', 'REVIEW_RESPONSE', 'TASK_ACCEPTED']);

const envelopeBase = {
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  senderAgentId: z.string().min(1),
  receiverAgentId: z.string().min(1).nullable().default(null),
  inReplyTo: z.string().min(1).nullable().default(null),
};

/** What an agent runtime submits. The router assigns id, depth, createdAt. */
export const AgentEnvelopeInput = z.discriminatedUnion('type', [
  z.object({ ...envelopeBase, type: z.literal('TASK_ASSIGNED'), payload: payloads.TASK_ASSIGNED }),
  z.object({ ...envelopeBase, type: z.literal('TASK_ACCEPTED'), payload: payloads.TASK_ACCEPTED }),
  z.object({ ...envelopeBase, type: z.literal('TASK_COMPLETED'), payload: payloads.TASK_COMPLETED }),
  z.object({ ...envelopeBase, type: z.literal('TASK_FAILED'), payload: payloads.TASK_FAILED }),
  z.object({ ...envelopeBase, type: z.literal('CONTEXT_REQUEST'), payload: payloads.CONTEXT_REQUEST }),
  z.object({ ...envelopeBase, type: z.literal('CONTEXT_RESPONSE'), payload: payloads.CONTEXT_RESPONSE }),
  z.object({ ...envelopeBase, type: z.literal('HELP_REQUEST'), payload: payloads.HELP_REQUEST }),
  z.object({ ...envelopeBase, type: z.literal('REVIEW_REQUEST'), payload: payloads.REVIEW_REQUEST }),
  z.object({ ...envelopeBase, type: z.literal('REVIEW_RESPONSE'), payload: payloads.REVIEW_RESPONSE }),
  z.object({ ...envelopeBase, type: z.literal('CONFLICT_DETECTED'), payload: payloads.CONFLICT_DETECTED }),
  z.object({ ...envelopeBase, type: z.literal('EXECUTION_STATUS'), payload: payloads.EXECUTION_STATUS }),
]);
export type AgentEnvelopeInput = z.infer<typeof AgentEnvelopeInput>;

export type AgentEnvelope = AgentEnvelopeInput & {
  id: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  depth: number;
  createdAt: string;
};

export type RouteRejection =
  | 'DEPTH_EXCEEDED'
  | 'MESSAGE_LIMIT_EXCEEDED'
  | 'TASK_CLOSED'
  | 'REPLY_REQUIRED'
  | 'SELF_ADDRESSED';

/**
 * Pure routing checks that need no I/O. Authorization (agent ownership, project
 * membership) is done by the router with DB access before calling this.
 */
export function checkEnvelope(
  env: AgentEnvelopeInput,
  ctx: { parentDepth: number | null; taskMessageCount: number; taskClosed: boolean; messageLimit?: number },
): { ok: true; depth: number } | { ok: false; reason: RouteRejection } {
  const depth = ctx.parentDepth === null ? 0 : ctx.parentDepth + 1;
  if (env.receiverAgentId !== null && env.receiverAgentId === env.senderAgentId) {
    return { ok: false, reason: 'SELF_ADDRESSED' };
  }
  if (REPLY_TYPES.has(env.type) && env.type !== 'TASK_ACCEPTED' && !env.inReplyTo) {
    return { ok: false, reason: 'REPLY_REQUIRED' };
  }
  if (ctx.taskClosed && !(env.type === 'EXECUTION_STATUS' && env.payload.phase === 'cancelled')) {
    return { ok: false, reason: 'TASK_CLOSED' };
  }
  if (depth > MAX_AGENT_MESSAGE_DEPTH) return { ok: false, reason: 'DEPTH_EXCEEDED' };
  if (ctx.taskMessageCount >= (ctx.messageLimit ?? DEFAULT_TASK_MESSAGE_LIMIT)) {
    return { ok: false, reason: 'MESSAGE_LIMIT_EXCEEDED' };
  }
  return { ok: true, depth };
}
