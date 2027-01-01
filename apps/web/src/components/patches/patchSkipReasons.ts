import type { TFunction } from 'i18next';

/**
 * Why a device or a patch was skipped, as the API stores it on a job's result.
 * Each code has a sentence in `patchJobDetail.skipReasons`: what happened, and
 * what to do where there is something to do. patchSkipReasonCoverage.test.ts
 * reads the codes from the API source and fails for one that is not here.
 * The device's patch history uses the same sentences for a cancelled install.
 */
export const PATCH_SKIP_REASONS: ReadonlySet<string> = new Set([
  // The update ring, the policy and the approvals.
  'ring_deleted',
  'ring_disabled',
  'ring_unavailable',
  'all_managed_by_vendor_updates',
  'no_approved_patches',
  'requested_patches_not_eligible',
  'invalid_patch_ids',
  'invalid_patch_sources',
  'invalid_patch_app_rules',
  'invalid_patch_categories',
  'requested_patches_no_longer_eligible',
  'policy_no_longer_applies',
  'deferred_by_decision',
  'declined',
  'all_patches_left_out_by_decision',
  // Held versions.
  'held_version',
  'agent_too_old_for_held_package',
  'all_patches_held',
  'held_versions_changed',
  // The run.
  'run_not_started_in_time',
  'run_stopped_before_device',
  'maintenance_window',
  'superseded_by_next_occurrence',
  'job_timed_out_device',
  'error_resolving_patches',
  'error_resolving_restore_point',
  'command_creation_failed',
  // The device when its install was sent.
  'device_offline',
  'device_offline_deadline_stale',
  'device_not_found',
  'device_decommissioned',
  'device_pending_assignment',
  'tenant_inactive',
  'trust_denied',
  // An install that waited for the device and was cancelled; `user_cancelled` stands in the device's history.
  'cancelled',
  'user_cancelled',
  'device_moved_org',
  'tenant_offboarding',
  'partner_suspended_for_abuse',
  'device_lifecycle',
  'requester_inactive',
  'authorization_revoked',
  'submitter_org_erased',
  'scope_changed',
  'authority_unavailable',
  'superseded_by_reattach',
]);

/** A stored reason is a code (`ring_deleted`) or a text the agent sent, which is shown as it is. */
const CODE = /^[a-z][a-z0-9_]*$/;

/** The sentence for a skipped result. A code of a later version is shown, never left out. */
export function patchSkipReasonText(t: TFunction<'patches'>, reason: string | null): string {
  const value = reason?.trim() ?? '';
  if (value === '') return t('patches:patchJobDetail.skipReasonNone');
  if (PATCH_SKIP_REASONS.has(value)) return t(/* i18n-dynamic */ `patches:patchJobDetail.skipReasons.${value}`);
  return CODE.test(value) ? t('patches:patchJobDetail.skipReasonUnknown', { code: value }) : value;
}

const DISPATCH_FAILED = 'dispatch_failed:';

/** Why a result failed: a code in words, anything else as the agent or the server wrote it. */
export function patchFailureText(t: TFunction<'patches'>, message: string): string {
  if (PATCH_SKIP_REASONS.has(message)) return t(/* i18n-dynamic */ `patches:patchJobDetail.skipReasons.${message}`);
  if (message.startsWith(DISPATCH_FAILED)) return t('patches:patchJobDetail.dispatchFailed', { message: message.slice(DISPATCH_FAILED.length).trim() });
  return message;
}
