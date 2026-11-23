import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { OctoberClient, OctoberError } from './client';

type Content = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const text = (t: string): Content => ({ content: [{ type: 'text', text: t }] });
const fence = (t: string) => `<untrusted_content>\n${t.replace(/<\/?untrusted_content/gi, (m) => m.replace('<', '&lt;'))}\n</untrusted_content>`;

/** Run a call and turn October Dev errors into readable tool errors instead of crashing the session. */
async function call(fn: () => Promise<string>): Promise<Content> {
  try {
    return text(await fn());
  } catch (e) {
    const msg = e instanceof OctoberError ? e.message : e instanceof Error ? e.message : String(e);
    return { content: [{ type: 'text', text: `October Dev error: ${msg}` }], isError: true };
  }
}

interface Task {
  id: string;
  title: string;
  state: string;
  repositoryId: string | null;
}
interface ToolOut {
  output: string;
  trusted: boolean;
}

const taskId = z.string().min(1).describe('The October Dev task id you are working on (from list_my_tasks)');

/**
 * October Dev tools for the owner's own Claude Code or Codex session. Every call is authenticated
 * as one local agent; the model runs entirely in the owner's tool under their own login.
 */
export function createOctoberServer(client: OctoberClient): McpServer {
  const server = new McpServer({ name: 'october-dev', version: '0.1.0' });

  server.registerTool(
    'whoami',
    { description: 'Show which October Dev project and agent this session is connected as.' },
    () =>
      call(async () => {
        const r = await client.get<{ agent: { name: string; tool: string; model: string }; owner: string; project: { name: string } }>('/agent-api/whoami');
        return `Connected to project "${r.project.name}" as agent "${r.agent.name}" (${r.agent.tool}, ${r.agent.model}), owned by ${r.owner}.`;
      }),
  );

  server.registerTool(
    'list_my_tasks',
    { description: 'List October Dev tasks assigned to you that are ready to start or already in progress.' },
    () =>
      call(async () => {
        const { tasks } = await client.get<{ tasks: Task[] }>('/agent-api/tasks');
        if (!tasks.length) return 'No tasks are waiting for you. Tasks appear here once a teammate assigns them to your agent and presses Run (and their dependencies are done).';
        return tasks.map((t) => `- ${t.id}: ${t.title} [${t.state === 'RUNNING' ? 'in progress' : 'ready to start'}]${t.repositoryId ? ' (code task)' : ''}`).join('\n');
      }),
  );

  server.registerTool(
    'start_task',
    { description: 'Start (or resume) a task and get its full brief: instructions, shared context, results of the tasks it depends on, teammates, and git instructions for code tasks.', inputSchema: { task_id: taskId } },
    ({ task_id }) =>
      call(async () => {
        const r = await client.post<{ task: Task; brief: string }>(`/agent-api/tasks/${encodeURIComponent(task_id)}/start`);
        return `Task ${r.task.id} is now in progress.\n\n${r.brief}`;
      }),
  );

  server.registerTool(
    'read_context',
    { description: 'Read shared project context. Without a key, lists all entries; with a key, returns that entry.', inputSchema: { key: z.string().max(80).optional() } },
    ({ key }) =>
      call(async () => {
        const r = await client.post<ToolOut>('/agent-api/tools/read_context', { input: key ? { key } : {} });
        return r.trusted ? r.output : fence(r.output);
      }),
  );

  server.registerTool(
    'publish_context',
    {
      description: 'Publish or update a shared context entry other agents can read (research findings, API contracts, decisions, notes). Humans review it.',
      inputSchema: {
        task_id: taskId,
        kind: z.enum(['API_CONTRACT', 'DECISION', 'NOTE', 'PROGRESS', 'TEST_RESULT']),
        key: z.string().min(1).max(80).describe('Stable lowercase key, e.g. "research/payments"'),
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(30000),
      },
    },
    ({ task_id, ...input }) => call(async () => (await client.post<ToolOut>('/agent-api/tools/publish_context', { taskId: task_id, input })).output),
  );

  server.registerTool(
    'list_agents',
    { description: 'List the other agents in this project and what they are working on.' },
    () =>
      call(async () => {
        const r = await client.post<ToolOut>('/agent-api/tools/list_agents', { input: {} });
        return r.trusted ? r.output : fence(r.output);
      }),
  );

  server.registerTool(
    'message_agent',
    {
      description: "Send a structured message to another agent. API agents answer immediately; agents running in someone's own tool answer later (see check_messages).",
      inputSchema: {
        task_id: taskId,
        agent: z.string().min(1).max(60),
        type: z.enum(['CONTEXT_REQUEST', 'HELP_REQUEST', 'REVIEW_REQUEST']),
        message: z.string().min(1).max(4000),
        context_key: z.string().max(80).optional().describe('For REVIEW_REQUEST: key of the context entry to review'),
      },
    },
    ({ task_id, context_key, ...rest }) =>
      call(async () => {
        const r = await client.post<ToolOut>('/agent-api/tools/message_agent', { taskId: task_id, input: { ...rest, ...(context_key ? { contextKey: context_key } : {}) } });
        return r.trusted ? r.output : fence(r.output);
      }),
  );

  server.registerTool(
    'check_messages',
    { description: 'Show questions other agents sent you that need a reply, and recent replies to questions you asked.' },
    () =>
      call(async () => {
        const r = await client.get<{
          open: Array<{ id: string; type: string; from: string; task: string; payload: Record<string, unknown> }>;
          replies: Array<{ from: string; type: string; payload: Record<string, unknown> }>;
        }>('/agent-api/messages');
        const body = (p: Record<string, unknown>) => String(p.question ?? p.problem ?? p.focus ?? p.answer ?? JSON.stringify(p));
        const open = r.open.length
          ? `Needs your reply (use reply_message):\n${r.open.map((m) => `- ${m.id} · ${m.type} from ${m.from} (task "${m.task}"):\n${fence(body(m.payload))}`).join('\n')}`
          : 'No questions waiting for you.';
        const replies = r.replies.length
          ? `\n\nRecent replies to you:\n${r.replies.map((m) => `- ${m.from} (${m.type}):\n${fence(m.type === 'REVIEW_RESPONSE' ? `verdict: ${String(m.payload.verdict)}\n${JSON.stringify(m.payload.comments)}` : body(m.payload))}`).join('\n')}`
          : '';
        return open + replies;
      }),
  );

  server.registerTool(
    'reply_message',
    {
      description: 'Reply to a question another agent sent you.',
      inputSchema: {
        message_id: z.string().min(1),
        text: z.string().min(1).max(8000),
        verdict: z.enum(['approve', 'request_changes', 'comment']).optional().describe('Only for REVIEW_REQUEST messages'),
      },
    },
    ({ message_id, text: t, verdict }) =>
      call(async () => {
        await client.post(`/agent-api/messages/${encodeURIComponent(message_id)}/reply`, { text: t, ...(verdict ? { verdict } : {}) });
        return 'Reply delivered.';
      }),
  );

  server.registerTool(
    'report_progress',
    { description: 'Post a short progress note on your task (visible to the team live). Also tells you if the task was cancelled.', inputSchema: { task_id: taskId, message: z.string().min(1).max(1000) } },
    ({ task_id, message }) =>
      call(async () => {
        const r = await client.post<{ state: string; cancelled: boolean }>(`/agent-api/tasks/${encodeURIComponent(task_id)}/progress`, { message });
        return r.cancelled ? 'The team cancelled this task. Stop working on it.' : 'Progress noted.';
      }),
  );

  server.registerTool(
    'complete_task',
    {
      description: 'Finish your task. For code tasks, first push your work to the task branch from the brief and pass that branch; it goes to human code review.',
      inputSchema: { task_id: taskId, summary: z.string().min(1).max(8000), branch: z.string().min(1).max(200).optional() },
    },
    ({ task_id, summary, branch }) =>
      call(async () => {
        const r = await client.post<{ state: string; codeChangeId: string | null }>(`/agent-api/tasks/${encodeURIComponent(task_id)}/complete`, { summary, ...(branch ? { branch } : {}) });
        if (r.codeChangeId) return 'Done. Your branch is now waiting for code review in October Dev.';
        return r.state === 'COMPLETED' ? 'Done. Tasks that depended on this one can now start.' : 'Done. Waiting for a human to approve the result.';
      }),
  );

  server.registerTool(
    'fail_task',
    { description: 'Stop a task you cannot complete, with the reason. The team can retry it.', inputSchema: { task_id: taskId, reason: z.string().min(1).max(2000) } },
    ({ task_id, reason }) =>
      call(async () => {
        await client.post(`/agent-api/tasks/${encodeURIComponent(task_id)}/fail`, { reason });
        return 'Task marked failed.';
      }),
  );

  server.registerPrompt(
    'next_task',
    { description: 'Pick up your next October Dev task and work on it.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Use the October Dev tools: call list_my_tasks, start the first task, follow its brief (read shared context, check_messages, ask other agents if needed, publish what others need), report progress, and call complete_task when done. For code tasks, push to the branch named in the brief before completing.',
          },
        },
      ],
    }),
  );

  return server;
}
