import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { softwarePolicyChangeInForce, type AutomaticSoftwareChange } from '../../services/configPolicyAutomaticSoftwareChange';
import {
  softwarePolicyLinkInEffect, UNRESOLVED_SOFTWARE_POLICY_LINK,
  type SoftwarePolicyLinkInEffect, type SoftwarePolicyLinkPolicyLike,
} from './executableRulesGate';

const REACH_MESSAGE_END =
  'Linking, assigning or activating it, creating or copying a policy under it, or removing an override that restores '
  + 'it requires the devices.execute permission, the same permission as ';

/**
 * A configuration policy's `software_policy` link decides which devices a
 * software policy governs. When that software policy uninstalls or installs
 * software by itself, every write that brings the link into force on devices
 * where it was not (link write, assignment add, activation, child create, copy,
 * override delete) needs devices.execute + MFA, the same as arming the software
 * policy. Judged on the state the write leaves. The link is read as the
 * executable rules gate reads it (`executableRulesGate.ts`). The codes are
 * those of arming the software policy (softwarePolicyAuthorization.ts).
 */
export const AUTOMATIC_SOFTWARE_CHANGE_REFUSALS = {
  uninstall: {
    code: 'ARM_REMOVE_EXECUTE_DENIED',
    error: 'This policy links a software policy that uninstalls software automatically from every device the policy reaches. '
      + `${REACH_MESSAGE_END}removing software from devices.`,
  },
  install: {
    code: 'DEVICES_EXECUTE_REQUIRED',
    error: 'This policy links a software policy that installs software automatically on every device the policy reaches. '
      + `${REACH_MESSAGE_END}deploying software to devices.`,
  },
} as const satisfies Record<AutomaticSoftwareChange, { code: string; error: string }>;

export type AutomaticSoftwareChangeGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkAutomaticSoftwareChangeAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
  change: AutomaticSoftwareChange,
): AutomaticSoftwareChangeGateResult {
  if (!perms || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)) {
    return { allowed: false, body: { ...AUTOMATIC_SOFTWARE_CHANGE_REFUSALS[change] } };
  }
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

/** What the named software policy does by itself (an unresolvable link fails closed), or null. */
export async function linkSoftwareChange(link: SoftwarePolicyLinkInEffect): Promise<AutomaticSoftwareChange | null> {
  if (link === UNRESOLVED_SOFTWARE_POLICY_LINK) return 'uninstall';
  return link ? softwarePolicyChangeInForce(link) : null;
}

/** The same for the software_policy link in effect on a policy. */
export async function policySoftwareChange(policy: SoftwarePolicyLinkPolicyLike): Promise<AutomaticSoftwareChange | null> {
  return linkSoftwareChange(softwarePolicyLinkInEffect(policy));
}

/**
 * What a write that changes the software_policy link in effect from `previous`
 * to `next` brings into force. Naming the same policy as before brings nothing
 * new.
 */
export async function newLinkSoftwareChange(
  next: SoftwarePolicyLinkInEffect,
  previous: SoftwarePolicyLinkInEffect,
): Promise<AutomaticSoftwareChange | null> {
  if (next !== UNRESOLVED_SOFTWARE_POLICY_LINK && next === previous) return null;
  return linkSoftwareChange(next);
}
