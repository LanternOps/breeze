import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { softwarePolicyExecutableRulesInForce } from '../../services/configPolicyExecutableRules';

/**
 * A configuration policy's `software_policy` link decides which software
 * policy the PAM bridge evaluates for the devices it reaches. When that
 * software policy's executable allow/deny rules are in force, every write that
 * brings the link into force on devices where it was not (link write,
 * assignment add, activation, child create, copy, override delete) needs
 * `pam.manage_policy` + MFA, the same as writing those rules on the software
 * policy itself. Judged on the state the write leaves.
 */
export const EXECUTABLE_RULES_REACH_MESSAGE =
  'This policy links a software policy whose executable allow/deny rules decide elevation requests on every device '
  + 'the policy reaches. Linking, assigning or activating it, creating or copying a policy under it, or removing an '
  + 'override that restores it requires the pam.manage_policy permission.';

export type ExecutableRulesGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkExecutableRulesArmAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
): ExecutableRulesGateResult {
  if (!perms || !hasPermission(perms, PERMISSIONS.PAM_MANAGE_POLICY.resource, PERMISSIONS.PAM_MANAGE_POLICY.action)) {
    return { allowed: false, body: { error: EXECUTABLE_RULES_REACH_MESSAGE, code: 'PAM_MANAGE_POLICY_REQUIRED' } };
  }
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

type LinkLike = { featureType: string; featurePolicyId?: string | null };
export type SoftwarePolicyLinkPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<LinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<LinkLike> | null } | null;
};

/** The parent is set but could not be resolved: "can't tell" must not read as "no parent". */
export const UNRESOLVED_SOFTWARE_POLICY_LINK = Symbol('unresolved_software_policy_link');
export type SoftwarePolicyLinkInEffect = string | null | typeof UNRESOLVED_SOFTWARE_POLICY_LINK;

function ownSoftwarePolicyLink(links: ReadonlyArray<LinkLike> | null | undefined): LinkLike | undefined {
  return links?.find((l) => l.featureType === 'software_policy');
}

/** The software policy a parent's link names, for a child inheriting it whole. */
export function inheritedSoftwarePolicyLink(policy: SoftwarePolicyLinkPolicyLike): SoftwarePolicyLinkInEffect {
  if (policy.parentPolicy) return ownSoftwarePolicyLink(policy.parentPolicy.featureLinks)?.featurePolicyId ?? null;
  return policy.parentPolicyId ? UNRESOLVED_SOFTWARE_POLICY_LINK : null;
}

/** The software policy the link in effect on a policy names: its own link, else the one it inherits whole. */
export function softwarePolicyLinkInEffect(policy: SoftwarePolicyLinkPolicyLike): SoftwarePolicyLinkInEffect {
  const own = ownSoftwarePolicyLink(policy.featureLinks);
  if (own) return own.featurePolicyId ?? null;
  return inheritedSoftwarePolicyLink(policy);
}

/** True when the named software policy's executable rules are in force (an unresolvable link fails closed). */
export async function linkBringsExecutableRules(link: SoftwarePolicyLinkInEffect): Promise<boolean> {
  if (link === UNRESOLVED_SOFTWARE_POLICY_LINK) return true;
  if (!link) return false;
  return softwarePolicyExecutableRulesInForce(link);
}

/** True when the software_policy link in effect on a policy brings executable rules into force. */
export async function policyBringsExecutableRules(policy: SoftwarePolicyLinkPolicyLike): Promise<boolean> {
  return linkBringsExecutableRules(softwarePolicyLinkInEffect(policy));
}

/**
 * True when a write that changes the software_policy link in effect from
 * `previous` to `next` brings executable rules into force: the link now names
 * a different software policy (or an unresolvable one) whose rules are in
 * force. Naming the same policy as before brings nothing new.
 */
export async function linkChangeBringsExecutableRules(
  next: SoftwarePolicyLinkInEffect,
  previous: SoftwarePolicyLinkInEffect,
): Promise<boolean> {
  if (next !== UNRESOLVED_SOFTWARE_POLICY_LINK && next === previous) return false;
  return linkBringsExecutableRules(next);
}
