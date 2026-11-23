import type { Task } from '@prisma/client';
import { ProposedPlanSchema, wouldCreateCycle, type AgentMessage, type ProposedPlan } from '@october/shared';
import { ProviderError } from '@october/providers';
import { HttpError, conflict } from '../lib/errors';
import { openApiKey } from '../ai/credentials';
import { assertWithinBudget } from '../ai/runtime';
import { logTaskEvent, notify, type EngineDeps } from './deps';
import type { AgentRunner } from './runner';
import { PLANNER_TOOLS } from './tools';

export function validatePlan(plan: ProposedPlan): string | null {
  const refs = new Set<string>();
  for (const t of plan.tasks) {
    if (refs.has(t.ref)) return `Duplicate task ref "${t.ref}"`;
    refs.add(t.ref);
  }
  const edges: Array<{ taskId: string; dependsOnId: string }> = [];
  for (const t of plan.tasks) {
    for (const d of t.dependsOn) {
      if (!refs.has(d)) return `Task "${t.ref}" depends on unknown ref "${d}"`;
      if (wouldCreateCycle(edges, t.ref, d)) return 'The plan contains a dependency cycle';
      edges.push({ taskId: t.ref, dependsOnId: d });
    }
  }
  return null;
}

/** Turns a goal into a reviewable set of PENDING tasks with dependencies and suggested agents. */
export class Planner {
  constructor(private readonly deps: EngineDeps, private readonly runner: AgentRunner) {}

  async plan(projectId: string, userId: string, goal: string, plannerAgentId: string): Promise<{ parent: Task; tasks: Task[] }> {
    const { prisma, env } = this.deps;
    const planner = await prisma.agent.findFirst({ where: { id: plannerAgentId, projectId }, include: { credential: true } });
    if (!planner) throw new HttpError(404, 'NOT_FOUND', 'Agent not found');
    if (planner.runtime === 'local') throw conflict(`${planner.name} runs in its owner's own tool, so October Dev can't call it to plan. Pick an API agent, or ask its owner to break the goal into tasks.`);
    if (!planner.credential) throw conflict(`${planner.name} has no API key`);
    if (planner.status === 'DISABLED') throw conflict(`${planner.name} is disabled`);
    await assertWithinBudget(prisma, projectId, planner.ownerId);

    const [project, agents, description] = await Promise.all([
      prisma.project.findUniqueOrThrow({ where: { id: projectId } }),
      prisma.agent.findMany({ where: { projectId, status: { not: 'DISABLED' } }, include: { owner: { select: { name: true } } } }),
      prisma.projectContext.findFirst({ where: { projectId, kind: 'DESCRIPTION', approved: true } }),
    ]);

    const parent = await prisma.task.create({
      data: { projectId, title: goal.length > 120 ? `${goal.slice(0, 117)}…` : goal, description: goal, createdById: userId },
    });
    await logTaskEvent(this.deps, parent, 'note', `Planning with ${planner.name}`, {}, planner.id);

    const messages: AgentMessage[] = [
      {
        role: 'system',
        trusted: true,
        content: [
          `You are "${planner.name}", the planning agent for the project "${project.name}" in October Dev.`,
          'Break the goal into 2-10 concrete tasks that separate agents can do in parallel where possible.',
          'Each task needs a clear title and a description with acceptance criteria. Use dependsOn only when a task truly needs another task’s output (e.g. an API contract).',
          'Suggest the best-suited agent for each task from the list. Respond by calling propose_plan exactly once.',
        ].join('\n'),
      },
      {
        role: 'user',
        trusted: true,
        content: `Agents available:\n${agents.map((a) => `- ${a.name} (${a.provider} ${a.model}, owned by ${a.owner.name})`).join('\n')}${
          description?.content ? `\n\nProject description:\n${description.content}` : ''
        }\n\nGoal:\n${goal}`,
      },
    ];

    const provider = this.deps.providers(planner.credential.provider, openApiKey(env, planner.credential));
    let plan: ProposedPlan | null = null;
    let problem = 'The planner did not call propose_plan';
    try {
      for (let attempt = 1; attempt <= 2 && !plan; attempt++) {
        const res = await this.runner.callModel(parent, planner, provider, messages, PLANNER_TOOLS);
        const call = res.toolRequests.find((r) => r.name === 'propose_plan');
        messages.push({ role: 'assistant', content: res.text, trusted: true, toolRequests: res.toolRequests });
        if (!call) {
          messages.push({ role: 'user', trusted: true, content: 'Call propose_plan with the task list.' });
          continue;
        }
        const parsed = ProposedPlanSchema.safeParse(call.input);
        const err = parsed.success ? validatePlan(parsed.data) : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
        if (parsed.success && !err) {
          plan = parsed.data;
          break;
        }
        problem = `Invalid plan: ${err}`;
        messages.push({ role: 'tool', trusted: true, toolCallId: call.id, toolName: call.name, content: `${problem}. Fix it and call propose_plan again.` });
        // Other tool calls in the same turn need results too.
        for (const r of res.toolRequests.filter((x) => x !== call)) {
          messages.push({ role: 'tool', trusted: true, toolCallId: r.id, toolName: r.name, content: 'Not available while planning.' });
        }
      }
    } catch (e) {
      await prisma.task.delete({ where: { id: parent.id } });
      if (e instanceof ProviderError) throw new HttpError(502, 'PROVIDER_ERROR', `${planner.name} failed: ${e.message}`);
      throw e;
    }
    if (!plan) {
      await prisma.task.delete({ where: { id: parent.id } });
      throw new HttpError(422, 'PLAN_INVALID', problem);
    }

    const byName = new Map(agents.map((a) => [a.name.toLowerCase(), a.id]));
    const created = await prisma.$transaction(async (tx) => {
      const idByRef = new Map<string, string>();
      const out: Task[] = [];
      for (const t of plan!.tasks) {
        const row = await tx.task.create({
          data: {
            projectId,
            parentId: parent.id,
            title: t.title,
            description: t.description,
            createdById: userId,
            assigneeAgentId: t.suggestedAgent ? (byName.get(t.suggestedAgent.toLowerCase()) ?? null) : null,
          },
        });
        idByRef.set(t.ref, row.id);
        out.push(row);
      }
      for (const t of plan!.tasks) {
        for (const d of t.dependsOn) {
          await tx.taskDependency.create({ data: { taskId: idByRef.get(t.ref)!, dependsOnId: idByRef.get(d)! } });
        }
      }
      return out;
    });
    await logTaskEvent(this.deps, parent, 'note', `${planner.name} proposed ${created.length} tasks. Review them, then run.`, {}, planner.id);
    notify(this.deps, projectId, ['tasks', 'usage']);
    return { parent, tasks: created };
  }
}

