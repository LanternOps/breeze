import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { warrantyHpCmslCollectionEffective } from '@breeze/shared/validators';
import { isFeatureVisible } from '../../services/featureMaturity';

/**
 * Authorization for the config-policy writes that switch on — or newly expose a
 * device to — device-side HP CMSL warranty collection (#5511 W02, contract D4).
 *
 * Enabling collection causes HP's ~100 MB CMSL module to be installed on every
 * HP endpoint the policy reaches. Creating a software deployment requires
 * `devices.execute` PLUS satisfied MFA (`routes/software.ts`), so a
 * `devices.write` route that causes the same install would be a
 * privilege-escalation path around that gate.
 *
 * Keyed on the RESULT of the write, not on the feature type: a warranty link
 * carrying only alert thresholds installs nothing and keeps the plain
 * devices.write requirement. The check runs in-handler, after the policy row
 * is loaded, because only the payload or the stored link says whether a write
 * exposes a device to collection.
 *
 * Turning collection OFF is not gated. That is the fail-safe direction, and it
 * is audited like every other feature-link write.
 */
export type HpCmslGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export interface HpCmslWriteOptions {
  /**
   * The write turns collection ON where the value in force is currently off or absent. Only the
   * feature-link save sites know this (they compare with the stored link); callers that merely
   * carry an existing value (assign, copy, create a child, revert to a parent's link) never pass it:
   * while the feature is hidden they follow the same permission and MFA rules as when it is previewed.
   */
  newlyEnables?: boolean;
}

export function checkHpCmslWriteAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
  opts: HpCmslWriteOptions = {},
): HpCmslGateResult {
  // The switch is a hidden feature (feature maturity registry): while it is not previewed, no write may
  // newly turn collection on. A write that keeps an already-enabled state keeps working under the rules
  // below. Same 404 body requireFeature answers; callers map any refusal to 403 and pass the body through.
  // Checked first so the answer never depends on who asks.
  if (opts.newlyEnables && !isFeatureVisible('hp_warranty_collection')) {
    return { allowed: false, body: { error: 'Not found', code: 'FEATURE_HIDDEN' } };
  }

  // Fail closed. Every route behind requireConfigPolicyWrite has permissions
  // resolved by requirePermission (middleware/auth.ts:874), so `undefined` here
  // means the middleware chain changed shape — deny rather than infer consent.
  if (
    !perms
    || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)
  ) {
    return {
      allowed: false,
      body: {
        error:
          'Enabling HP warranty collection installs HP software on the devices this policy reaches, so it requires the devices:execute permission — the same permission a software deployment requires.',
        code: 'HP_CMSL_EXECUTE_REQUIRED',
      },
    };
  }

  // Every door this gate guards already runs requireMfa() route-level,
  // so this is a belt: the helper states the WHOLE D4 requirement
  // itself and stays correct if a route's middleware chain is ever reshaped.
  // Session-claim strength; the body shape is requireMfa()'s so callers branch
  // on `code` exactly as they do for every other MFA refusal.
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }

  return { allowed: true };
}

/**
 * Whether the warranty value in force for a policy (its own link, else its parent's) delivers collection.
 * An unresolvable parent reads as "not collecting", so a write that enables on top of it counts as new.
 */
export function warrantyCollectionInForce(policy: {
  featureLinks?: ReadonlyArray<{ featureType: string; inlineSettings?: unknown }> | null;
  parentPolicyId?: string | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<{ featureType: string; inlineSettings?: unknown }> | null } | null;
}): boolean {
  if (policy.featureLinks?.some((l) => l.featureType === 'warranty')) {
    return warrantyLinkEnablesCollection(policy.featureLinks);
  }
  return warrantyLinkEnablesCollection(policy.parentPolicy?.featureLinks);
}

/**
 * True when a policy's OWN feature links contain a warranty link that actually
 * delivers collection (enabled AND consented against the current EULA id).
 *
 * Takes the links array `getConfigPolicy` already returns — for the policy
 * itself or for its `parentPolicy` — so the gates need no extra query.
 */
export function warrantyLinkEnablesCollection(
  links: ReadonlyArray<{ featureType: string; inlineSettings?: unknown }> | undefined | null,
): boolean {
  if (!links) return false;
  const warranty = links.find((l) => l.featureType === 'warranty');
  return warrantyHpCmslCollectionEffective(warranty?.inlineSettings);
}

type WarrantyLinkLike = { featureType: string; inlineSettings?: unknown };
type WarrantyPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<WarrantyLinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<WarrantyLinkLike> | null } | null;
};

/**
 * True when the warranty link in effect on a policy collects: its OWN warranty
 * link decides, else the one it inherits (whole link, no merge). A parent that
 * is set but could not be resolved fails CLOSED. The one reading for every door
 * that brings the policy into force (assignment add, activation, AI tools).
 */
export function policyStartsHpCmslCollection(policy: WarrantyPolicyLike): boolean {
  const ownsWarrantyLink = !!policy.featureLinks?.some((l) => l.featureType === 'warranty');
  if (ownsWarrantyLink) return warrantyLinkEnablesCollection(policy.featureLinks);
  return overrideDeleteStartsHpCmslCollection(policy);
}

/**
 * True when deleting a policy's own warranty link starts collection: the
 * policy then reverts to its parent's link, so it does when the parent
 * collects or is set but could not be resolved (fails CLOSED).
 */
export function overrideDeleteStartsHpCmslCollection(policy: WarrantyPolicyLike): boolean {
  if (policy.parentPolicy) return warrantyLinkEnablesCollection(policy.parentPolicy.featureLinks);
  return !!policy.parentPolicyId;
}
