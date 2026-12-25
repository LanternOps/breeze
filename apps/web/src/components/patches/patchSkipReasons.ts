/**
 * Skip reasons that get a sentence on the device row: an update ring deleted or
 * disabled under a queued job (#8909), nothing approved, everything left to a
 * vendor lane, the two a job that names its updates (an AI-initiated install)
 * records at dispatch, and the one it records when its queued install is
 * cancelled at delivery (#12493), the version-hold skips and delivery cancel
 * (#14133), and a patch, or all of them, left out for a decline or a deferral.
 * Other skip codes are internal and stay unshown. The device's patch history
 * uses the same sentences for an install that was cancelled at delivery.
 */
export const PATCH_SKIP_REASONS: ReadonlySet<string> = new Set([
  'ring_deleted',
  'ring_disabled',
  'ring_unavailable',
  'all_managed_by_vendor_updates',
  'no_approved_patches',
  'requested_patches_not_eligible',
  'invalid_patch_ids',
  'requested_patches_no_longer_eligible',
  'held_version',
  'agent_too_old_for_held_package',
  'all_patches_held',
  'held_versions_changed',
  'deferred_by_decision',
  'declined',
  'all_patches_left_out_by_decision',
]);
