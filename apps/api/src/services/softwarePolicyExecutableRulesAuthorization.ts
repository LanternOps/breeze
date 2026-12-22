import type { Context } from 'hono';
import { hasSatisfiedMfa, type AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from './permissions';
import {
  willChangePamGovernedExecutableRules,
  type SoftwarePolicyExecutableGovernancePatch,
  type SoftwarePolicyExecutableGovernanceStored,
} from './softwarePolicyExecutableRulesDecision';

export {
  willChangePamGovernedExecutableRules,
  type SoftwarePolicyExecutableGovernancePatch,
  type SoftwarePolicyExecutableGovernanceStored,
};

/**
 * PAM-governed executable-rules authorization.
 *
 * #5480 moved PAM approval and policy authority to `pam:approve` /
 * `pam:manage_policy`. Software-policy writes, however, are still gated only
 * on `devices:write` + `requireMfa()` + the org-wide-governance site ceiling.
 * A policy's `rules.executable[]` (sha256 / signer / publisher / pathGlob) in
 * `mode:'allowlist'` or `'blocklist'` feeds directly into the PAM bridge's
 * auto-approve/auto-deny evaluation, so setting or arming those rules
 * through this route also requires `pam:manage_policy`, the authority #5480
 * concentrated there.
 *
 * This assertion is evaluated over the POST-WRITE merged state (stored row
 * overlaid with the request body), mirroring `softwarePolicyAuthorization.ts`,
 * so editing the rules or mode of an already-governing policy is gated too,
 * and so is any write that brings stored executable rules back into force
 * (setting an inactive or deleted policy active again).
 */

export const EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE =
  'MFA is required to change PAM executable allow/deny rules (rules.executable[]) on a software policy.';

/**
 * The same decision for the AI/MCP tools that write software policies directly
 * (they do not run through the HTTP route), judged against the person behind
 * the session. Returns the refusal message, or null when the write may go on.
 * An autonomous agent or flow run has no pam.manage_policy grant of its own and
 * is refused explicitly.
 */
export async function aiCallerExecutableRulesRefusal(
  auth: AuthContext,
  stored: SoftwarePolicyExecutableGovernanceStored | null,
  patch: SoftwarePolicyExecutableGovernancePatch
): Promise<string | null> {
  if (!willChangePamGovernedExecutableRules(stored, patch)) return null;
  return (await aiCallerPamManagePolicyRefusal(auth, EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE))?.error ?? null;
}

/**
 * The person-behind-the-session check for an AI/MCP write that puts PAM
 * executable rules into force: `pam.manage_policy` on the person's role and a
 * satisfied MFA claim. An autonomous agent or flow run is refused. Returns the
 * coded refusal, or null when the write may go on. Shared by the software
 * policy tools and the configuration-policy doors.
 */
export async function aiCallerPamManagePolicyRefusal(
  auth: AuthContext,
  deniedMessage: string,
): Promise<{ error: string; code: 'PAM_MANAGE_POLICY_REQUIRED' | 'MFA_REQUIRED' } | null> {
  const denied = { error: deniedMessage, code: 'PAM_MANAGE_POLICY_REQUIRED' as const };
  if (isAutomationPrincipal(auth)) return denied;

  const perms = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  });
  if (!perms || !hasPermission(
    perms,
    PERMISSIONS.PAM_MANAGE_POLICY.resource,
    PERMISSIONS.PAM_MANAGE_POLICY.action
  )) {
    return denied;
  }
  if (!hasSatisfiedMfa(auth)) return { error: EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE, code: 'MFA_REQUIRED' };
  return null;
}

export const EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE =
  'Setting, changing or re-activating PAM executable allow/deny rules (rules.executable[]) requires the '
  + 'pam.manage_policy permission, separate from devices.write.';

/**
 * Returns `null` when the write is allowed, or the 403/401 `Response` the
 * handler must return when it is not:
 *
 *   const denied = await assertMayManageExecutableRules(c, stored, patch);
 *   if (denied) return denied;
 */
export async function assertMayManageExecutableRules(
  c: Context,
  stored: SoftwarePolicyExecutableGovernanceStored | null,
  patch: SoftwarePolicyExecutableGovernancePatch
): Promise<Response | null> {
  if (!willChangePamGovernedExecutableRules(stored, patch)) return null;

  const auth = c.get('auth');
  if (!auth) {
    return c.json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' }, 401);
  }

  // `requirePermission` populates this ahead of both current handlers. A
  // missing value means this assertion runs off a route that never resolved
  // permissions — fail closed.
  const perms = c.get('permissions') as UserPermissions | undefined;
  if (!perms || !hasPermission(
    perms,
    PERMISSIONS.PAM_MANAGE_POLICY.resource,
    PERMISSIONS.PAM_MANAGE_POLICY.action
  )) {
    return c.json({
      error: EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE,
      code: 'PAM_MANAGE_POLICY_REQUIRED',
    }, 403);
  }

  if (!hasSatisfiedMfa(auth)) {
    return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
  }

  return null;
}
