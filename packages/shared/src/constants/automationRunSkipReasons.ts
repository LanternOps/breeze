/**
 * Why an automation run was recorded as `skipped` (#9900 A1a): the value of
 * `automation_runs.skip_reason`, set on a `skipped` run only. Shared so the
 * API run writers and the web run history name the same reasons.
 *
 * - `no_target_devices`: the assignments resolve to no devices.
 * - `no_admitted_members`: the target is a reviewed group with no admitted
 *   member.
 * - `policy_inactive`: the configuration policy is not active.
 * - `all_devices_in_maintenance`: every target device is in a maintenance
 *   window that suppresses automations.
 * - `all_devices_covered`: every target device ran the item within its quiet
 *   period, or its run of it is still running (#13838); the record names the
 *   covering runs.
 *
 * Leaf module, no imports.
 */
export const AUTOMATION_RUN_SKIP_REASONS = [
  'no_target_devices',
  'no_admitted_members',
  'policy_inactive',
  'all_devices_in_maintenance',
  'all_devices_covered',
] as const;

export type AutomationRunSkipReason = (typeof AUTOMATION_RUN_SKIP_REASONS)[number];
