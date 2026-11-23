import { describe, expect, it } from 'vitest';
import {
  AgentEnvelopeInput,
  MAX_AGENT_MESSAGE_DEPTH,
  can,
  canAssignRole,
  canTransition,
  checkEnvelope,
  maxRole,
  readyTasks,
  roleAtLeast,
  wouldCreateCycle,
  SignUpInput,
  SlugSchema,
} from './index';

describe('rbac', () => {
  it('orders roles', () => {
    expect(roleAtLeast('OWNER', 'ADMIN')).toBe(true);
    expect(roleAtLeast('VIEWER', 'DEVELOPER')).toBe(false);
    expect(roleAtLeast(null, 'VIEWER')).toBe(false);
    expect(maxRole('VIEWER', 'ADMIN')).toBe('ADMIN');
    expect(maxRole(null, null)).toBeNull();
  });
  it('enforces permission matrix', () => {
    expect(can('VIEWER', 'project.read')).toBe(true);
    expect(can('VIEWER', 'task.create')).toBe(false);
    expect(can('DEVELOPER', 'member.invite')).toBe(false);
    expect(can('ADMIN', 'member.invite')).toBe(true);
    expect(can('ADMIN', 'project.delete')).toBe(false);
    expect(can('OWNER', 'project.delete')).toBe(true);
  });
  it('restricts role assignment', () => {
    expect(canAssignRole('ADMIN', 'OWNER')).toBe(false);
    expect(canAssignRole('ADMIN', 'DEVELOPER', 'OWNER')).toBe(false);
    expect(canAssignRole('ADMIN', 'ADMIN', 'VIEWER')).toBe(true);
    expect(canAssignRole('DEVELOPER', 'VIEWER')).toBe(false);
    expect(canAssignRole('OWNER', 'OWNER')).toBe(true);
  });
});

describe('schemas', () => {
  it('normalizes and validates sign-up', () => {
    const r = SignUpInput.parse({ email: '  Ada@Example.COM ', password: 'correct horse', name: 'Ada' });
    expect(r.email).toBe('ada@example.com');
    expect(SignUpInput.safeParse({ email: 'x', password: 'short', name: '' }).success).toBe(false);
  });
  it('validates slugs', () => {
    expect(SlugSchema.safeParse('shop-flow').success).toBe(true);
    expect(SlugSchema.safeParse('-bad').success).toBe(false);
    expect(SlugSchema.safeParse('has space').success).toBe(false);
  });
});

describe('task state machine', () => {
  it('allows valid and rejects invalid transitions', () => {
    expect(canTransition('PENDING', 'ASSIGNED')).toBe(true);
    expect(canTransition('RUNNING', 'COMPLETED')).toBe(true);
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('CANCELLED', 'PENDING')).toBe(false);
    expect(canTransition('FAILED', 'PENDING')).toBe(true);
  });
  it('detects dependency cycles', () => {
    const edges = [
      { taskId: 'C', dependsOnId: 'A' },
      { taskId: 'C', dependsOnId: 'B' },
      { taskId: 'B', dependsOnId: 'A' },
    ];
    expect(wouldCreateCycle(edges, 'A', 'C')).toBe(true);
    expect(wouldCreateCycle(edges, 'A', 'A')).toBe(true);
    expect(wouldCreateCycle(edges, 'D', 'C')).toBe(false);
  });
  it('finds ready tasks (ShopFlow example)', () => {
    const tasks = [
      { id: 'auth', state: 'COMPLETED' as const },
      { id: 'frontend', state: 'PENDING' as const },
      { id: 'tests', state: 'WAITING_DEPENDENCY' as const },
    ];
    const edges = [
      { taskId: 'tests', dependsOnId: 'auth' },
      { taskId: 'tests', dependsOnId: 'frontend' },
    ];
    expect(readyTasks(tasks, edges)).toEqual(['frontend']);
  });
});

describe('agent protocol', () => {
  const base = {
    projectId: 'p1',
    taskId: 't1',
    senderAgentId: 'claude',
    receiverAgentId: 'gpt',
  };
  it('parses a valid CONTEXT_REQUEST', () => {
    const env = AgentEnvelopeInput.parse({
      ...base,
      type: 'CONTEXT_REQUEST',
      payload: { question: 'What authentication endpoints are available?' },
    });
    expect(checkEnvelope(env, { parentDepth: null, taskMessageCount: 0, taskClosed: false })).toEqual({ ok: true, depth: 0 });
  });
  it('rejects payloads that do not match the type', () => {
    expect(AgentEnvelopeInput.safeParse({ ...base, type: 'REVIEW_REQUEST', payload: { question: 'x' } }).success).toBe(false);
    expect(AgentEnvelopeInput.safeParse({ ...base, type: 'NOT_A_TYPE', payload: {} }).success).toBe(false);
  });
  it('enforces loop limits', () => {
    const env = AgentEnvelopeInput.parse({ ...base, type: 'HELP_REQUEST', payload: { problem: 'stuck' } });
    expect(checkEnvelope(env, { parentDepth: MAX_AGENT_MESSAGE_DEPTH, taskMessageCount: 0, taskClosed: false })).toEqual({
      ok: false,
      reason: 'DEPTH_EXCEEDED',
    });
    expect(checkEnvelope(env, { parentDepth: 0, taskMessageCount: 50, taskClosed: false })).toEqual({
      ok: false,
      reason: 'MESSAGE_LIMIT_EXCEEDED',
    });
    expect(checkEnvelope(env, { parentDepth: 0, taskMessageCount: 0, taskClosed: true })).toEqual({ ok: false, reason: 'TASK_CLOSED' });
  });
  it('requires inReplyTo for responses and rejects self-addressing', () => {
    const resp = AgentEnvelopeInput.parse({ ...base, type: 'CONTEXT_RESPONSE', payload: { answer: 'POST /auth/sign-in' } });
    expect(checkEnvelope(resp, { parentDepth: 0, taskMessageCount: 0, taskClosed: false })).toEqual({ ok: false, reason: 'REPLY_REQUIRED' });
    const self = AgentEnvelopeInput.parse({ ...base, receiverAgentId: 'claude', type: 'HELP_REQUEST', payload: { problem: 'x' } });
    expect(checkEnvelope(self, { parentDepth: null, taskMessageCount: 0, taskClosed: false })).toEqual({ ok: false, reason: 'SELF_ADDRESSED' });
  });
});

import { BranchNameSchema, RepoPathSchema } from './index';
describe('code path safety', () => {
  it('accepts normal repo paths and rejects traversal', () => {
    expect(RepoPathSchema.safeParse('src/app/page.tsx').success).toBe(true);
    for (const bad of ['../etc/passwd', '/etc/passwd', 'a/../../b', '.git/config', 'C:/x', 'a\\b', 'a//b', './a']) {
      expect(RepoPathSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
  it('validates branch names', () => {
    expect(BranchNameSchema.safeParse('october/auth-api-1a2b').success).toBe(true);
    for (const bad of ['-x', 'a..b', 'a.lock', 'a/', 'a b', 'a@{1}']) expect(BranchNameSchema.safeParse(bad).success, bad).toBe(false);
  });
});
