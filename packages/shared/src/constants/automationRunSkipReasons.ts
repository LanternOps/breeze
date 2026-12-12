/**
 * Why an automation run was recorded as `skipped` (#9900 A1a): the value of
 * `automation_runs.skip_reason`, set on a `skipped` run only. Shared by the
 * API run writers and the web run history so the reason copy cannot drift.
 *
 * - `no_target_devices`: the assignments resolve to no devices.
 * - `no_admitted_members`: the target is a reviewed group with no admitted
 *   member.
 * - `policy_inactive`: the configuration policy is not active.
 * - `all_devices_in_maintenance`: every target device is in a maintenance
 *   window that suppresses automations.
 *
 * Leaf module, no imports.
 */
export const AUTOMATION_RUN_SKIP_REASONS = [
  'no_target_devices',
  'no_admitted_members',
  'policy_inactive',
  'all_devices_in_maintenance',
] as const;

export type AutomationRunSkipReason = (typeof AUTOMATION_RUN_SKIP_REASONS)[number];
