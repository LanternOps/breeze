/**
 * Role change, removal and admin MFA reset of a member, shared by
 * `routes/users.ts` and the partner-side `routes/orgUsers.ts` (#12683 spec
 * D5). Moved out of `routes/users.ts`; the `/users` routes behave as before,
 * except that a role change's audit row now also records the previous role.
 */
import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { jsonError } from '../../lib/jsonError';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { users, partnerUsers, organizationUsers } from '../../db/schema';
import { validateAssignableRole, assertCanManageTarget, type ScopeContext } from '../../services/roleAssignment';
import { userIsMfaProtected } from '../auth/helpers';
import { terminateUserRemoteSessions, TEARDOWN_FAILED } from '../../services/remoteSessionTeardown';
import { advanceUserEpochs, revokeAllRefreshFamilies, runPostCommitCleanup } from '../../services/authLifecycle';
import { resetAllFactorsAndInvalidate, sweepPendingFactorArtifacts } from '../../services/mfaFactorReset';
import { neutralizeUserIfOrphaned } from '../../services/userNeutralization';
import { assertNoMembershipOutsideScope, MembershipOutsideScopeError } from '../../services/membershipOutsideScope';
import { cancelPendingEmailChange } from '../../services/pendingEmailCancellation';
import { FullPartnerCallerChangedError } from '../../middleware/fullPartnerMembership';
import {
  getScopedMembership,
  lockAndVerifyScopedMembership,
  ScopedMembershipChangedError,
  writeUserAudit,
  type MemberManagementOptions,
} from './shared';

type MemberAuth = {
  user: { id: string; email?: string; name?: string };
  scope: string;
  partnerId: string | null;
  orgId: string | null;
};


/**
 * Remove a user's membership in the caller's tenant and, if it was their last
 * membership anywhere, neutralize the orphaned `users` row — in one
 * SYSTEM-scoped transaction.
 *
 * System scope (not the request scope) is required for the orphan check to see
 * cross-tenant memberships, and so the neutralize UPDATE can target a `users`
 * row whose org_id lies outside the caller's scope without RLS silently
 * dropping it (the #1375 0-row trap). Tenant safety is preserved by the
 * explicit membership-delete WHERE clause, scoped to the caller's own
 * partner/org from their authenticated context — exactly as the request-scoped
 * delete was before. The membership delete, epoch advance, refresh-family
 * revoke and orphan neutralize (incl. every MFA factor and passkey —
 * RMM-QA-166) all run in ONE `db.transaction` inside the system context so a
 * rollback undoes all of them together, and so the just-deleted membership is
 * visible to the orphan check.
 */
async function removeMembershipForScope(
  scopeContext: ScopeContext,
  userId: string,
  lockCaller?: MemberManagementOptions['lockCaller'],
): Promise<{ deleted: boolean }> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.transaction(async (tx) => {
        if (lockCaller) await lockCaller(tx);
        const deleted =
          scopeContext.scope === 'partner'
            ? await tx
                .delete(partnerUsers)
                .where(and(eq(partnerUsers.partnerId, scopeContext.partnerId), eq(partnerUsers.userId, userId)))
                .returning({ id: partnerUsers.id })
            : await tx
                .delete(organizationUsers)
                .where(and(eq(organizationUsers.orgId, scopeContext.orgId), eq(organizationUsers.userId, userId)))
                .returning({ id: organizationUsers.id });

        if (deleted.length === 0) {
          return { deleted: false };
        }

        // The epoch advance and family revoke below end every session of the
        // account, so the caller needs authority over all of its memberships.
        // Throws (rolling back the delete) when the target holds one outside
        // the caller's tenant.
        await assertNoMembershipOutsideScope(tx, userId, scopeContext);

        // D3 (RMM-QA-166): epochs → families → factor rows. Both epochs advance:
        // `auth` because the membership set changed, `mfa` because an orphan's
        // factors are about to be stripped (kills epoch-bound step-up grants and
        // pending logins by construction). neutralizeUserIfOrphaned runs LAST and
        // never bumps epochs itself, so there is exactly one bump per removal.
        await advanceUserEpochs(tx, userId, { auth: true, mfa: true });
        await revokeAllRefreshFamilies(tx, userId, 'membership-removed');
        await cancelPendingEmailChange(tx, userId);
        await neutralizeUserIfOrphaned(tx, userId);
        return { deleted: true };
      })
    )
  ).then(async (result) => {
    if (result.deleted) {
      // Belt, to the epoch advance's braces. The epoch bump above makes the
      // next revocation-lease renew fail (within ~25s), but that still leaves a
      // window where a removed member keeps live screen and keyboard control —
      // so tear their remote sessions down NOW as well. Post-commit: the
      // membership delete must be durable before the sessions are ended.
      const torn = await terminateUserRemoteSessions(userId);
      if (torn === TEARDOWN_FAILED) {
        console.error(
          `[users] Remote-session teardown FAILED after membership removal for user ${userId}; ` +
          'the permissions-epoch recheck remains the only cutoff.'
        );
      }
    }
    return result;
  });
}

