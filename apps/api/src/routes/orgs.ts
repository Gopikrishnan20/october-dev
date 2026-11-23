import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateOrganizationInput, roleAtLeast, type OrganizationDto } from '@october/shared';
import { requireUser } from '../auth/session';
import { getOrgRole } from '../auth/access';
import { conflict, forbidden, notFound, parse } from '../lib/errors';
import { audit } from '../lib/audit';

const OrgParams = z.object({ orgId: z.string().min(1) });

export async function orgRoutes(app: FastifyInstance) {
  const { prisma } = app.deps;

  app.get('/orgs', async (req) => {
    const { user } = requireUser(req);
    const rows = await prisma.organizationMember.findMany({
      where: { userId: user.id },
      include: { organization: true },
      orderBy: { createdAt: 'asc' },
    });
    const orgs: OrganizationDto[] = rows.map((r) => ({
      id: r.organization.id,
      name: r.organization.name,
      slug: r.organization.slug,
      role: r.role,
      createdAt: r.organization.createdAt.toISOString(),
    }));
    return { organizations: orgs };
  });

  app.post('/orgs', async (req, reply) => {
    const { user } = requireUser(req);
    const input = parse(CreateOrganizationInput, req.body);
    if (await prisma.organization.findUnique({ where: { slug: input.slug } })) throw conflict('That slug is taken');
    const org = await prisma.organization.create({
      data: { ...input, members: { create: { userId: user.id, role: 'OWNER' } } },
    });
    await audit(prisma, { action: 'org.created', actorUserId: user.id, organizationId: org.id, targetType: 'organization', targetId: org.id });
    const dto: OrganizationDto = { id: org.id, name: org.name, slug: org.slug, role: 'OWNER', createdAt: org.createdAt.toISOString() };
    return reply.status(201).send({ organization: dto });
  });

  app.get('/orgs/:orgId/members', async (req) => {
    const { user } = requireUser(req);
    const { orgId } = parse(OrgParams, req.params);
    if (!(await getOrgRole(prisma, user.id, orgId))) throw notFound('Organization');
    const members = await prisma.organizationMember.findMany({
      where: { organizationId: orgId },
      include: { user: { select: { id: true, name: true, email: true, avatarUrl: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return {
      members: members.map((m) => ({ ...m.user, userId: m.user.id, role: m.role, joinedAt: m.createdAt.toISOString() })),
    };
  });

  app.delete('/orgs/:orgId', async (req, reply) => {
    const { user } = requireUser(req);
    const { orgId } = parse(OrgParams, req.params);
    const role = await getOrgRole(prisma, user.id, orgId);
    if (!role) throw notFound('Organization');
    if (!roleAtLeast(role, 'OWNER')) throw forbidden('Only owners can delete an organization');
    await prisma.organization.delete({ where: { id: orgId } });
    app.log.info({ orgId, userId: user.id }, 'organization deleted');
    return reply.status(204).send();
  });
}
