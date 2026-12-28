import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import {
  PATCH_BITLOCKER_REFUSAL_BODY,
  patchSettingsSuspendBitLocker,
} from '../../services/patchBitLockerLinkWrite';

/**
 * Authorization for every config-policy write that puts BitLocker suspension
 * before restarts (`patch.rebootSuspendBitLocker`, #13202) into effect on a
 * device. Gated exactly like vendor updates (`oemUpdatesGate.ts`): the gate
 * follows EFFECTIVENESS, not the verb.
 *
 * Doors (each route calls `checkPatchBitLockerArmAllowed` when its write turns it on):
 *  - feature-link POST/PATCH: `patchBitLockerTurnsOn(in effect before, sent)`;
 *  - assignment add, single and staged Apply, of a policy whose patch link in
 *    effect has it on (`checkAddArming`);
 *  - setting status active on such a policy (`checkAddArming`);
 *  - creating or copying a child of a parent whose patch link has it on;
 *  - copying a patch link that turns it on against the new parent's;
 *  - deleting an override whose revert target (the parent's link) has it on
 *    while the override did not.
 * An unresolvable parent fails CLOSED everywhere: "can't tell" must not read as
 * "no parent".
 *
 * Narrowing writes (switching it off, unassigning, deactivating) are never
 * gated for a person. (The assistant's are, when they hand devices to a
 * policy that has it on: assignment removal, deactivation, delete and patch
 * link delete; see `assignmentRemovalExposesPatchBitLocker`,
 * `policyWithdrawalExposesPatchBitLocker` and
 * `patchLinkDeleteExposesPatchBitLocker`.)
 */
export type PatchBitLockerGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkPatchBitLockerArmAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
): PatchBitLockerGateResult {
  // Fail closed: every route behind requireConfigPolicyWrite has permissions
  // resolved, so `undefined` means the middleware chain changed shape.
  if (
    !perms
    || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)
  ) {
    return { allowed: false, body: { ...PATCH_BITLOCKER_REFUSAL_BODY } };
  }
  // A belt to the route-level requireMfa(), as in oemUpdatesGate.ts.
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

export function mayArmPatchBitLocker(auth: AuthContext, perms: UserPermissions | undefined): boolean {
  return checkPatchBitLockerArmAllowed(auth, perms).allowed;
}

type LinkLike = { featureType: string; inlineSettings?: unknown };
export type PatchBitLockerPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<LinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<LinkLike> | null } | null;
};

/** Marks a parent that is set but could not be loaded. */
const UNRESOLVED_PARENT = Symbol('patch_bitlocker_unresolved_parent');

function patchLinkSettings(links: ReadonlyArray<LinkLike> | null | undefined): { found: boolean; settings: unknown } {
  const link = links?.find((l) => l.featureType === 'patch');
  return link ? { found: true, settings: link.inlineSettings ?? null } : { found: false, settings: null };
}

/** The patch settings a parent hands down, null when it has no patch link, or UNRESOLVED_PARENT. */
function inheritedPatchSettings(policy: PatchBitLockerPolicyLike): unknown {
  if (!policy.parentPolicyId) return null;
  if (!policy.parentPolicy) return UNRESOLVED_PARENT;
  return patchLinkSettings(policy.parentPolicy.featureLinks).settings;
}

/** The patch settings in effect: own link, else the one inherited whole, else null. */
function patchSettingsInEffect(policy: PatchBitLockerPolicyLike): unknown {
  const own = patchLinkSettings(policy.featureLinks);
  return own.found ? own.settings : inheritedPatchSettings(policy);
}

/** True when the patch link in effect has suspension on; an unresolved parent fails closed. */
export function policyArmsPatchBitLocker(policy: PatchBitLockerPolicyLike): boolean {
  const settings = patchSettingsInEffect(policy);
  return settings === UNRESOLVED_PARENT || patchSettingsSuspendBitLocker(settings);
}

/**
 * Deleting the policy's own patch link reverts it to the parent's. True when
 * the parent's has suspension on and the deleted override did not.
 */
export function overrideDeleteArmsPatchBitLocker(policy: PatchBitLockerPolicyLike): boolean {
  const inherited = inheritedPatchSettings(policy);
  if (inherited === UNRESOLVED_PARENT) return true;
  if (inherited === null) return false;
  return patchSettingsSuspendBitLocker(inherited)
    && !patchSettingsSuspendBitLocker(patchLinkSettings(policy.featureLinks).settings);
}

/** What a new or edited patch link is compared against: the settings in effect, null when unresolvable (strict). */
export function patchBitLockerPreviousForWrite(policy: PatchBitLockerPolicyLike): unknown {
  const settings = patchSettingsInEffect(policy);
  return settings === UNRESOLVED_PARENT ? null : settings;
}
