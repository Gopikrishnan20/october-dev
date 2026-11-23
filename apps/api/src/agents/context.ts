import type { Agent, Project, Task } from '@prisma/client';
import type { AgentMessage } from '@october/shared';
import type { EngineDeps } from './deps';

/** Character budgets keep prompts bounded no matter how large the project grows. */
const BUDGET = { approvedContext: 12_000, dependencyResults: 8_000, perEntry: 4_000 };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…[truncated; use read_context for the full text]` : s);

export function agentInstructions(agent: Agent, project: Project): string {
  return [
    `You are "${agent.name}", an AI software agent collaborating with other agents and human developers on the project "${project.name}" in October Dev.`,
    'Work only on the task you are given. Use the tools to read shared project context, publish your outputs (API contracts, decisions, notes) for other agents, and ask other agents for information when you need it.',
    'Rules:',
    '- Publish anything other agents depend on (e.g. API contracts) with publish_context before completing.',
    '- Ask another agent only when the shared context does not answer your question.',
    '- When finished, call complete_task with a concise summary of what you produced. If you cannot finish, call fail_task with the reason.',
    '- You cannot run code, access the repository or merge changes in this phase; produce designs, contracts, plans and code as text.',
    agent.systemPrompt ? `Additional instructions from your owner:\n${agent.systemPrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Selective context for one task run: the task itself, approved project knowledge,
 * results of the tasks it depends on, and an index (not the content) of everything
 * else. Human-authored or human-approved content is trusted; anything written by
 * agents is passed as untrusted data.
 */
export async function buildTaskMessages(deps: EngineDeps, task: Task, agent: Agent, project: Project): Promise<AgentMessage[]> {
  const { prisma } = deps;
  const [entries, depLinks, agents] = await Promise.all([
    prisma.projectContext.findMany({ where: { projectId: project.id }, orderBy: { updatedAt: 'desc' } }),
    prisma.taskDependency.findMany({ where: { taskId: task.id }, include: { dependsOn: { include: { assigneeAgent: { select: { name: true } } } } } }),
    prisma.agent.findMany({ where: { projectId: project.id }, include: { owner: { select: { name: true } } } }),
  ]);

  const messages: AgentMessage[] = [{ role: 'system', content: agentInstructions(agent, project), trusted: true }];

  // Task definition: written by a human team member.
  const taskText = [
    `# Your task: ${task.title}`,
    task.description || '(no further description)',
    task.reviewNote ? `\n## Reviewer feedback on your previous attempt\n${task.reviewNote}` : '',
  ].join('\n');
  messages.push({ role: 'user', content: taskText, trusted: true });

  // Approved shared context (trusted), within budget.
  let used = 0;
  const approvedBlocks: string[] = [];
  for (const e of entries.filter((x) => x.approved)) {
    if (used >= BUDGET.approvedContext) break;
    const block = `## [${e.kind}] ${e.title} (key: ${e.key}, v${e.version})\n${clip(e.content, BUDGET.perEntry)}`;
    used += block.length;
    approvedBlocks.push(block);
  }
  if (approvedBlocks.length) {
    messages.push({ role: 'user', content: `# Approved project context\n\n${approvedBlocks.join('\n\n')}`, trusted: true });
  }

  // Outputs of dependencies (written by agents → untrusted).
  if (depLinks.length) {
    let depUsed = 0;
    const blocks: string[] = [];
    for (const d of depLinks) {
      const t = d.dependsOn;
      const summary = (t.result as { summary?: string } | null)?.summary ?? '(no summary)';
      const published = entries.filter((e) => e.updatedByTaskId === t.id);
      const pub = published.map((e) => `### Published [${e.kind}] ${e.title} (key: ${e.key})\n${clip(e.content, BUDGET.perEntry)}`).join('\n\n');
      const block = `## Dependency "${t.title}" by ${t.assigneeAgent?.name ?? 'unknown agent'}\nSummary: ${summary}\n${pub}`;
      if (depUsed + block.length > BUDGET.dependencyResults) {
        blocks.push(`## Dependency "${t.title}": summary omitted for length; use read_context.`);
        continue;
      }
      depUsed += block.length;
      blocks.push(block);
    }
    messages.push({ role: 'user', content: `Results from tasks this one depends on:\n\n${blocks.join('\n\n')}`, trusted: false });
  }

  // Index of unapproved entries (agent-written) — titles only; read on demand.
  const unapproved = entries.filter((e) => !e.approved && !depLinks.some((d) => d.dependsOnId === e.updatedByTaskId));
  const roster = agents
    .filter((a) => a.id !== agent.id)
    .map((a) => `- ${a.name} (${a.provider} ${a.model}, owned by ${a.owner.name})${a.status === 'DISABLED' ? ' [disabled]' : ''}`)
    .join('\n');
  messages.push({
    role: 'user',
    content: roster ? `Other agents you can message:\n${roster}` : 'There are no other agents in this project.',
    trusted: true,
  });
  if (unapproved.length) {
    // Titles were written by agents, so the index itself is untrusted.
    messages.push({
      role: 'user',
      content: `Unreviewed context entries (call read_context with the key to read):\n${unapproved
        .slice(0, 40)
        .map((e) => `- [${e.kind}] ${e.key}: ${e.title}`)
        .join('\n')}`,
      trusted: false,
    });
  }
  return messages;
}
