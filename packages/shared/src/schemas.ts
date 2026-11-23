import { z } from 'zod';
import { RoleSchema } from './rbac';

// ---------- primitives ----------
export const EmailSchema = z.string().trim().toLowerCase().email().max(254);
export const PasswordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters')
  .max(200, 'Password is too long');
export const NameSchema = z.string().trim().min(1).max(80);
export const SlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Use lowercase letters, numbers and dashes');
export const IdSchema = z.string().min(1).max(64);

// ---------- auth ----------
export const SignUpInput = z.object({
  email: EmailSchema,
  password: PasswordSchema,
  name: NameSchema,
});
export type SignUpInput = z.infer<typeof SignUpInput>;

export const SignInInput = z.object({
  email: EmailSchema,
  password: z.string().min(1).max(200),
});
export type SignInInput = z.infer<typeof SignInInput>;

export const VerifyEmailInput = z.object({ token: z.string().min(20).max(200) });
export const RequestPasswordResetInput = z.object({ email: EmailSchema });
export const ResetPasswordInput = z.object({
  token: z.string().min(20).max(200),
  password: PasswordSchema,
});
export const DeleteAccountInput = z.object({ password: z.string().min(1).max(200) });

export const UpdateProfileInput = z.object({
  name: NameSchema.optional(),
  avatarUrl: z.string().url().max(500).nullable().optional(),
});
export const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: PasswordSchema,
});

export const UserDto = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  emailVerified: z.boolean(),
  createdAt: z.string(),
});
export type UserDto = z.infer<typeof UserDto>;

export const SessionDto = z.object({
  user: UserDto,
  csrfToken: z.string(),
  oauthProviders: z.array(z.enum(['github', 'google'])),
});
export type SessionDto = z.infer<typeof SessionDto>;

// ---------- organizations ----------
export const CreateOrganizationInput = z.object({ name: NameSchema, slug: SlugSchema });
export type CreateOrganizationInput = z.infer<typeof CreateOrganizationInput>;

export const OrganizationDto = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  role: RoleSchema,
  createdAt: z.string(),
});
export type OrganizationDto = z.infer<typeof OrganizationDto>;

// ---------- projects ----------
export const CreateProjectInput = z.object({
  organizationId: IdSchema,
  name: NameSchema,
  slug: SlugSchema,
  description: z.string().trim().max(2000).default(''),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

export const UpdateProjectInput = z.object({
  name: NameSchema.optional(),
  description: z.string().trim().max(2000).optional(),
});

export const ProjectDto = z.object({
  id: z.string(),
  organizationId: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  role: RoleSchema,
  memberCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectDto = z.infer<typeof ProjectDto>;

export const ProjectMemberDto = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  avatarUrl: z.string().nullable(),
  role: RoleSchema,
  joinedAt: z.string(),
});
export type ProjectMemberDto = z.infer<typeof ProjectMemberDto>;

export const UpdateMemberRoleInput = z.object({ role: RoleSchema });

// ---------- invitations ----------
export const CreateInvitationInput = z.object({
  email: EmailSchema,
  role: RoleSchema.exclude(['OWNER']).default('DEVELOPER'),
});
export type CreateInvitationInput = z.infer<typeof CreateInvitationInput>;

export const InvitationDto = z.object({
  id: z.string(),
  email: z.string(),
  role: RoleSchema,
  status: z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']),
  expiresAt: z.string(),
  createdAt: z.string(),
  invitedBy: z.object({ id: z.string(), name: z.string() }),
});
export type InvitationDto = z.infer<typeof InvitationDto>;

/** Returned once, at creation: the raw token is never stored or shown again. */
export const CreatedInvitationDto = InvitationDto.extend({ acceptUrl: z.string() });
export type CreatedInvitationDto = z.infer<typeof CreatedInvitationDto>;

export const AcceptInvitationInput = z.object({ token: z.string().min(20).max(200) });

// ---------- activity / audit ----------
export const AuditLogDto = z.object({
  id: z.string(),
  action: z.string(),
  actor: z.object({ id: z.string(), name: z.string() }).nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  metadata: z.record(z.unknown()),
  createdAt: z.string(),
});
export type AuditLogDto = z.infer<typeof AuditLogDto>;

// ---------- errors ----------
export const ApiErrorDto = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorDto = z.infer<typeof ApiErrorDto>;