/**
 * Change a user's role on their membership in the caller's tenant, advance
 * their auth epoch and durably revoke their refresh families — in one
 * SYSTEM-scoped transaction, the same shape as removeMembershipForScope.
 *
 * Without the epoch bump a role change (including a downgrade meant to end
 * privileged access) would leave any live MCP OAuth bearer minted under the
 * prior role authenticatable — the epoch is what `assertLiveOAuthUser` checks
 * at admission time.
 *
 * System scope is required because neither side-effect row is reachable from
 * the caller's request context: the target's `users` row is hidden when their
 * home org is another org, and `refresh_token_families` is visible only to
 * its own user or to system scope. Tenant safety comes from the explicit
 * membership WHERE clause, pinned to the caller's own partner/org, and the
 * epoch/family writes only run when that membership update matched.
 */
async function assignMembershipRoleForScope(
  scopeContext: ScopeContext,
  userId: string,
  roleId: string,
  lockCaller?: MemberManagementOptions['lockCaller'],
): Promise<{ updated: boolean }> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.transaction(async (tx) => {
        if (lockCaller) await lockCaller(tx);
        const rows =
          scopeContext.scope === 'partner'
            ? await tx
                .update(partnerUsers)
                .set({ roleId })
                .where(and(eq(partnerUsers.partnerId, scopeContext.partnerId), eq(partnerUsers.userId, userId)))
                .returning({ id: partnerUsers.id })
            : await tx
                .update(organizationUsers)
                .set({ roleId })
                .where(and(eq(organizationUsers.orgId, scopeContext.orgId), eq(organizationUsers.userId, userId)))
                .returning({ id: organizationUsers.id });

        if (rows.length === 0) {
          return { updated: false };
        }

        // Same account-wide sign-out as removal; same authority requirement.
        await assertNoMembershipOutsideScope(tx, userId, scopeContext);

        await advanceUserEpochs(tx, userId, { auth: true });
        await revokeAllRefreshFamilies(tx, userId, 'role-changed');
        return { updated: true };
      })
    )
  );
}

type Refusal = { refused: string; status: 403 | 409 };

function refusalOf(err: unknown): Refusal | null {
  if (err instanceof MembershipOutsideScopeError) return { refused: err.message, status: 403 };
  if (err instanceof FullPartnerCallerChangedError) return { refused: err.message, status: 409 };
  return null;
}

/** removeMembershipForScope, with the account-wide authority refusal and the
 * D1 caller re-check as values. */
async function removeMembershipOrRefuse(
  scopeContext: ScopeContext,
  userId: string,
  lockCaller?: MemberManagementOptions['lockCaller'],
): Promise<{ deleted: boolean } | Refusal> {
  try {
    return await removeMembershipForScope(scopeContext, userId, lockCaller);
  } catch (err) {
    const refusal = refusalOf(err);
    if (refusal) return refusal;
    throw err;
  }
}

/** assignMembershipRoleForScope, with the same refusals as values. */
async function assignMembershipRoleOrRefuse(
  scopeContext: ScopeContext,
  userId: string,
  roleId: string,
  lockCaller?: MemberManagementOptions['lockCaller'],
): Promise<{ updated: boolean } | Refusal> {
  try {
    return await assignMembershipRoleForScope(scopeContext, userId, roleId, lockCaller);
  } catch (err) {
    const refusal = refusalOf(err);
    if (refusal) return refusal;
    throw err;
  }
}

/**
 * Belt for a role or organization-access change, matching the one in
 * `removeMembershipForScope`.
 *
 * The `organization_users` / `partner_users` UPDATE already advances the
 * target's `permissions_epoch` by trigger, so the next revocation-lease renew
 * (within ~25s) ends any live remote session. Ending it immediately closes that
 * window: a role or org-access change is often exactly the moment somebody's
 * remote-control rights were meant to stop.
 *
 * Best-effort by design — a teardown failure is logged (and reported to Sentry
 * inside the service) but never fails the change, which has already
 * committed.
 */
export async function terminateRemoteSessionsAfterAccessChange(userId: string): Promise<void> {
  try {
    const torn = await terminateUserRemoteSessions(userId);
    if (torn === TEARDOWN_FAILED) {
      console.error(
        `[users] Remote-session teardown FAILED after access change for user ${userId}; ` +
        'the permissions-epoch recheck remains the only cutoff.'
      );
    }
  } catch (err) {
    console.error(`[users] Remote-session teardown threw after access change for user ${userId}:`, err);
  }
}

