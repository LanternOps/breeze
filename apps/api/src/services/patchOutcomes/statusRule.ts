import type { PatchOutcome } from '@breeze/shared';

/**
 * The one rule between what winget said and what the machine shows (#14129, spec §7.3). The finalizer
 * (`patchJobFinalizer.buildRowWrites`) calls it per patch and stays the only writer of
 * `patch_job_results`; job counters, the failed-install overlay and "Patch job failures" follow.
 *
 *  - `missing`: the app is gone after the update, so the patch failed, whatever winget said.
 *  - `updated`: the machine shows the update, so it installed, whatever winget said.
 *  - anything else, or no outcome (an agent that does not verify): winget's status stands.
 */
export type PatchRowStatus = 'installed' | 'skipped' | 'failed';

export function applyOutcomeToPatchStatus(status: PatchRowStatus, outcome: PatchOutcome | undefined): PatchRowStatus {
  if (outcome === 'missing') return 'failed';
  if (outcome === 'updated') return 'installed';
  return status;
}
