/**
 * Partner-side management of one organization's members (#12683, spec
 * `docs/superpowers/specs/security-auth/2026-11-28-partner-managed-org-members-design.md`,
 * D1–D5). Mounted at `/orgs`, so the paths are `/orgs/:orgId/users/*`. Not to
 * be confused with `/client-ai/orgs/:orgId/users`, which lists the org's
 * Entra portal users.
 *
 * The handlers are the ones `/users` runs (`./userMembers`), at organization
 * scope, with three differences:
 *  - the gate is a full-access partner membership (D1), with no
 *    `accessibleOrgIds` skip and no self-service exemptions;
 *  - the role resolver is `getOrgRoleForPartnerCaller` (D3);
 *  - each write transaction first re-reads the caller's membership under a
 *    `FOR SHARE` lock (`lockFullPartnerCaller`), so a concurrent downgrade
 *    of the caller answers 409.
 *
 * Refusals write no audit row, as on `/users`.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { jsonError } from '../lib/jsonError';
import {
  authMiddleware,
  requireInteractiveSession,
  requireMfa,
  requirePermission,
  requireScope,
} from '../middleware/auth';
import { lockFullPartnerCaller, requireFullPartnerMembership } from '../middleware/fullPartnerMembership';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { getOrgRoleForPartnerCaller, type ScopeContext } from '../services/roleAssignment';
import { resolvePartnerFocusedOrgId, type RoleAuth } from '../services/roleDirectory';
import { listScopedUsers } from '../services/userDirectory';
import { handleInvite, handleResendInvite } from './userMembers/invite';
import { handleAssignMemberRole, handleRemoveMember, handleResetMemberMfa } from './userMembers/manage';
import type { MemberManagementOptions } from './userMembers/shared';

export const orgUserRoutes = new Hono();

orgUserRoutes.use('*', authMiddleware);

// D2 order: scope → interactive session → full-partner gate → permission → MFA → body.
const gates = [requireScope('partner'), requireInteractiveSession(), requireFullPartnerMembership()] as const;

const orgParamSchema = z.object({ orgId: z.string().guid() });
const memberParamSchema = z.object({ orgId: z.string().guid(), userId: z.string().guid() });

// .strict(): orgAccess, orgIds and deviceGroupIds are 400, as is anything else.
const orgInviteSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(255),
  roleId: z.string().guid(),
  siteIds: z.array(z.string().guid()).optional(),
}).strict();

const assignRoleSchema = z.object({ roleId: z.string().guid() }).strict();

type PartnerAuth = {
  user: { id: string; email?: string; name?: string };
  scope: string;
  partnerId: string | null;
  orgId: string | null;
};

/**
 * The org the path names, when it is one the caller reaches (`canAccessOrg`)
 * and not a hidden org type; else null, which every route answers with 404
 * before any write.
 */
async function resolveTargetOrg(
  c: Context,
  orgId: string,
): Promise<Extract<ScopeContext, { scope: 'organization' }> | null> {
  const resolved = await resolvePartnerFocusedOrgId(c.get('auth') as RoleAuth, orgId);
  return resolved ? { scope: 'organization', orgId: resolved } : null;
}

function orgNotFound(c: Context) {
  return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Organization not found');
}

/** The resolver, the D1 re-check and the audit marker for one request. */
function partnerCallerOptions(c: Context, orgId: string): MemberManagementOptions {
  const auth = c.get('auth') as PartnerAuth;
  const permissions = c.get('permissions') as UserPermissions;
  const caller = { userId: auth.user.id, partnerId: auth.partnerId!, roleId: permissions.roleId };
  return {
    resolveRole: (roleId) => getOrgRoleForPartnerCaller(roleId, { orgId }),
    lockCaller: (tx) => lockFullPartnerCaller(tx, caller),
    auditDetails: { actorScope: 'partner' },
  };
}

orgUserRoutes.get(
  '/:orgId/users',
  ...gates,
  requirePermission(PERMISSIONS.USERS_READ.resource, PERMISSIONS.USERS_READ.action),
  zValidator('param', orgParamSchema),
  async (c) => {
    const scopeContext = await resolveTargetOrg(c, c.req.valid('param').orgId);
    if (!scopeContext) return orgNotFound(c);
    return c.json({ data: await listScopedUsers(scopeContext) });
  }
);

orgUserRoutes.post(
  '/:orgId/users/invite',
  ...gates,
  requirePermission(PERMISSIONS.USERS_INVITE.resource, PERMISSIONS.USERS_INVITE.action),
  requireMfa(),
  zValidator('param', orgParamSchema),
  zValidator('json', orgInviteSchema),
  async (c) => {
    const scopeContext = await resolveTargetOrg(c, c.req.valid('param').orgId);
    if (!scopeContext) return orgNotFound(c);
    const auth = c.get('auth') as PartnerAuth;
    return handleInvite(c, auth, scopeContext, c.req.valid('json'), {
      ...partnerCallerOptions(c, scopeContext.orgId),
      partnerInviter: { userId: auth.user.id, partnerId: auth.partnerId! },
    });
  }
);

orgUserRoutes.post(
  '/:orgId/users/:userId/resend-invite',
  ...gates,
  requirePermission(PERMISSIONS.USERS_INVITE.resource, PERMISSIONS.USERS_INVITE.action),
  requireMfa(),
  zValidator('param', memberParamSchema),
  async (c) => {
    const { orgId, userId } = c.req.valid('param');
    const scopeContext = await resolveTargetOrg(c, orgId);
    if (!scopeContext) return orgNotFound(c);
    const auth = c.get('auth') as PartnerAuth;
    return handleResendInvite(c, auth, scopeContext, userId, partnerCallerOptions(c, scopeContext.orgId));
  }
);

orgUserRoutes.post(
  '/:orgId/users/:userId/role',
  ...gates,
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  requireMfa(),
  zValidator('param', memberParamSchema),
  zValidator('json', assignRoleSchema),
  async (c) => {
    const { orgId, userId } = c.req.valid('param');
    const scopeContext = await resolveTargetOrg(c, orgId);
    if (!scopeContext) return orgNotFound(c);
    const auth = c.get('auth') as PartnerAuth;
    return handleAssignMemberRole(
      c, auth, scopeContext, userId, c.req.valid('json').roleId, partnerCallerOptions(c, scopeContext.orgId),
    );
  }
);

orgUserRoutes.delete(
  '/:orgId/users/:userId',
  ...gates,
  requirePermission(PERMISSIONS.USERS_DELETE.resource, PERMISSIONS.USERS_DELETE.action),
  requireMfa(),
  zValidator('param', memberParamSchema),
  async (c) => {
    const { orgId, userId } = c.req.valid('param');
    const scopeContext = await resolveTargetOrg(c, orgId);
    if (!scopeContext) return orgNotFound(c);
    const auth = c.get('auth') as PartnerAuth;
    return handleRemoveMember(c, auth, scopeContext, userId, partnerCallerOptions(c, scopeContext.orgId));
  }
);

orgUserRoutes.post(
  '/:orgId/users/:userId/mfa/reset',
  ...gates,
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  requireMfa(),
  zValidator('param', memberParamSchema),
  async (c) => {
    const { orgId, userId } = c.req.valid('param');
    const scopeContext = await resolveTargetOrg(c, orgId);
    if (!scopeContext) return orgNotFound(c);
    const auth = c.get('auth') as PartnerAuth;
    return handleResetMemberMfa(c, auth, scopeContext, userId, partnerCallerOptions(c, scopeContext.orgId));
  }
);
