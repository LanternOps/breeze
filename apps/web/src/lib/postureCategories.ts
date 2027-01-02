/**
 * Management-posture category/status constants shared by the per-device
 * Management tab and the fleet posture report. Keys mirror the API's
 * MANAGEMENT_POSTURE_CATEGORIES (apps/api/src/routes/agents/schemas.ts) —
 * the ingest enum is the source of truth; add new categories there first.
 *
 * The names are in the language files, one set for both places:
 * `devices:fleetPosture.categories.<key>`.
 */

import { CHIP_TONE } from "../components/shared/chipTones";

export type DetectionStatus = "active" | "installed" | "unknown";

export type CategoryKey =
  | "mdm"
  | "rmm"
  | "remoteAccess"
  | "endpointSecurity"
  | "policyEngine"
  | "backup"
  | "identityMfa"
  | "siem"
  | "dnsFiltering"
  | "zeroTrustVpn"
  | "patchManagement";

const CATEGORY_KEYS: Record<CategoryKey, true> = {
  mdm: true,
  rmm: true,
  remoteAccess: true,
  endpointSecurity: true,
  policyEngine: true,
  backup: true,
  identityMfa: true,
  siem: true,
  dnsFiltering: true,
  zeroTrustVpn: true,
  patchManagement: true,
};

/**
 * The categories in which Breeze does the same job, so that a product found
 * there competes with it and a device can be in the middle of a move. In every
 * other category a product is only "detected" or "none detected".
 */
const BREEZE_DOES_THIS_JOB: ReadonlySet<CategoryKey> = new Set(["rmm", "remoteAccess", "patchManagement"]);

export function competesWithBreeze(category: CategoryKey): boolean {
  return BREEZE_DOES_THIS_JOB.has(category);
}

/** The categories in which a device without any product is a risk, not a clean result. */
const PROTECTION_CATEGORIES: ReadonlySet<CategoryKey> = new Set(["endpointSecurity", "backup"]);

export function noneDetectedIsRisk(category: CategoryKey): boolean {
  return PROTECTION_CATEGORIES.has(category);
}

export const STATUS_BADGE: Record<DetectionStatus, string> = {
  active: CHIP_TONE.success,
  installed: CHIP_TONE.info,
  unknown: CHIP_TONE.neutral,
};

export function isCategoryKey(value: string): value is CategoryKey {
  return Object.prototype.hasOwnProperty.call(CATEGORY_KEYS, value);
}
