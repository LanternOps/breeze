/**
 * POST /users/:id/move-to-org — move a partner team member into one of the
 * partner's organizations (#12683, spec
 * `docs/superpowers/specs/security-auth/2026-11-28-partner-managed-org-members-design.md`,
 * D6). Mounted at `/users`, ahead of `userRoutes`.
 *
 * Gates (D2): partner scope → interactive session → full-partner membership →
 * `users:invite` and `users:delete` → MFA. While ENABLE_2FA is on, a single-use
 * `user_move_org` step-up grant bound to { userId, orgId, roleId, siteIds }.
 *
 * The pre-checks write nothing. The transaction (`services/userMoveToOrg.ts`)
 * locks both people's memberships, then both `users` rows, re-checks the
 * refusals and the step-up, and swaps the membership. Sign-out, OAuth sweep,
 * remote-session teardown, the audit rows and then the ticket-assignee
 * re-check run after commit.
 *
 * Audit (D7): `user.move_to_org.source` on the partner axis with the
 * partner-internal details, `user.move_to_org.target` on the target org with
 * only what concerns it, one `api_key.revoke` per revoked key on the key's own
 * org, and `user.move_to_org.refused` on the partner axis for a refused move
 * (not for the first, grant-less request of a step-up flow).
 */
import { Hono, type Context } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { zValidator } from '../lib/validation';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  authMiddleware,
  requireInteractiveSession,
  requireMfa,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../middleware/auth';
import { requireFullPartnerMembership } from '../middleware/fullPartnerMembership';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import {
  assertCanManageTarget,
  getOrgRoleForPartnerCaller,
  validateAssignableRole,
} from '../services/roleAssignment';
import { resolvePartnerFocusedOrgId, type RoleAuth } from '../services/roleDirectory';
import { getUserEpochs } from '../services/authEpochs';
import {
  canonicalId,
  canonicalIds,
  userMoveOrgResourceDigest,
  validateStepUpGrant,
  type StepUpGrantBinding,
} from '../services/mfaStepUpGrant';
import { ENABLE_2FA } from './auth/schemas';
import { runPostCommitCleanup } from '../services/authLifecycle';
import { terminateUserRemoteSessions, TEARDOWN_FAILED } from '../services/remoteSessionTeardown';
import { createAuditLogAsync } from '../services/auditService';
import { getTrustedClientIpOrUndefined } from '../services/clientIp';
import { isTransientLockError, retryOnTransientLockError } from '../utils/pgErrors';
import {
  assertMoveTargetEligible,
  moveUserToOrgInTransaction,
  readTargetAccount,
  refuse,
  revalidateMovedUserTickets,
  UserMoveRefusedError,
  type MoveRefusalPhase,
  type MoveToOrgResult,
} from '../services/userMoveToOrg';
import { getScopedMembership, writeUserAudit } from './userMembers/shared';

export const userMoveToOrgRoutes = new Hono();

userMoveToOrgRoutes.use('*', authMiddleware);

export const MOVE_TO_ORG_LOCK_ATTEMPTS = 3;

const paramSchema = z.object({ id: z.string().guid() });

export const moveToOrgSchema = z.object({
  orgId: z.string().guid(),
  roleId: z.string().guid(),
  siteIds: z.array(z.string().guid()).optional(),
  stepUpGrant: z.string().guid().optional(),
}).strict();

type PartnerAuth = {
  user: { id: string; email?: string; name?: string };
  scope: string;
  partnerId: string | null;
  orgId: string | null;
  token?: { sid?: string; aep?: number; mep?: number };
};

function requestMeta(c: Context) {
  return { ipAddress: getTrustedClientIpOrUndefined(c), userAgent: c.req.header('user-agent') };
}

