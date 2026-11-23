import type { Agent, AgentCredential, Project, Task } from '@prisma/client';
import type { AgentMessage, AgentProvider, ToolDefinition, ToolRequest } from '@october/shared';
import { ProviderError } from '@october/providers';
import { HttpError } from '../lib/errors';
import { openApiKey } from '../ai/credentials';
import { assertWithinBudget, recordUsage } from '../ai/runtime';
import { logTaskEvent, notify, type EngineDeps } from './deps';
import { buildTaskMessages } from './context';
import { MessageRouter, SYSTEM_SENDER } from './router';
import { Orchestrator, STALE_HEARTBEAT_MS } from './orchestrator';
import { AGENT_WRITABLE_KINDS, CODE_TOOLS, RESPONDER_TOOLS, TASK_TOOLS, ToolInputs } from './tools';
import type { CodeService } from '../code/service';
import { GitError } from '../code/git';
import { agentTasks, serverErrors } from '../lib/metrics';

type AgentWithCred = Agent & { credential: AgentCredential | null };
type Outcome = { kind: 'completed'; summary: string; note?: string } | { kind: 'failed'; reason: string } | { kind: 'stopped' };
interface ToolOutcome {
  output: string;
  /** Tool output containing other agents' or repository text is untrusted. */
  trusted: boolean;
  terminal?: Outcome;
}

const MAX_OUTPUT_TOKENS = 4096;
const RESPONDER_MAX_STEPS = 3;

export class AgentRunner {
  constructor(
    private readonly deps: EngineDeps,
    private readonly orchestrator: Orchestrator,
    private readonly router: MessageRouter,
    private readonly code: CodeService,
  ) {}