export async function handleRemoveMember(
  c: Context,
  auth: MemberAuth,
  scopeContext: ScopeContext,
  userId: string,
  opts: MemberManagementOptions,
) {

  // Rank + scope check against the target's CURRENT membership, before any
  // deletion side effect. Without this, a lower-ranked or site-restricted
  // admin could remove a higher-ranked or out-of-reach admin.
  const targetForDelete = await getScopedMembership(userId, scopeContext);
  if (!targetForDelete) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }
  const deleteManageError = await assertCanManageTarget(c, auth, scopeContext, {
    roleId: targetForDelete.roleId,
    isSystem: targetForDelete.roleIsSystem,
    siteIds: targetForDelete.siteIds,
  });
  if (deleteManageError) {
    return c.json({ error: deleteManageError }, 403);
  }

  const removal = await removeMembershipOrRefuse(scopeContext, userId, opts.lockCaller);
  if ('refused' in removal) {
    return c.json({ error: removal.refused }, removal.status);
  }

  if (!removal.deleted) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  writeUserAudit(c, auth, scopeContext, {
    action: 'user.remove',
    resourceId: userId,
    details: { scope: scopeContext.scope, ...opts.auditDetails }
  });
  // Task 9: the epoch bump + durable refresh-family revocation already
  // committed inside removeMembershipForScope's transaction. This runs
  // the hot-path cleanup (Redis token cutoff, permission-cache clear,
  // OAuth-artifact revocation) after that commit.
  await runPostCommitCleanup(userId);
  await sweepPendingFactorArtifacts(userId);

  return c.json({ success: true });
}

export async function handleResetMemberMfa(
  c: Context,
  auth: MemberAuth,
  scopeContext: ScopeContext,
  userId: string,
  opts: MemberManagementOptions,
) {

  if (userId === auth.user.id) {
    return c.json(
      { error: 'Use the self-service MFA disable flow to remove your own second factor' },
      400
    );
  }

  // Tenant boundary: getScopedMembership only resolves a target that has a
  // membership in the caller's org/partner, so an admin cannot reset a user
  // outside their tenant. It reads the membership row, never `users`, so a
  // member homed in another org is still found under org-scoped RLS.
  const record = await getScopedMembership(userId, scopeContext);
  if (!record) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  // Rank + scope check: a lower-ranked or site-restricted admin must not be
  // able to strip a higher-ranked or out-of-reach admin's second factor.
  const mfaResetManageError = await assertCanManageTarget(c, auth, scopeContext, {
    roleId: record.roleId,
    isSystem: record.roleIsSystem,
    siteIds: record.siteIds,
  });
  if (mfaResetManageError) {
    return c.json({ error: mfaResetManageError }, 403);
  }

  // RMM-QA-166 (D6): the gate is the factor INVENTORY, not `users.mfa_enabled`.
  // userIsMfaProtected = mfa_enabled OR a live user_passkeys row — the same
  // predicate every enrollment gate uses. A passkey-only leftover (enabled
  // flag already cleared, passkey rows still present) must be resettable,
  // otherwise the account stays "protected" by a credential nobody holds.
  //
  // The read MUST escape the request's tenant context (same escape the
  // `mfaProtected` list read uses above). `userIsMfaProtected` asks for a
  // system context internally, but `withSystemDbAccessContext` JOINS an open
  // context rather than escalating it (db/index.ts: `withDbAccessContext`
  // short-circuits when a store exists), and `user_passkeys` RLS is
  // `user_id = breeze_current_user_id() OR scope = 'system'`. Called bare
  // from inside the admin's partner context the passkey half of the OR
  // therefore counts ZERO for any target but the caller — the gate would
  // silently collapse back to the `mfa_enabled` column it is meant to
  // replace, and a passkey-only leftover would still be refused with 400.
  const targetIsMfaProtected = await runOutsideDbContext(() => userIsMfaProtected(userId));
  if (!targetIsMfaProtected) {
    return c.json({ error: 'MFA is not enabled for this user' }, 400);
  }

  // Cross-user write: clear EVERY factor (TOTP secret, method, recovery
  // codes, phone, and all passkey rows) + advance mfa_epoch (kills the
  // target's live access/refresh JWTs and epoch-bound step-up grants) +
  // revoke refresh families + post-commit token/OAuth cutoff + remote-session
  // teardown + pending-artifact sweep. The composite runs under system
  // context — the target's `refresh_token_families` and `user_passkeys` rows
  // are user-scoped RLS and the admin's ambient context would write zero of
  // them (see services/mfaFactorReset.ts).
  //
  // lockTarget makes the rank + scope check above atomic with the reset: the
  // membership row is locked first in the same transaction and must still
  // carry the role/site allowlist that was checked, else nothing is written.
  const lockedTarget: { email: string | null } = { email: null };
  let result: Awaited<ReturnType<typeof resetAllFactorsAndInvalidate>>;
  try {
    result = await resetAllFactorsAndInvalidate(userId, 'admin-mfa-reset', {
      lockTarget: async (tx) => {
        // D1: the caller's membership first, then the target's (spec §5).
        if (opts.lockCaller) await opts.lockCaller(tx);
        await lockAndVerifyScopedMembership(tx, userId, scopeContext, record);
        // Every factor on the account is cleared, so the caller needs
        // authority over all of the target's memberships, not just this one.
        await assertNoMembershipOutsideScope(tx, userId, scopeContext);
        const [target] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        lockedTarget.email = target?.email ?? null;
      },
    });
  } catch (err) {
    if (err instanceof ScopedMembershipChangedError) {
      return err.removed
        ? jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found')
        : c.json({ error: 'User membership changed; retry the reset' }, 409);
    }
    const refusal = refusalOf(err);
    if (refusal) {
      return c.json({ error: refusal.refused }, refusal.status);
    }
    throw err;
  }
  const { inventory } = result;

  writeUserAudit(c, auth, scopeContext, {
    action: 'user.mfa_reset',
    resourceId: userId,
    resourceName: lockedTarget.email ?? undefined,
    details: {
      method: inventory.previousMethod ?? (inventory.passkeysDeleted > 0 ? 'passkey' : 'totp'),
      factors: {
        totp: inventory.hadTotp,
        sms: inventory.hadSms,
        recoveryCodes: inventory.hadRecoveryCodes,
        phone: inventory.hadPhone,
        passkeys: inventory.passkeys
      },
      passkeysDeleted: inventory.passkeysDeleted,
      mfaEpoch: result.mfaEpoch,
      teardownFailed: result.remoteSessionsTerminated === TEARDOWN_FAILED,
      pendingSweepOk: result.pendingSweepOk,
      ...opts.auditDetails,
    }
  });

  return c.json({ success: true, message: 'MFA reset for user' });
}

