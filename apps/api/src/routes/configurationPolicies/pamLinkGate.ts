import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { PAM_LINK_MANAGE_POLICY_MESSAGE, PAM_LINK_REFUSAL_CODE } from '../../services/configPolicyPamLink';

/**
 * A `pam` feature link decides whether the devices a policy reaches capture
 * elevation requests. Writing one, and every write that brings one into force
 * on devices, needs `pam.manage_policy` with MFA, the same as the PAM policy
 * routes (routes/pam.ts: requirePamManagePolicy + requireMfa). Fail closed when
 * permissions were not resolved. The doors are listed in
 * services/configPolicyPamLink.ts.
 */
export type PamLinkGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkPamLinkWriteAllowed(auth: AuthContext, perms: UserPermissions | undefined): PamLinkGateResult {
  if (!perms || !hasPermission(perms, PERMISSIONS.PAM_MANAGE_POLICY.resource, PERMISSIONS.PAM_MANAGE_POLICY.action)) {
    return { allowed: false, body: { error: PAM_LINK_MANAGE_POLICY_MESSAGE, code: PAM_LINK_REFUSAL_CODE } };
  }
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

type LinkLike = { featureType: string };
export type PamLinkPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<LinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<LinkLike> | null } | null;
};

const carriesPam = (links: ReadonlyArray<LinkLike> | null | undefined): boolean =>
  !!links?.some((l) => l.featureType === 'pam');

/**
 * True when a `pam` link is in effect on a loaded policy: its own, else the
 * one it inherits whole from its parent. A parent that is set but could not be
 * resolved fails CLOSED: "can't tell" must not read as "no parent".
 */
export function policyCarriesPamLink(policy: PamLinkPolicyLike): boolean {
  if (carriesPam(policy.featureLinks)) return true;
  if (policy.parentPolicy) return carriesPam(policy.parentPolicy.featureLinks);
  return !!policy.parentPolicyId;
}
