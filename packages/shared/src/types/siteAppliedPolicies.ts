/**
 * `GET /orgs/sites/:id/applied-policies` (#14513): the active configuration
 * policies that reach a site's devices from above it, by an assignment to the
 * partner, to the site's organization or to a device group with members at the
 * site. Assignments made at the site itself and to a single device are not in
 * it.
 *
 * Devices are counted as the site's Devices tab lists them in the agent class
 * with its default settings (not Quick Support, parked or decommissioned), so
 * each `matchingDevices` equals the total of that list filtered on the site
 * plus the row's group, roles and operating systems.
 *
 * The list says which policies apply, not which one wins a feature on a device.
 */
export interface SiteAppliedPolicies {
  siteId: string;
  /** The site's devices: the "40" in "3 of 40". */
  deviceCount: number;
  /** Partner rows first, then organization, then device group; by policy name within a level. */
  rows: SiteAppliedPolicyRow[];
}

export type SiteAppliedPolicyLevel = 'partner' | 'organization' | 'device_group';

export interface SiteAppliedPolicyRow {
  /** The row's key in the list; not an object to open. */
  assignmentId: string;
  policy: { id: string; name: string };
  level: SiteAppliedPolicyLevel;
  /** Null for a partner or organization row, and for a device group whose name is withheld. */
  group: { id: string; name: string } | null;
  /** The assignment's device roles; null means every role. */
  roleFilter: string[] | null;
  /** The assignment's operating systems; null means every one. */
  osFilter: string[] | null;
  /** The site's devices the assignment covers: the "3" in "3 of 40". */
  matchingDevices: number;
  /** Feature types the policy carries, its parent's included. Never their settings. */
  features: string[];
}