export async function handleAssignMemberRole(
  c: Context,
  auth: MemberAuth,
  scopeContext: ScopeContext,
  userId: string,
  roleId: string,
  opts: MemberManagementOptions,
) {

  if (userId === auth.user.id) {
    return c.json({ error: 'Self role assignment is not allowed' }, 403);
  }

  // Rank + scope check against the target's CURRENT role, before checking
  // whether the NEW role is one the caller may assign. Without this, a
  // lower-ranked or site-restricted admin could promote/demote a
  // higher-ranked or out-of-reach admin as long as the new role itself was
  // within their own ceiling.
  const targetForRoleAssign = await getScopedMembership(userId, scopeContext);
  if (!targetForRoleAssign) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }
  const roleAssignManageError = await assertCanManageTarget(c, auth, scopeContext, {
    roleId: targetForRoleAssign.roleId,
    isSystem: targetForRoleAssign.roleIsSystem,
    siteIds: targetForRoleAssign.siteIds,
  });
  if (roleAssignManageError) {
    return c.json({ error: roleAssignManageError }, 403);
  }

  const role = await opts.resolveRole(roleId);
  if (!role) {
    return c.json({ error: 'Invalid role for this scope' }, 400);
  }
  const rolePermissionError = await validateAssignableRole(c, auth, role);
  if (rolePermissionError) {
    return c.json({ error: rolePermissionError }, 403);
  }

  const assignment = await assignMembershipRoleOrRefuse(scopeContext, userId, roleId, opts.lockCaller);
  if ('refused' in assignment) {
    return c.json({ error: assignment.refused }, assignment.status);
  }

  if (!assignment.updated) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  writeUserAudit(c, auth, scopeContext, {
    action: 'user.role.assign',
    resourceId: userId,
    details: {
      roleId,
      roleName: role.name,
      scope: scopeContext.scope,
      previousRoleId: targetForRoleAssign.roleId,
      previousRoleName: targetForRoleAssign.roleName,
      ...opts.auditDetails,
    }
  });
  // Post-commit cleanup: Redis token cutoff, permission-cache clear, and
  // OAuth-artifact revocation (the bearer path the epoch bump alone does
  // not reach out-of-band).
  await runPostCommitCleanup(userId);
  await terminateRemoteSessionsAfterAccessChange(userId);

  return c.json({ success: true });
}
