import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Prisma, Project } from '@prisma/client';
import {
  CreateProjectInput,
  UpdateMemberRoleInput,
  UpdateProjectInput,
  canAssignRole,
  can,
  roleAtLeast,
  type AuditLogDto,
  type ProjectDto,
  type ProjectMemberDto,
  type Role,
} from '@october/shared';
import { requireUser } from '../auth/session';
import { getOrgRole, getProjectAccess, requireProjectPermission } from '../auth/access';
import { conflict, forbidden, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';

const ProjectParams = z.object({ projectId: z.string().min(1) });
const MemberParams = ProjectParams.extend({ userId: z.string().min(1) });

function toDto(p: Project, role: Role, memberCount: number): ProjectDto {
  return {
    id: p.id,
    organizationId: p.organizationId,
    name: p.name,
    slug: p.slug,
    description: p.description,
    role,
    memberCount,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

async function ownerCount(tx: Prisma.TransactionClient, projectId: string) {
  return tx.projectMember.count({ where: { projectId, role: 'OWNER' } });
}

export async function projectRoutes(app: FastifyInstance) {
  const { prisma, hub, events } = app.deps;

  app.get('/projects', async (req) => {
    const { user } = requireUser(req);
    const adminOrgIds = (
      await prisma.organizationMember.findMany({
        where: { userId: user.id, role: { in: ['OWNER', 'ADMIN'] } },
        select: { organizationId: true },
      })
    ).map((m) => m.organizationId);
    const projects = await prisma.project.findMany({
      where: { OR: [{ members: { some: { userId: user.id } } }, { organizationId: { in: adminOrgIds } }] },
      include: { members: { select: { userId: true, role: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    const orgRoles = new Map(
      (
        await prisma.organizationMember.findMany({ where: { userId: user.id }, select: { organizationId: true, role: true } })
      ).map((m) => [m.organizationId, m.role]),
    );
    return {
      projects: projects.map(({ members, ...p }) => {
        const direct = members.find((m) => m.userId === user.id)?.role ?? null;
        const org = orgRoles.get(p.organizationId);
        const inherited = org === 'OWNER' || org === 'ADMIN' ? org : null;
        const role = (direct && inherited ? (roleAtLeast(direct, inherited) ? direct : inherited) : direct ?? inherited)!;
        return toDto(p, role, members.length);
      }),
    };
  });

  app.post('/projects', async (req, reply) => {
    const { user } = requireUser(req);
    const input = parse(CreateProjectInput, req.body);
    const orgRole = await getOrgRole(prisma, user.id, input.organizationId);
    if (!orgRole) throw notFound('Organization');
    if (!roleAtLeast(orgRole, 'DEVELOPER')) throw forbidden('Viewers cannot create projects');
    const dup = await prisma.project.findUnique({
      where: { organizationId_slug: { organizationId: input.organizationId, slug: input.slug } },
    });
    if (dup) throw conflict('A project with that slug already exists in this organization');
    const project = await prisma.$transaction(async (tx) => {
      const p = await tx.project.create({
        data: { ...input, members: { create: { userId: user.id, role: 'OWNER' } } },
      });
      await tx.projectContext.create({
        data: {
          projectId: p.id,
          kind: 'DESCRIPTION',
          key: 'overview',
          title: 'Project overview',
          content: input.description,
          approved: true,
          createdById: user.id,
        },
      });
      await audit(tx, {
        action: 'project.created',
        actorUserId: user.id,
        organizationId: p.organizationId,
        projectId: p.id,
        targetType: 'project',
        targetId: p.id,
      });
      return p;
    });
    return reply.status(201).send({ project: toDto(project, 'OWNER', 1) });
  });

  app.get('/projects/:projectId', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    const { project, role } = await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const memberCount = await prisma.projectMember.count({ where: { projectId } });
    return { project: toDto(project, role, memberCount) };
  });

  app.patch('/projects/:projectId', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    const { role } = await requireProjectPermission(prisma, user.id, projectId, 'project.update');
    const input = parse(UpdateProjectInput, req.body);
    const project = await prisma.$transaction(async (tx) => {
      const p = await tx.project.update({ where: { id: projectId }, data: input });
      if (input.description !== undefined) {
        await tx.projectContext.upsert({
          where: { projectId_kind_key: { projectId, kind: 'DESCRIPTION', key: 'overview' } },
          update: { content: input.description, version: { increment: 1 } },
          create: { projectId, kind: 'DESCRIPTION', key: 'overview', title: 'Project overview', content: input.description, approved: true, createdById: user.id },
        });
      }
      await audit(tx, { action: 'project.updated', actorUserId: user.id, projectId, organizationId: p.organizationId, metadata: { fields: Object.keys(input) } });
      return p;
    });
    events.publish(projectId, { type: 'project.updated', projectId });
    const memberCount = await prisma.projectMember.count({ where: { projectId } });
    return { project: toDto(project, role, memberCount) };
  });

  app.delete('/projects/:projectId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    const { project } = await requireProjectPermission(prisma, user.id, projectId, 'project.delete');
    await prisma.project.delete({ where: { id: projectId } });
    await audit(prisma, { action: 'project.deleted', actorUserId: user.id, organizationId: project.organizationId, targetType: 'project', targetId: projectId, metadata: { name: project.name } });
    return reply.status(204).send();
  });

  // ---------------- members ----------------

  app.get('/projects/:projectId/members', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const members = await prisma.projectMember.findMany({
      where: { projectId },
      include: { user: { select: { id: true, name: true, email: true, avatarUrl: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const out: ProjectMemberDto[] = members.map((m) => ({
      userId: m.user.id,
      name: m.user.name,
      email: m.user.email,
      avatarUrl: m.user.avatarUrl,
      role: m.role,
      joinedAt: m.createdAt.toISOString(),
    }));
    return { members: out, online: hub.presence(projectId) };
  });

  app.patch('/projects/:projectId/members/:userId', async (req) => {
    const { user } = requireUser(req);
    const { projectId, userId } = parse(MemberParams, req.params);
    const { role: actorRole } = await requireProjectPermission(prisma, user.id, projectId, 'member.updateRole');
    const { role } = parse(UpdateMemberRoleInput, req.body);
    const target = await prisma.projectMember.findUnique({ where: { projectId_userId: { projectId, userId } } });
    if (!target) throw notFound('Member');
    if (!canAssignRole(actorRole, role, target.role)) throw forbidden('You cannot assign that role');
    await prisma.$transaction(async (tx) => {
      if (target.role === 'OWNER' && role !== 'OWNER' && (await ownerCount(tx, projectId)) <= 1) {
        throw conflict('A project must keep at least one owner');
      }
      await tx.projectMember.update({ where: { projectId_userId: { projectId, userId } }, data: { role } });
      await audit(tx, { action: 'member.role_changed', actorUserId: user.id, projectId, targetType: 'user', targetId: userId, metadata: { from: target.role, to: role } });
    });
    events.publish(projectId, { type: 'members.changed', projectId });
    return { ok: true };
  });

  app.delete('/projects/:projectId/members/:userId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, userId } = parse(MemberParams, req.params);
    const access = await getProjectAccess(prisma, user.id, projectId);
    if (!access) throw notFound('Project');
    const self = userId === user.id;
    if (!self && !can(access.role, 'member.remove')) throw forbidden();
    const target = await prisma.projectMember.findUnique({ where: { projectId_userId: { projectId, userId } } });
    if (!target) throw notFound('Member');
    if (!self && target.role === 'OWNER' && access.role !== 'OWNER') throw forbidden('Only owners can remove owners');
    await prisma.$transaction(async (tx) => {
      if (target.role === 'OWNER' && (await ownerCount(tx, projectId)) <= 1) {
        throw conflict('A project must keep at least one owner');
      }
      await tx.projectMember.delete({ where: { projectId_userId: { projectId, userId } } });
      await audit(tx, { action: self ? 'member.left' : 'member.removed', actorUserId: user.id, projectId, targetType: 'user', targetId: userId });
    });
    hub.revoke(userId, projectId);
    events.publish(projectId, { type: 'members.changed', projectId });
    return reply.status(204).send();
  });

  // ---------------- activity ----------------

  app.get('/projects/:projectId/activity', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'project.read');
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
    const rows = await prisma.auditLog.findMany({
      where: { projectId },
      include: { actor: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
    });
    const activity: AuditLogDto[] = rows.map((r) => ({
      id: r.id,
      action: r.action,
      actor: r.actor,
      targetType: r.targetType,
      targetId: r.targetId,
      metadata: (r.metadata ?? {}) as Record<string, unknown>,
      createdAt: r.createdAt.toISOString(),
    }));
    return { activity };
  });
}
