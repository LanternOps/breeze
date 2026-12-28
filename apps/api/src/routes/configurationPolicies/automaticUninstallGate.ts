import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { softwarePolicyUninstallsInForce } from '../../services/configPolicyAutomaticUninstall';
import {
  softwarePolicyLinkInEffect, UNRESOLVED_SOFTWARE_POLICY_LINK,
  type SoftwarePolicyLinkInEffect, type SoftwarePolicyLinkPolicyLike,
} from './executableRulesGate';

/**
 * A configuration policy's `software_policy` link decides which devices a
 * software policy governs. When that software policy uninstalls software by
 * itself, every write that brings the link into force on devices where it was
 * not (link write, assignment add, activation, child create, copy, override
 * delete) needs devices.execute + MFA, the same as arming the software policy.
 * Judged on the state the write leaves. The link is read as the executable
 * rules gate reads it (`executableRulesGate.ts`).
 */
export const AUTOMATIC_UNINSTALL_REACH_MESSAGE =
  'This policy links a software policy that uninstalls software automatically from every device the policy reaches. '
  + 'Linking, assigning or activating it, creating or copying a policy under it, or removing an override that restores '
  + 'it requires the devices.execute permission, the same permission as removing software from devices.';

export type AutomaticUninstallGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkAutomaticUninstallArmAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
): AutomaticUninstallGateResult {
  if (!perms || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)) {
    return { allowed: false, body: { error: AUTOMATIC_UNINSTALL_REACH_MESSAGE, code: 'ARM_REMOVE_EXECUTE_DENIED' } };
  }
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

/** True when the named software policy uninstalls by itself (an unresolvable link fails closed). */
export async function linkBringsAutomaticUninstall(link: SoftwarePolicyLinkInEffect): Promise<boolean> {
  if (link === UNRESOLVED_SOFTWARE_POLICY_LINK) return true;
  return link ? softwarePolicyUninstallsInForce(link) : false;
}

/** True when the software_policy link in effect on a policy names one that uninstalls by itself. */
export async function policyBringsAutomaticUninstall(policy: SoftwarePolicyLinkPolicyLike): Promise<boolean> {
  return linkBringsAutomaticUninstall(softwarePolicyLinkInEffect(policy));
}

/**
 * True when a write that changes the software_policy link in effect from
 * `previous` to `next` brings one that uninstalls by itself into force. Naming
 * the same policy as before brings nothing new.
 */
export async function linkChangeBringsAutomaticUninstall(
  next: SoftwarePolicyLinkInEffect,
  previous: SoftwarePolicyLinkInEffect,
): Promise<boolean> {
  if (next !== UNRESOLVED_SOFTWARE_POLICY_LINK && next === previous) return false;
  return linkBringsAutomaticUninstall(next);
}