/** One partner-axis row for a refused move (D7). */
function auditRefusal(
  c: Context,
  auth: PartnerAuth,
  input: { userId: string; orgId: string },
  err: UserMoveRefusedError,
  phase: MoveRefusalPhase,
): void {
  createAuditLogAsync({
    partnerId: auth.partnerId!,
    actorId: auth.user.id,
    actorEmail: auth.user.email,
    action: 'user.move_to_org.refused',
    resourceType: 'user',
    resourceId: input.userId,
    details: { orgId: input.orgId, code: err.reason, phase, actorScope: 'partner' },
    ...requestMeta(c),
    result: 'failure',
  });
}

function refusalResponse(c: Context, err: UserMoveRefusedError) {
  return c.json({ error: err.message, code: err.code, ...err.extra }, err.status);
}

userMoveToOrgRoutes.post(
  '/:id/move-to-org',
  requireScope('partner'),
  requireInteractiveSession(),
  requireFullPartnerMembership(),
  requirePermission(PERMISSIONS.USERS_INVITE.resource, PERMISSIONS.USERS_INVITE.action),
  requirePermission(PERMISSIONS.USERS_DELETE.resource, PERMISSIONS.USERS_DELETE.action),
  requireMfa(),
  zValidator('param', paramSchema),
  zValidator('json', moveToOrgSchema),
  async (c) => {
    const auth = c.get('auth') as PartnerAuth;
    const permissions = c.get('permissions') as UserPermissions;
    const body = c.req.valid('json');
    const userId = canonicalId(c.req.valid('param').id);
    const orgId = canonicalId(body.orgId);
    const roleId = canonicalId(body.roleId);
    const requestedSiteIds = body.siteIds === undefined ? undefined : [...new Set(canonicalIds(body.siteIds))].sort();
    const partnerId = auth.partnerId!;
    const caller = { userId: auth.user.id, partnerId, roleId: permissions.roleId };
    const subject = { userId, orgId };

    // ----- pre-checks: no writes, no locks -----
    let checkedTargetRoleId: string;
    let roleName: string;
    let previousPartnerRoleName: string;
    let grantBinding: StepUpGrantBinding | null = null;
    try {
      if (userId === caller.userId) throw refuse.self();
      if (requestedSiteIds !== undefined && requestedSiteIds.length === 0) throw refuse.sitesEmpty();

      const membership = await getScopedMembership(userId, { scope: 'partner', partnerId });
      if (!membership) throw refuse.targetNotFound();
      checkedTargetRoleId = membership.roleId;
      previousPartnerRoleName = membership.roleName;

      await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
        const account = await readTargetAccount(db, userId);
        if (!account) throw refuse.targetNotFound();
        await assertMoveTargetEligible(db, account, { userId, partnerId, orgId });
      }));

      const rankError = await assertCanManageTarget(c, auth, { scope: 'partner', partnerId }, {
        roleId: membership.roleId,
        isSystem: membership.roleIsSystem,
      });
      if (rankError) throw refuse.outranked(rankError);

      const resolvedOrgId = await resolvePartnerFocusedOrgId(auth as unknown as RoleAuth, orgId);
      if (!resolvedOrgId) throw refuse.orgNotFound();

      const role = await getOrgRoleForPartnerCaller(roleId, { orgId });
      if (!role) throw refuse.roleInvalid();
      const ceilingError = await validateAssignableRole(c, auth, role);
      if (ceilingError) throw refuse.roleAboveCeiling(ceilingError);
      roleName = role.name;

      if (ENABLE_2FA) {
        const epochs = await getUserEpochs(auth.user.id);
        const sid = auth.token?.sid;
        if (!epochs || !sid) return c.json({ error: 'Service temporarily unavailable' }, 503);
        grantBinding = {
          userId: auth.user.id,
          operation: 'user_move_org',
          authEpoch: epochs.authEpoch,
          mfaEpoch: epochs.mfaEpoch,
          sid,
          resourceDigest: userMoveOrgResourceDigest({ userId, orgId, roleId, siteIds: requestedSiteIds ?? null }),
        };
        // Missing, stale and mismatched grants get one answer (D2).
        if (!body.stepUpGrant || !(await validateStepUpGrant(body.stepUpGrant, grantBinding))) {
          throw refuse.stepUp();
        }
      }
    } catch (err) {
      if (!(err instanceof UserMoveRefusedError)) throw err;
      // The grant-less first request of a step-up flow is not a refused move.
      if (!(err.reason === 'step_up_refused' && !body.stepUpGrant)) auditRefusal(c, auth, subject, err, 'precheck');
      return refusalResponse(c, err);
    }

    // ----- the move -----
    const moveId = randomUUID();
    const consumption = { consumed: false };
    let moved: MoveToOrgResult;
    try {
      moved = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
        retryOnTransientLockError('users.moveToOrg', () => db.transaction((tx) => moveUserToOrgInTransaction(tx, {
          caller,
          auth: c.get('auth') as AuthContext,
          userId,
          orgId,
          roleId,
          siteIds: requestedSiteIds,
          checkedTargetRoleId,
          stepUp: grantBinding ? { grantId: body.stepUpGrant!, binding: grantBinding, consumption } : null,
        })), { attempts: MOVE_TO_ORG_LOCK_ATTEMPTS })
      ));
    } catch (err) {
      const refusal = err instanceof UserMoveRefusedError
        ? err
        : isTransientLockError(err) ? refuse.busy() : null;
      if (!refusal) throw err;
      auditRefusal(c, auth, subject, refusal, 'locked');
      return refusalResponse(c, refusal);
    }

    // ----- after commit -----
    const cleanup = await runPostCommitCleanup(userId);
    let teardownFailed = false;
    try {
      teardownFailed = (await terminateUserRemoteSessions(userId)) === TEARDOWN_FAILED;
    } catch (err) {
      teardownFailed = true;
      console.error(`[users] Remote-session teardown threw after move for user ${userId}:`, err);
    }
    if (teardownFailed) {
      console.error(
        `[users] Remote-session teardown FAILED after move for user ${userId}; ` +
        'the permissions-epoch recheck remains the only cutoff.'
      );
    }

    // The audit rows go out before the ticket loop below: a process that stops
    // in the loop must not leave a saved move unaudited.
    const common = {
      moveId,
      orgId,
      roleId,
      roleName,
      siteIds: moved.siteIds,
      stepUp: grantBinding ? 'grant' : 'disabled_2fa',
      redisOk: cleanup.redisOk,
      oauthOk: cleanup.oauthOk,
      teardownFailed,
      actorScope: 'partner',
    };
    // Source: the partner axis (org_id NULL), with what only the partner may read.
    writeUserAudit(c, { ...auth, orgId: null, partnerId }, null, {
      action: 'user.move_to_org.source',
      resourceId: userId,
      details: {
        ...common,
        previousPartnerRoleId: moved.previousPartnerRoleId,
        previousPartnerRoleName,
        previousOrgAccess: moved.previousOrgAccess,
        previousOrgIds: moved.previousOrgIds,
        previousUsersOrgId: moved.previousUsersOrgId,
        revokedApiKeys: moved.revokedApiKeys.map(({ id, orgId: keyOrgId, keyPrefix }) => ({ id, orgId: keyOrgId, keyPrefix })),
        liveServicePrincipalKeys: moved.liveServicePrincipalKeys,
      },
    });
    // Target: the org's own log. No other org of the partner is named here.
    writeUserAudit(c, auth, { scope: 'organization', orgId }, {
      action: 'user.move_to_org.target',
      resourceId: userId,
      details: {
        ...common,
        revokedApiKeyCount: moved.revokedApiKeys.filter((k) => k.orgId === orgId).length,
      },
    });
    for (const key of moved.revokedApiKeys) {
      createAuditLogAsync({
        orgId: key.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'api_key.revoke',
        resourceType: 'api_key',
        resourceId: key.id,
        resourceName: key.name,
        details: { keyPrefix: key.keyPrefix, reason: 'moved-to-org', moveId },
        ...requestMeta(c),
        result: 'success',
      });
    }

    await revalidateMovedUserTickets(userId, { partnerId, orgId, actorId: auth.user.id });

    return c.json({ userId, orgId, roleId, siteIds: moved.siteIds });
  }
);
