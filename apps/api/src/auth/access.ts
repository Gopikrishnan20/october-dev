import type { PrismaClient, Project } from '@prisma/client';
import { can, maxRole, type Permission, type Role } from '@october/shared';
import { forbidden, notFound } from '../lib/errors';

export async function getOrgRole(prisma: PrismaClient, userId: string, organizationId: string): Promise<Role | null> {
  const m = await prisma.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  return m?.role ?? null;
}

/**
 * Effective project role = max(explicit project role, inherited org OWNER/ADMIN role).
 * Org DEVELOPER/VIEWER members only see projects they were added to.
 */
export async function getProjectAccess(
  prisma: PrismaClient,
  userId: string,
  projectId: string,
): Promise<{ project: Project; role: Role } | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    include: {
      members: { where: { userId }, select: { role: true } },
      organization: { select: { members: { where: { userId }, select: { role: true } } } },
    },
  });
  if (!project) return null;
  const direct = project.members[0]?.role ?? null;
  const orgRole = project.organization.members[0]?.role ?? null;
  const inherited = orgRole === 'OWNER' || orgRole === 'ADMIN' ? orgRole : null;
  const role = maxRole(direct, inherited);
  if (!role) return null;
  const { members: _m, organization: _o, ...plain } = project;
  return { project: plain, role };
}

/** 404 for non-members (don't reveal existence), 403 for members lacking the permission. */
export async function requireProjectPermission(
  prisma: PrismaClient,
  userId: string,
  projectId: string,
  permission: Permission,
) {
  const access = await getProjectAccess(prisma, userId, projectId);
  if (!access) throw notFound('Project');
  if (!can(access.role, permission)) throw forbidden();
  return access;
}