  /** Queue handler. Idempotent: only the worker that claims the task runs it. */
  async run(taskId: string): Promise<void> {
    const { prisma } = this.deps;
    // Local agents run in their owner's own tool; the owner picks the task up via MCP.
    const pre = await prisma.task.findUnique({ where: { id: taskId }, include: { assigneeAgent: { select: { id: true, name: true, runtime: true, localTool: true } } } });
    if (pre?.assigneeAgent?.runtime === 'local') {
      if (pre.state === 'ASSIGNED') {
        const tool = pre.assigneeAgent.localTool === 'codex' ? 'Codex' : 'Claude Code';
        await logTaskEvent(this.deps, pre, 'note', `Waiting for ${pre.assigneeAgent.name}'s owner to pick this up in ${tool}`, {}, pre.assigneeAgent.id);
      }
      return;
    }
    const stale = new Date(Date.now() - STALE_HEARTBEAT_MS);
    const claimed = await prisma.task.updateMany({
      where: { id: taskId, OR: [{ state: 'ASSIGNED' }, { state: 'RUNNING', heartbeatAt: { lt: stale } }] },
      data: { state: 'RUNNING', startedAt: new Date(), heartbeatAt: new Date() },
    });
    if (claimed.count !== 1) return;

    const task = await prisma.task.findUniqueOrThrow({
      where: { id: taskId },
      include: { assigneeAgent: { include: { credential: true } }, project: true },
    });
    const agent = task.assigneeAgent;
    await logTaskEvent(this.deps, task, 'state_changed', `RUNNING (attempt ${task.attempt})`, { to: 'RUNNING' }, agent?.id ?? null);

    if (!agent?.credential) return this.finish(task, null, { kind: 'failed', reason: 'The assigned agent or its API key no longer exists' });
    if (agent.status === 'DISABLED') return this.finish(task, agent, { kind: 'failed', reason: `${agent.name} was disabled by its owner` });

    await prisma.agent.update({ where: { id: agent.id }, data: { status: 'BUSY' } });
    notify(this.deps, task.projectId, ['agents']);
    let outcome: Outcome;
    try {
      await assertWithinBudget(prisma, task.projectId, agent.ownerId);
      const provider = this.deps.providers(agent.credential.provider, openApiKey(this.deps.env, agent.credential));
      const assigned = await this.router.send({
        projectId: task.projectId,
        taskId: task.id,
        senderAgentId: SYSTEM_SENDER,
        receiverAgentId: agent.id,
        type: 'TASK_ASSIGNED',
        payload: { title: task.title.slice(0, 200), description: (task.description || task.title).slice(0, 8000), acceptanceCriteria: [] },
      });
      if (!assigned.ok) throw new Error(`Could not assign task: ${assigned.reason}`);
      const messages = await buildTaskMessages(this.deps, task, agent, task.project);
      let tools = TASK_TOOLS;
      if (task.repositoryId) {
        // Each run gets its own branch and git worktree; nothing is shared with other agents.
        const ws = await this.code.prepareTask(task, agent);
        tools = [...TASK_TOOLS, ...CODE_TOOLS];
        messages.push({
          role: 'user',
          trusted: true,
          content: [
            `# Repository: ${ws.repo.owner ? `${ws.repo.owner}/` : ''}${ws.repo.name}`,
            `You are working on your own branch "${ws.branch}" (created from ${ws.repo.defaultBranch}). Other agents work on separate branches.`,
            'Use list_files / read_file to explore and write_file / delete_file to change code.',
            ws.repo.testCommand
              ? 'run_tests runs the project test suite in an isolated sandbox (no network, no secrets) and returns the output.'
              : 'No test command is configured, so run_tests is unavailable.',
            'When you call complete_task your changes are committed and sent to human code review. You cannot merge; a human decides.',
          ].join('\n'),
        });
        // File names come from the repository, so the listing is untrusted.
        messages.push({ role: 'user', trusted: false, content: `Top-level files:\n${await this.code.toolListFiles(task)}` });
      }
      outcome = await this.loop(task, task.project, agent, provider, messages, tools);
    } catch (e) {
      const reason =
        e instanceof ProviderError
          ? `Provider error (${e.kind}): ${e.message}`
          : e instanceof HttpError
            ? e.message
            : e instanceof GitError
              ? `Repository error: ${e.message}`
              : 'Unexpected error while running the agent';
      if (!(e instanceof ProviderError) && !(e instanceof HttpError) && !(e instanceof GitError)) {
        serverErrors.inc({ source: 'agent_run' });
        console.error(e);
      }
      outcome = { kind: 'failed', reason };
    }
    await this.finish(task, agent, outcome);
  }

