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

export const SOFTWARE_REMOVAL_RUN_STATUSES = ['running', 'completed', 'stopped'] as const;
export type SoftwareRemovalRunStatus = typeof SOFTWARE_REMOVAL_RUN_STATUSES[number];
