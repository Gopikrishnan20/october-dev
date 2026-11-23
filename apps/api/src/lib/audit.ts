import type { Prisma, PrismaClient } from '@prisma/client';

export interface AuditEntry {
  action: string;
  actorUserId?: string | null;
  organizationId?: string | null;
  projectId?: string | null;
  targetType?: string;
  targetId?: string;
  metadata?: Prisma.InputJsonObject;
  ip?: string;
}

type Db = PrismaClient | Prisma.TransactionClient;

export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      action: e.action,
      actorUserId: e.actorUserId ?? null,
      organizationId: e.organizationId ?? null,
      projectId: e.projectId ?? null,
      targetType: e.targetType ?? null,
      targetId: e.targetId ?? null,
      metadata: e.metadata ?? {},
      ip: e.ip ?? null,
    },
  });
}