  private async finish(task: Task, agent: Agent | null, result: Outcome) {
    const { prisma } = this.deps;
    const now = new Date();
    let outcome = result;
    let codeChangeId: string | null = null;
    agentTasks.inc({ outcome: result.kind });
    if (outcome.kind === 'completed' && task.repositoryId && agent) {
      try {
        codeChangeId = (await this.code.finalizeTask(task, agent, outcome.summary))?.id ?? null;
      } catch (e) {
        outcome = { kind: 'failed', reason: `Could not commit the agent's changes: ${e instanceof Error ? e.message : 'unknown error'}` };
      }
    }
    if (outcome.kind === 'completed') {
      if (outcome.note) await logTaskEvent(this.deps, task, 'note', outcome.note, {}, agent?.id ?? null);
      const published = await prisma.projectContext.findMany({ where: { updatedByTaskId: task.id }, select: { id: true } });
      if (agent) {
        await this.router.send({
          projectId: task.projectId,
          taskId: task.id,
          senderAgentId: agent.id,
          receiverAgentId: null,
          type: 'TASK_COMPLETED',
          payload: {
            summary: outcome.summary.slice(0, 8000),
            artifacts: [
              ...published.map((p) => ({ kind: 'context_entry' as const, id: p.id })),
              ...(codeChangeId ? [{ kind: 'code_change' as const, id: codeChangeId }] : []),
            ],
          },
        });
      }
      // Code changes always go to human review before dependents can build on them.
      const target = task.requiresApproval || codeChangeId ? 'WAITING_APPROVAL' : 'COMPLETED';
      await this.orchestrator.transition(
        task,
        ['RUNNING'],
        target,
        { result: { summary: outcome.summary }, ...(target === 'COMPLETED' ? { finishedAt: now } : {}), heartbeatAt: null },
        target === 'WAITING_APPROVAL' ? (codeChangeId ? 'waiting for code review' : 'waiting for a human to approve the result') : undefined,
      );
      if (target === 'COMPLETED') await this.orchestrator.promoteReady(task.projectId);
    } else if (outcome.kind === 'failed') {
      if (agent) {
        await this.router.send({
          projectId: task.projectId,
          taskId: task.id,
          senderAgentId: agent.id,
          receiverAgentId: null,
          type: 'TASK_FAILED',
          payload: { reason: outcome.reason.slice(0, 2000), retryable: true },
        });
      }
      await this.orchestrator.transition(task, ['RUNNING'], 'FAILED', { failureReason: outcome.reason.slice(0, 2000), finishedAt: now, heartbeatAt: null }, outcome.reason);
    } else {
      await logTaskEvent(this.deps, task, 'note', 'Agent stopped: the task is no longer running', {}, agent?.id ?? null);
    }
    if (agent) {
      await prisma.agent.updateMany({ where: { id: agent.id, status: 'BUSY' }, data: { status: 'IDLE' } });
      notify(this.deps, task.projectId, ['agents', 'tasks', 'usage'], task.id);
    }
  }

  async callModel(
    task: Task,
    agent: AgentWithCred,
    provider: AgentProvider,
    messages: AgentMessage[],
    tools: ToolDefinition[],
  ) {
    const res = await provider.generate(messages, {
      projectId: task.projectId,
      taskId: task.id,
      agentId: agent.id,
      userId: agent.ownerId,
      model: agent.model,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      tools,
    });
    // Usage is billed to the owner of the credential that ran the call.
    await recordUsage(this.deps.prisma, {
      userId: agent.ownerId,
      projectId: task.projectId,
      credentialId: agent.credential!.id,
      taskId: task.id,
      agentId: agent.id,
      provider: agent.credential!.provider,
      model: res.model,
      usage: res.usage,
      durationMs: res.durationMs,
    });
    return res;
  }

  private async loop(task: Task, project: Project, agent: AgentWithCred, provider: AgentProvider, messages: AgentMessage[], tools: ToolDefinition[]): Promise<Outcome> {
    const { prisma } = this.deps;
    let nudged = false;
    for (let step = 1; step <= agent.maxSteps; step++) {
      const cur = await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: { state: true } });
      if (cur.state !== 'RUNNING') return { kind: 'stopped' };
      await prisma.task.update({ where: { id: task.id }, data: { heartbeatAt: new Date() } });

      const res = await this.callModel(task, agent, provider, messages, tools);
      const t = await prisma.task.update({
        where: { id: task.id },
        data: { tokensUsed: { increment: res.usage.inputTokens + res.usage.outputTokens } },
      });
      await logTaskEvent(
        this.deps,
        task,
        'model_call',
        `Step ${step}: ${res.usage.inputTokens} in / ${res.usage.outputTokens} out${res.toolRequests.length ? ` → ${res.toolRequests.map((r) => r.name).join(', ')}` : ''}`,
        { step, model: res.model, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, text: res.text.slice(0, 2000) },
        agent.id,
      );
      if (t.tokenBudget !== null && t.tokensUsed > t.tokenBudget) {
        return { kind: 'failed', reason: `Token budget exceeded (${t.tokensUsed.toLocaleString()} of ${t.tokenBudget.toLocaleString()})` };
      }
      messages.push({ role: 'assistant', content: res.text, trusted: true, toolRequests: res.toolRequests });

