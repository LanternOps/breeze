/**
 * Software removal from the Software inventory page. One run removes one title
 * from one organization's devices; a request that spans organizations opens one
 * run per organization.
 */

/** Devices one request may name, summed across all organizations. */
export const SOFTWARE_REMOVAL_MAX_DEVICES = 500;
/** Sample devices (hostnames) a preview returns per organization. */
export const SOFTWARE_REMOVAL_SAMPLE_SIZE = 10;
/** Titles one keep removing or stop removing request may name. */
export const KEEP_REMOVING_MAX_TITLES = 100;
/** Runs one stop request may name. */
export const SOFTWARE_REMOVAL_STOP_MAX_RUNS = 100;
/** Titles one removal summary request may name (one page of the inventory list). */
export const SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES = 200;

/** Why a device with the title is not removed. */
export const SOFTWARE_REMOVAL_SKIP_REASONS = [
  'outside_sites',
  'protected',
  'managed',
  'approved',
  'installed_by_policy',
  'ambiguous',
  'already_queued',
  'decommissioned',
] as const;
export type SoftwareRemovalSkipReason = typeof SOFTWARE_REMOVAL_SKIP_REASONS[number];

/** Per-device outcome inside a run. */
export const SOFTWARE_REMOVAL_TARGET_STATUSES = [
  'skipped',
  'queued',
  'running',
  'uninstalled',
  'removed',
  'still_present',
  'failed',
  'expired',
  'cancelled',
] as const;
export type SoftwareRemovalTargetStatus = typeof SOFTWARE_REMOVAL_TARGET_STATUSES[number];

/**
 * A target's state as a page shows it (#14796): the stored status, or
 * `found_again` for a removed target whose device reports the title now.
 * Derived when read; never stored.
 */
export const SOFTWARE_REMOVAL_DEVICE_STATES = [...SOFTWARE_REMOVAL_TARGET_STATUSES, 'found_again'] as const;
export type SoftwareRemovalDeviceState = typeof SOFTWARE_REMOVAL_DEVICE_STATES[number];

/**
 * An uninstall a software policy queued by itself (keep removing), outside any
 * removal run. `waiting`: queued, and held by a maintenance window that
 * suppresses automations (#14841).
 */
export const SOFTWARE_REMOVAL_AUTOMATIC_STATES = ['queued', 'waiting', 'running', 'failed'] as const;
export type SoftwareRemovalAutomaticState = typeof SOFTWARE_REMOVAL_AUTOMATIC_STATES[number];

/** Why removal refuses a title by its name: `protected` refuses every removal, `wildcard` only keep removing. */
export type SoftwareRemovalTitleRefusal = 'protected' | 'wildcard';

export const SOFTWARE_REMOVAL_RUN_STATUSES = ['running', 'completed', 'stopped'] as const;
export type SoftwareRemovalRunStatus = typeof SOFTWARE_REMOVAL_RUN_STATUSES[number];

/**
 * The key of one title in a removal summary: name and vendor, lowercased, as
 * the inventory groups applications. An absent vendor and an empty one are the
 * same title.
 */
export function softwareRemovalTitleKey(name: string, vendor?: string | null): string {
  return `${name.trim().toLowerCase()}\u0001${(vendor ?? '').trim().toLowerCase()}`;
}
