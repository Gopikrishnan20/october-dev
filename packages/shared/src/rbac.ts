import { z } from 'zod';

export const ROLES = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

const RANK: Record<Role, number> = { OWNER: 4, ADMIN: 3, DEVELOPER: 2, VIEWER: 1 };

/** True when `actual` is at least as privileged as `required`. */
export function roleAtLeast(actual: Role | null | undefined, required: Role): boolean {
  if (!actual) return false;
  return RANK[actual] >= RANK[required];
}

export function maxRole(a: Role | null | undefined, b: Role | null | undefined): Role | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * Static permission matrix. The API enforces these via `requirePermission`;
 * the UI uses the same table only to hide controls (never as the security boundary).
 */
export const PERMISSIONS = {
  'project.read': 'VIEWER',
  'project.update': 'ADMIN',
  'project.delete': 'OWNER',
  'member.invite': 'ADMIN',
  'member.updateRole': 'ADMIN',
  'member.remove': 'ADMIN',
  'task.create': 'DEVELOPER',
  'task.assign': 'DEVELOPER',
  'task.approve': 'ADMIN',
  'agent.register': 'DEVELOPER',
  'agent.run': 'DEVELOPER',
  'chat.post': 'DEVELOPER',
  'code.review': 'DEVELOPER',
  'code.merge': 'ADMIN',
  'usage.read': 'VIEWER',
  'budget.update': 'OWNER',
  'audit.read': 'ADMIN',
} as const satisfies Record<string, Role>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | null | undefined, permission: Permission): boolean {
  return roleAtLeast(role, PERMISSIONS[permission]);
}

/**
 * Who may grant which role. Only an OWNER can create another OWNER; admins can
 * manage DEVELOPER/VIEWER and other ADMINs but never touch OWNERs.
 */
export function canAssignRole(actor: Role, target: Role, currentTargetRole?: Role | null): boolean {
  if (actor === 'OWNER') return true;
  if (actor !== 'ADMIN') return false;
  if (target === 'OWNER') return false;
  if (currentTargetRole === 'OWNER') return false;
  return true;
}