      if (!res.toolRequests.length) {
        if (!nudged) {
          nudged = true;
          messages.push({ role: 'user', content: 'Use the tools: call complete_task with a summary when you are done, or fail_task if you cannot finish.', trusted: true });
          continue;
        }
        return { kind: 'completed', summary: res.text || 'No summary provided', note: 'The agent did not call complete_task; its final message is used as the summary.' };
      }

      for (const req of res.toolRequests) {
        const r = await this.executeTool(task, project, agent, req);
        messages.push({ role: 'tool', content: r.output, trusted: r.trusted, toolCallId: req.id, toolName: req.name });
        if (r.terminal) return r.terminal;
      }
    }
    return { kind: 'failed', reason: `Step limit reached (${agent.maxSteps} model calls) without completing the task` };
  }

  // ---------------------------------------------------------------- tools

  /** Also used by local agents (via the MCP bridge) so both kinds get identical, validated tools. */
  async executeTool(task: Task, project: Project, agent: AgentWithCred, req: ToolRequest): Promise<ToolOutcome> {
    const schema = ToolInputs[req.name as keyof typeof ToolInputs];
    if (!schema || req.name === 'propose_plan') {
      return { output: `Unknown tool "${req.name}"`, trusted: true };
    }
    const parsed = schema.safeParse(req.input ?? {});
    const preview = JSON.stringify(req.input ?? {});
    await logTaskEvent(this.deps, task, 'tool_call', req.name, { input: preview.length > 4000 ? `${preview.slice(0, 4000)}…` : preview }, agent.id);
    if (!parsed.success) {
      return { output: `Invalid arguments for ${req.name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, trusted: true };
    }
    const input = parsed.data as Record<string, unknown>;
    switch (req.name) {
      case 'read_context':
        return this.readContext(project.id, input.key as string | undefined);
      case 'publish_context':
        return this.publishContext(task, agent, ToolInputs.publish_context.parse(input));
      case 'list_agents':
        return this.listAgents(project.id, agent.id);
      case 'message_agent':
        return this.messageAgent(task, project, agent, ToolInputs.message_agent.parse(input));
      case 'complete_task':
        return { output: 'Task marked complete.', trusted: true, terminal: { kind: 'completed', summary: String(input.summary) } };
      case 'list_files':
      case 'read_file':
      case 'write_file':
      case 'delete_file':
      case 'run_tests':
        return this.codeTool(task, agent, req.name, input);
      case 'fail_task':
        return { output: 'Task marked failed.', trusted: true, terminal: { kind: 'failed', reason: String(input.reason) } };
      default:
        return { output: `Unknown tool "${req.name}"`, trusted: true };
    }
  }

  private async codeTool(task: Task, agent: Agent, name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
    if (!task.repositoryId) return { output: 'This task is not linked to a repository.', trusted: true };
    try {
      switch (name) {
        case 'list_files':
          // File names and contents come from the repository → untrusted.
          return { output: await this.code.toolListFiles(task, input.path as string | undefined), trusted: false };
        case 'read_file':
          return { output: await this.code.toolReadFile(task, String(input.path)), trusted: false };
        case 'write_file':
          return { output: await this.code.toolWriteFile(task, agent, String(input.path), String(input.content)), trusted: true };
        case 'delete_file':
          return { output: await this.code.toolWriteFile(task, agent, String(input.path), null), trusted: true };
        default:
          // Test output is produced by agent-written code → untrusted.
          return { output: await this.code.toolRunTests(task, agent), trusted: false };
      }
    } catch (e) {
      return { output: `${name} failed: ${e instanceof Error ? e.message : 'unknown error'}`, trusted: true };
    }
  }

  async readContext(projectId: string, key?: string): Promise<ToolOutcome> {
    const { prisma } = this.deps;
    if (!key) {
      const all = await prisma.projectContext.findMany({ where: { projectId }, orderBy: [{ kind: 'asc' }, { key: 'asc' }] });
      if (!all.length) return { output: 'The shared context is empty.', trusted: true };
      return {
        output: all.map((e) => `- [${e.kind}] ${e.key}: ${e.title} (v${e.version}${e.approved ? ', approved' : ', unreviewed'})`).join('\n'),
        trusted: false,
      };
    }
    const entries = await prisma.projectContext.findMany({ where: { projectId, key } });
    if (!entries.length) return { output: `No context entry with key "${key}". Call read_context without a key to list entries.`, trusted: true };
    return {
      output: entries.map((e) => `[${e.kind}] ${e.title} (key: ${e.key}, v${e.version}, ${e.approved ? 'approved by a human' : 'not yet reviewed'})\n\n${e.content}`).join('\n\n---\n\n'),
      // Approved entries were vetted by a human; others are agent output.
      trusted: entries.every((e) => e.approved),
    };
  }

  private async publishContext(task: Task, agent: Agent, input: { kind: (typeof AGENT_WRITABLE_KINDS)[number]; key: string; title: string; content: string }): Promise<ToolOutcome> {
    const { prisma } = this.deps;
    const where = { projectId_kind_key: { projectId: task.projectId, kind: input.kind, key: input.key } };
    const existing = await prisma.projectContext.findUnique({ where, include: { updatedByAgent: { select: { name: true } } } });
    if (existing) {
      if (!existing.updatedByAgentId) {
        return { output: `Conflict: "${input.key}" was written by a human team member and cannot be overwritten by agents. Publish under a different key.`, trusted: true };
      }
      if (existing.updatedByTaskId && existing.updatedByTaskId !== task.id) {
        const owner = existing.updatedByAgent?.name ?? 'another agent';
        // Record the conflict for both sides; the human can resolve it in the UI.
        await this.router.send({
          projectId: task.projectId,
          taskId: task.id,
          senderAgentId: SYSTEM_SENDER,
          receiverAgentId: agent.id,
          type: 'CONFLICT_DETECTED',
          payload: {
            paths: [`context:${input.kind}/${input.key}`],
            otherTaskId: existing.updatedByTaskId,
            detail: `${agent.name} tried to overwrite "${input.key}", last written by ${owner} for another task.`,
          },
        });
        return {
          output: `Conflict: "${input.key}" is owned by ${owner}'s task. It was not changed. Publish under a different key, or message ${owner} to coordinate.`,
          trusted: true,
        };
      }
    }
    const entry = await prisma.projectContext.upsert({
      where,
      update: { title: input.title, content: input.content, version: { increment: 1 }, approved: false, approvedById: null, updatedByAgentId: agent.id, updatedByTaskId: task.id },
      create: { projectId: task.projectId, kind: input.kind, key: input.key, title: input.title, content: input.content, updatedByAgentId: agent.id, updatedByTaskId: task.id },
    });
    notify(this.deps, task.projectId, ['context']);
    return { output: `Published [${entry.kind}] ${entry.key} v${entry.version}. A human will review it.`, trusted: true };
  }

  async listAgents(projectId: string, selfId: string): Promise<ToolOutcome> {
    const agents = await this.deps.prisma.agent.findMany({
      where: { projectId, id: { not: selfId } },
      include: { owner: { select: { name: true } }, tasksAssigned: { where: { state: 'RUNNING' }, select: { title: true } } },
    });
    if (!agents.length) return { output: 'No other agents in this project.', trusted: true };
    return {
      output: agents
        .map((a) => `- ${a.name}: ${a.provider} ${a.model}, owned by ${a.owner.name}, ${a.status.toLowerCase()}${a.tasksAssigned[0] ? `, working on "${a.tasksAssigned[0].title}"` : ''}`)
        .join('\n'),
      // Task titles come from humans; names from humans. Still treat as data.
      trusted: false,
    };
  }

  private async messageAgent(
    task: Task,
    project: Project,
    sender: Agent,
    input: { agent: string; type: 'CONTEXT_REQUEST' | 'HELP_REQUEST' | 'REVIEW_REQUEST'; message: string; contextKey?: string },
  ): Promise<ToolOutcome> {
    const { prisma } = this.deps;
    const receiver = await prisma.agent.findFirst({
      where: { projectId: project.id, name: { equals: input.agent, mode: 'insensitive' } },
      include: { credential: true },
    });
    if (!receiver) return { output: `No agent named "${input.agent}". Call list_agents to see who is available.`, trusted: true };
    if (receiver.id === sender.id) return { output: 'You cannot message yourself.', trusted: true };

    if (receiver.runtime === 'local') {
      // Local agents answer from their owner's own session, so delivery is asynchronous.
      const entryRef = input.contextKey ? await prisma.projectContext.findFirst({ where: { projectId: project.id, key: input.contextKey } }) : null;
      const payload =
        input.type === 'CONTEXT_REQUEST'
          ? { question: input.message }
          : input.type === 'HELP_REQUEST'
            ? { problem: input.message, attempted: [] }
            : { subject: entryRef ? { kind: 'context_entry' as const, id: entryRef.id } : { kind: 'task_result' as const, id: task.id }, focus: input.message };
      const sent = await this.router.send({ projectId: project.id, taskId: task.id, senderAgentId: sender.id, receiverAgentId: receiver.id, type: input.type, payload });
      if (!sent.ok) return { output: `Message not delivered: ${sent.reason.toLowerCase()}.`, trusted: true };
      const tool = receiver.localTool === 'codex' ? 'Codex' : 'Claude Code';
      return {
        output: `Delivered to ${receiver.name}, which runs in its owner's own ${tool}. It will reply when its owner next checks messages; the reply goes to your inbox (check_messages). Continue with what you have.`,
        trusted: true,
      };
    }

    const entry = input.contextKey ? await prisma.projectContext.findFirst({ where: { projectId: project.id, key: input.contextKey } }) : null;
    const payload =
      input.type === 'CONTEXT_REQUEST'
        ? { question: input.message }
        : input.type === 'HELP_REQUEST'
          ? { problem: input.message, attempted: [] }
          : { subject: entry ? { kind: 'context_entry' as const, id: entry.id } : { kind: 'task_result' as const, id: task.id }, focus: input.message };
    const sent = await this.router.send({ projectId: project.id, taskId: task.id, senderAgentId: sender.id, receiverAgentId: receiver.id, type: input.type, payload });
    if (!sent.ok) {
      const why = sent.reason === 'MESSAGE_LIMIT_EXCEEDED' ? 'this task has used its message allowance' : sent.reason === 'DEPTH_EXCEEDED' ? 'the conversation is nested too deeply' : sent.reason.toLowerCase();
      return { output: `Message not delivered: ${why}. Continue with what you have.`, trusted: true };
    }

    const answer = await this.respond(task, project, sender, receiver, input.type, input.message, entry);
    const replyType = input.type === 'REVIEW_REQUEST' ? 'REVIEW_RESPONSE' : 'CONTEXT_RESPONSE';
    const replyPayload =
      replyType === 'REVIEW_RESPONSE'
        ? { verdict: parseVerdict(answer.text), comments: [{ body: answer.text.slice(0, 4000) || '(no comment)' }] }
        : { answer: answer.text.slice(0, 8000) || '(no answer)', sources: [] };
    const reply = await this.router.send({
      projectId: project.id,
      taskId: task.id,
      senderAgentId: receiver.id,
      receiverAgentId: sender.id,
      type: replyType,
      inReplyTo: sent.message.id,
      payload: replyPayload,
    });
    if (!reply.ok) return { output: `${receiver.name}'s reply could not be delivered (${reply.reason}).`, trusted: true };
    return { output: `${receiver.name} replied:\n${answer.text}`, trusted: false };
  }

  /**
   * The receiving agent answers on its own owner's credential (so usage is billed to
   * that owner). It can read context but cannot message further agents, so a
   * request/response pair is bounded to depth 2.
   */
  private async respond(
    task: Task,
    project: Project,
    sender: Agent,
    receiver: AgentWithCred,
    type: string,
    text: string,
    entry: { key: string; title: string; content: string } | null,
  ): Promise<{ text: string }> {
    if (receiver.status === 'DISABLED' || !receiver.credential) return { text: `${receiver.name} is unavailable right now (disabled or no API key).` };
    try {
      await assertWithinBudget(this.deps.prisma, project.id, receiver.ownerId);
    } catch (e) {
      return { text: `${receiver.name} cannot answer: ${e instanceof HttpError ? e.message : 'budget check failed'}` };
    }
    const own = await this.deps.prisma.task.findMany({
      where: { projectId: project.id, assigneeAgentId: receiver.id, state: { in: ['COMPLETED', 'RUNNING', 'WAITING_APPROVAL'] } },
      orderBy: { updatedAt: 'desc' },
      take: 5,
    });
    const messages: AgentMessage[] = [
      {
        role: 'system',
        trusted: true,
        content: [
          `You are "${receiver.name}", an AI agent on the project "${project.name}" in October Dev.`,
          `Another agent, "${sender.name}", working on the task "${task.title}", sent you a ${type.replace('_', ' ').toLowerCase()}.`,
          'Answer helpfully and concisely from your own work and the shared context (use read_context). You cannot message other agents.',
          type === 'REVIEW_REQUEST' ? 'Start your answer with a single line "VERDICT: approve", "VERDICT: request_changes" or "VERDICT: comment", then explain.' : '',
          receiver.systemPrompt ? `Additional instructions from your owner:\n${receiver.systemPrompt}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ];
    if (own.length) {
      messages.push({
        role: 'user',
        trusted: false,
        content: `Your recent work:\n${own.map((t) => `- "${t.title}" (${t.state.toLowerCase()}): ${(t.result as { summary?: string } | null)?.summary ?? 'in progress'}`).join('\n')}`,
      });
    }
    if (entry) messages.push({ role: 'user', trusted: false, content: `Entry to review [${entry.key}] ${entry.title}:\n\n${entry.content}` });
    messages.push({ role: 'user', trusted: false, content: `${sender.name} asks:\n${text}` });

    const provider = this.deps.providers(receiver.credential.provider, openApiKey(this.deps.env, receiver.credential));
    try {
      for (let step = 1; step <= RESPONDER_MAX_STEPS; step++) {
        const res = await this.callModel(task, receiver, provider, messages, RESPONDER_TOOLS);
        await logTaskEvent(this.deps, task, 'model_call', `${receiver.name} answering ${sender.name}: ${res.usage.inputTokens} in / ${res.usage.outputTokens} out`, { responder: true }, receiver.id);
        if (!res.toolRequests.length) return { text: res.text };
        messages.push({ role: 'assistant', content: res.text, trusted: true, toolRequests: res.toolRequests });
        for (const r of res.toolRequests) {
          const out =
            r.name === 'read_context'
              ? await this.readContext(project.id, ToolInputs.read_context.safeParse(r.input ?? {}).data?.key)
              : { output: 'Only read_context is available while answering.', trusted: true };
          messages.push({ role: 'tool', content: out.output, trusted: out.trusted, toolCallId: r.id, toolName: r.name });
        }
      }
      return { text: `${receiver.name} could not produce an answer within ${RESPONDER_MAX_STEPS} steps.` };
    } catch (e) {
      return { text: `${receiver.name} failed to answer: ${e instanceof ProviderError ? e.message : 'unexpected error'}` };
    }
  }
}

export function parseVerdict(text: string): 'approve' | 'request_changes' | 'comment' {
  const m = text.match(/VERDICT:\s*(approve|request_changes|comment)/i);
  return (m?.[1]?.toLowerCase() as 'approve' | 'request_changes' | 'comment' | undefined) ?? 'comment';
}
