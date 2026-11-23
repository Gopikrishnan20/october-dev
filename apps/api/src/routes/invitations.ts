import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Invitation, User } from '@prisma/client';
import { AcceptInvitationInput, CreateInvitationInput, canAssignRole, type InvitationDto } from '@october/shared';
import { requireUser } from '../auth/session';
import { requireProjectPermission } from '../auth/access';
import { badRequest, conflict, forbidden, notFound, parse } from '../lib/errors';
import { newToken, sha256 } from '../lib/crypto';
import { audit } from '../lib/audit';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ProjectParams = z.object({ projectId: z.string().min(1) });

function toDto(i: Invitation & { invitedBy: Pick<User, 'id' | 'name'> | null }): InvitationDto {
  const expired = i.status === 'PENDING' && i.expiresAt.getTime() < Date.now();
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    status: expired ? 'EXPIRED' : i.status,
    expiresAt: i.expiresAt.toISOString(),
    createdAt: i.createdAt.toISOString(),
    invitedBy: i.invitedBy ?? { id: '', name: 'Deleted user' },
  };
}

async function findValidInvite(app: FastifyInstance, token: string) {
  const inv = await app.deps.prisma.invitation.findUnique({
    where: { tokenHash: sha256(token) },
    include: { project: true, invitedBy: { select: { id: true, name: true } } },
  });
  if (!inv || inv.status !== 'PENDING' || inv.expiresAt.getTime() < Date.now()) {
    throw badRequest('This invitation is invalid, expired or already used');
  }
  return inv;
}

export async function invitationRoutes(app: FastifyInstance) {
  const { prisma, events, env, mailer } = app.deps;

  app.get('/projects/:projectId/invitations', async (req) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'member.invite');
    const rows = await prisma.invitation.findMany({
      where: { projectId, status: 'PENDING' },
      include: { invitedBy: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return { invitations: rows.map(toDto) };
  });

  app.post('/projects/:projectId/invitations', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId } = parse(ProjectParams, req.params);
    const { project, role: actorRole } = await requireProjectPermission(prisma, user.id, projectId, 'member.invite');
    const input = parse(CreateInvitationInput, req.body);
    if (!canAssignRole(actorRole, input.role)) throw forbidden('You cannot invite with that role');

    const existingMember = await prisma.projectMember.findFirst({ where: { projectId, user: { email: input.email } } });
    if (existingMember) throw conflict('That person is already a member');

    const token = newToken();
    const inv = await prisma.$transaction(async (tx) => {
      // Re-inviting replaces any pending invite for the same email.
      await tx.invitation.updateMany({ where: { projectId, email: input.email, status: 'PENDING' }, data: { status: 'REVOKED' } });
      const created = await tx.invitation.create({
        data: {
          projectId,
          email: input.email,
          role: input.role,
          tokenHash: sha256(token),
          invitedById: user.id,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        },
        include: { invitedBy: { select: { id: true, name: true } } },
      });
      await audit(tx, { action: 'member.invited', actorUserId: user.id, projectId, targetType: 'invitation', targetId: created.id, metadata: { email: input.email, role: input.role } });
      return created;
    });
    const acceptUrl = `${env.WEB_ORIGIN}/invite?token=${token}`;
    await mailer.send({
      to: input.email,
      subject: `${user.name} invited you to ${project.name} on October Dev`,
      text: `${user.name} invited you to join "${project.name}" as ${input.role.toLowerCase()}.\n\nAccept: ${acceptUrl}\n\nThis invitation expires in 7 days.`,
    });
    return reply.status(201).send({ invitation: { ...toDto(inv), acceptUrl } });
  });

  app.delete('/projects/:projectId/invitations/:invitationId', async (req, reply) => {
    const { user } = requireUser(req);
    const { projectId, invitationId } = parse(ProjectParams.extend({ invitationId: z.string().min(1) }), req.params);
    await requireProjectPermission(prisma, user.id, projectId, 'member.invite');
    const res = await prisma.invitation.updateMany({
      where: { id: invitationId, projectId, status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    if (res.count === 0) throw notFound('Invitation');
    await audit(prisma, { action: 'member.invite_revoked', actorUserId: user.id, projectId, targetType: 'invitation', targetId: invitationId });
    return reply.status(204).send();
  });

  app.get('/invitations/preview', async (req) => {
    requireUser(req);
    const { token } = parse(AcceptInvitationInput, req.query);
    const inv = await findValidInvite(app, token);
    return {
      projectName: inv.project.name,
      role: inv.role,
      email: inv.email,
      invitedBy: inv.invitedBy?.name ?? null,
    };
  });

  app.post('/invitations/accept', async (req) => {
    const { user } = requireUser(req);
    const { token } = parse(AcceptInvitationInput, req.body);
    const inv = await findValidInvite(app, token);
    if (inv.email !== user.email) throw forbidden(`This invitation was sent to ${inv.email}. Sign in with that account to accept it.`);
    if (!user.emailVerifiedAt) throw forbidden('Verify your email address before accepting invitations');

    await prisma.$transaction(async (tx) => {
      const claimed = await tx.invitation.updateMany({
        where: { id: inv.id, status: 'PENDING' },
        data: { status: 'ACCEPTED', acceptedById: user.id, acceptedAt: new Date() },
      });
      if (claimed.count !== 1) throw badRequest('This invitation was already used');
      await tx.organizationMember.upsert({
        where: { organizationId_userId: { organizationId: inv.project.organizationId, userId: user.id } },
        update: {},
        create: { organizationId: inv.project.organizationId, userId: user.id, role: 'VIEWER' },
      });
      await tx.projectMember.upsert({
        where: { projectId_userId: { projectId: inv.projectId, userId: user.id } },
        update: { role: inv.role },
        create: { projectId: inv.projectId, userId: user.id, role: inv.role },
      });
      await audit(tx, { action: 'member.joined', actorUserId: user.id, projectId: inv.projectId, metadata: { role: inv.role } });
      if (inv.invitedById) {
        await tx.notification.create({
          data: {
            userId: inv.invitedById,
            projectId: inv.projectId,
            kind: 'member.joined',
            title: `${user.name} joined ${inv.project.name}`,
            link: `/projects/${inv.projectId}`,
          },
        });
      }
    });
    events.publish(inv.projectId, { type: 'members.changed', projectId: inv.projectId });
    events.publish(inv.projectId, { type: 'activity', projectId: inv.projectId, action: 'member.joined', actorName: user.name, at: new Date().toISOString() });
    return { projectId: inv.projectId };
  });
}
