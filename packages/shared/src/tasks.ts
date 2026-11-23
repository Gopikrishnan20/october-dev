import { z } from 'zod';

export const TASK_STATES = [
  'PENDING',
  'ASSIGNED',
  'RUNNING',
  'WAITING_DEPENDENCY',
  'WAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export const TaskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  PENDING: ['ASSIGNED', 'WAITING_DEPENDENCY', 'CANCELLED'],
  WAITING_DEPENDENCY: ['ASSIGNED', 'PENDING', 'CANCELLED', 'FAILED'],
  ASSIGNED: ['RUNNING', 'PENDING', 'WAITING_DEPENDENCY', 'CANCELLED'],
  RUNNING: ['WAITING_APPROVAL', 'WAITING_DEPENDENCY', 'COMPLETED', 'FAILED', 'CANCELLED'],
  WAITING_APPROVAL: ['RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  // Failed tasks may be retried by moving back to PENDING.
  FAILED: ['PENDING'],
  COMPLETED: [],
  CANCELLED: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskState, to: TaskState): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid task transition ${from} -> ${to}`);
  }
}

/**
 * Returns true if adding edge `taskId -> dependsOnId` would create a cycle,
 * given existing edges (task -> its dependencies).
 */
export function wouldCreateCycle(
  edges: ReadonlyArray<{ taskId: string; dependsOnId: string }>,
  taskId: string,
  dependsOnId: string,
): boolean {
  if (taskId === dependsOnId) return true;
  const deps = new Map<string, string[]>();
  for (const e of edges) {
    const list = deps.get(e.taskId) ?? [];
    list.push(e.dependsOnId);
    deps.set(e.taskId, list);
  }
  // Cycle iff taskId is reachable from dependsOnId.
  const stack = [dependsOnId];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of deps.get(cur) ?? []) stack.push(next);
  }
  return false;
}

/** Tasks whose every dependency is COMPLETED and which are themselves runnable. */
export function readyTasks(
  tasks: ReadonlyArray<{ id: string; state: TaskState }>,
  edges: ReadonlyArray<{ taskId: string; dependsOnId: string }>,
): string[] {
  const stateById = new Map(tasks.map((t) => [t.id, t.state]));
  return tasks
    .filter((t) => t.state === 'PENDING' || t.state === 'WAITING_DEPENDENCY')
    .filter((t) =>
      edges
        .filter((e) => e.taskId === t.id)
        .every((e) => stateById.get(e.dependsOnId) === 'COMPLETED'),
    )
    .map((t) => t.id);
}
