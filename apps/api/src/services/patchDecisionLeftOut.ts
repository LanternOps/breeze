/**
 * What a claim left out of a queued `install_patches` because somebody declined
 * or deferred the patch after the install was queued
 * (installPatchesRevalidation.ts), written on the command's own payload.
 *
 * The record travels with the command because every door that closes the device
 * (the agent's answer, the reaper, a cancel, the job task's own poll) has the
 * command and not always the job's result rows: a job task that is still polling
 * writes those rows for the first time when it ends, from the patches it sent.
 * `patchJobFinalizer.ts` reads the record, so a patch left out is `skipped` with
 * its reason whichever door comes first, and never counts as installed or failed.
 *
 * Server-side only, like `patchJobId`: the agent does not read it. A leaf module,
 * so that the claim, the finalizer and the executor can all import it.
 */

import type { PatchIneligibleReason } from '@breeze/shared';

/** The reason on the patch's result row; the job page has a sentence for each. */
export type PatchLeftOutReason = 'declined' | 'deferred_by_decision';

/** The same, for a refusal of the eligibility check; null when it is a rule or a missing approval instead. */
export function leftOutReasonOf(refusal: PatchIneligibleReason): PatchLeftOutReason | null {
  if (refusal === 'explicitly_declined') return 'declined';
  return refusal === 'deferred_by_decision' ? refusal : null;
}

/** The device's reason when decisions leave nothing to install: the claim's cancel, and the job's skip. */
export const ALL_PATCHES_LEFT_OUT_BY_DECISION = 'all_patches_left_out_by_decision';

const RECORD_KEY = 'leftOutByDecision';

type Payload = Record<string, unknown>;

const isRecord = (value: unknown): value is Payload => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The patches earlier claims left out of this command, by patch id. Empty for any other payload. */
export function patchesLeftOutByDecision(payload: unknown): Map<string, PatchLeftOutReason> {
  const record = isRecord(payload) ? payload[RECORD_KEY] : undefined;
  const leftOut = new Map<string, PatchLeftOutReason>();
  if (!isRecord(record)) return leftOut;
  for (const [patchId, reason] of Object.entries(record)) {
    if (reason === 'declined' || reason === 'deferred_by_decision') leftOut.set(patchId, reason);
  }
  return leftOut;
}

/** The payload without these patches, in `patchIds` and in `patches`, and with them on the record. */
export function withoutDecidedPatches(payload: Payload, leftOut: ReadonlyMap<string, PatchLeftOutReason>): Payload {
  const keeps = (id: unknown) => typeof id !== 'string' || !leftOut.has(id);
  return {
    ...payload,
    ...(Array.isArray(payload.patchIds) ? { patchIds: payload.patchIds.filter(keeps) } : {}),
    ...(Array.isArray(payload.patches)
      ? { patches: payload.patches.filter((entry) => !isRecord(entry) || keeps(entry.id)) }
      : {}),
    [RECORD_KEY]: Object.fromEntries([...patchesLeftOutByDecision(payload), ...leftOut]),
  };
}
