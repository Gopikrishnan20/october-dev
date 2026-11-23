import { z } from 'zod';
import type { ToolDefinition } from '@october/shared';
import { ContextKeySchema, ProposedPlanSchema, RepoPathSchema } from '@october/shared';

/** Context kinds agents may write. DESCRIPTION is reserved for humans. */
export const AGENT_WRITABLE_KINDS = ['API_CONTRACT', 'DECISION', 'NOTE', 'PROGRESS', 'TEST_RESULT'] as const;

export const ToolInputs = {
  read_context: z.object({ key: z.string().max(80).optional() }),
  publish_context: z.object({
    kind: z.enum(AGENT_WRITABLE_KINDS),
    key: ContextKeySchema,
    title: z.string().min(1).max(200),
    content: z.string().min(1).max(30_000),
  }),
  list_agents: z.object({}).passthrough(),
  message_agent: z.object({
    agent: z.string().min(1).max(60),
    type: z.enum(['CONTEXT_REQUEST', 'HELP_REQUEST', 'REVIEW_REQUEST']),
    message: z.string().min(1).max(4000),
    contextKey: z.string().max(80).optional(),
  }),
  complete_task: z.object({ summary: z.string().min(1).max(8000) }),
  fail_task: z.object({ reason: z.string().min(1).max(2000) }),
  propose_plan: ProposedPlanSchema,
  list_files: z.object({ path: RepoPathSchema.optional() }),
  read_file: z.object({ path: RepoPathSchema }),
  write_file: z.object({ path: RepoPathSchema, content: z.string().max(512 * 1024) }),
  delete_file: z.object({ path: RepoPathSchema }),
  run_tests: z.object({}).passthrough(),
} as const;

export type ToolName = keyof typeof ToolInputs;

const def = (name: ToolName, description: string, inputSchema: Record<string, unknown>): ToolDefinition => ({ name, description, inputSchema });

const READ_CONTEXT = def('read_context', 'Read shared project context. Without a key, lists all entries; with a key, returns that entry in full.', {
  type: 'object',
  properties: { key: { type: 'string', description: 'Entry key, e.g. "auth/api"' } },
});

/** Tools for an agent working on its own task. */
export const TASK_TOOLS: ToolDefinition[] = [
  READ_CONTEXT,
  def('publish_context', 'Publish or update a shared context entry other agents can read (API contracts, decisions, notes, progress, test results). Entries you publish are reviewed by humans.', {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...AGENT_WRITABLE_KINDS] },
      key: { type: 'string', description: 'Stable lowercase key such as "auth/api" or "decisions/db"' },
      title: { type: 'string' },
      content: { type: 'string', description: 'Full content (markdown). For API contracts list every endpoint, request and response.' },
    },
    required: ['kind', 'key', 'title', 'content'],
  }),
  def('list_agents', 'List the other agents in this project and what they are working on.', { type: 'object', properties: {} }),
  def('message_agent', "Send a structured message to another agent and get its reply. Use CONTEXT_REQUEST for questions, HELP_REQUEST when stuck, REVIEW_REQUEST to have it review a context entry you published (pass contextKey).", {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'The other agent’s name' },
      type: { type: 'string', enum: ['CONTEXT_REQUEST', 'HELP_REQUEST', 'REVIEW_REQUEST'] },
      message: { type: 'string' },
      contextKey: { type: 'string', description: 'For REVIEW_REQUEST: key of the entry to review' },
    },
    required: ['agent', 'type', 'message'],
  }),
  def('complete_task', 'Finish the task. Summarize what you produced and which context keys you published.', {
    type: 'object',
    properties: { summary: { type: 'string' } },
    required: ['summary'],
  }),
  def('fail_task', 'Stop because the task cannot be completed. Explain why.', {
    type: 'object',
    properties: { reason: { type: 'string' } },
    required: ['reason'],
  }),
];

/** Extra tools when the task is linked to a repository (all confined to the task's own worktree). */
export const CODE_TOOLS: ToolDefinition[] = [
  def('list_files', 'List files and directories in your branch. Omit path for the repository root.', {
    type: 'object',
    properties: { path: { type: 'string', description: 'Directory, e.g. "src/routes"' } },
  }),
  def('read_file', 'Read a file from your branch.', { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  def('write_file', 'Create or overwrite a file in your branch with its full new content.', {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
  }),
  def('delete_file', 'Delete a file from your branch.', { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  def('run_tests', "Run the repository's configured test command in an isolated sandbox and get the result.", { type: 'object', properties: {} }),
];

/** Tools for an agent answering another agent's message (no further messaging, so replies can't chain). */
export const RESPONDER_TOOLS: ToolDefinition[] = [READ_CONTEXT];

export const PLANNER_TOOLS: ToolDefinition[] = [
  def('propose_plan', 'Propose the breakdown of the goal into tasks with dependencies.', {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: 'Short id like "t1", used in dependsOn' },
            title: { type: 'string' },
            description: { type: 'string', description: 'What to build and the acceptance criteria' },
            suggestedAgent: { type: 'string', description: 'Name of the best-suited agent, if any' },
            dependsOn: { type: 'array', items: { type: 'string' }, description: 'refs of tasks that must finish first' },
          },
          required: ['ref', 'title'],
        },
      },
    },
    required: ['tasks'],
  }),
];
