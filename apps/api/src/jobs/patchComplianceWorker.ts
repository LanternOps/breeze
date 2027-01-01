import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  evaluatePatchComplianceCohort, groupDevicesByPatchPolicy, type DevicePatchComplianceResult, type PatchComplianceCohort,
} from '../services/patchCompliance/evaluate';
import {
  claimDueDevices, createMissingComplianceRows, storeComplianceResults, type ClaimedDevices,
} from '../services/patchCompliance/store';
import { captureException } from '../services/sentry';

/**
 * Keeps `device_patch_compliance` up to date (#15191): an interval tick, same shape as
 * topologyPresenceWorker.ts. Database only; no request triggers it.
 *
 * Each tick:
 *  1. Creates the row of up to PATCH_COMPLIANCE_CREATE_PER_TICK devices that have none.
 *  2. Claims due devices, a batch at a time, in a short transaction of its own; judges
 *     them without holding a lock; and stores the results a few at a time.
 *
 * A device is due when a change marked it, when a hold on one of its patches ends, and
 * a day after it was last judged. Devices of one patch policy are judged together. A
 * policy that fails does not stop the others, nor does a device whose result cannot be
 * stored: what failed stays claimed, which puts it off for PATCH_COMPLIANCE_CLAIM_MS.
 */
export interface PatchComplianceTick { created: number; evaluated: number; failed: number }

export const PATCH_COMPLIANCE_INTERVAL_MS = 30_000;
export const PATCH_COMPLIANCE_CREATE_PER_TICK = 500;
const BATCH = 100;
const BATCHES_PER_TICK = 10;
const STORE_BATCH = 50;

let timer: ReturnType<typeof setInterval> | null = null;
let kick: ReturnType<typeof setTimeout> | null = null;
let active: Promise<unknown> | null = null;
let stopping = false;

const system = <T>(fn: () => Promise<T>, label: string) => runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

function reportFailure(step: string, error: unknown, details: Record<string, unknown>): void {
  captureException(error, undefined, { worker: 'patchCompliance', step });
  console.warn(`[patch-compliance] ${step} failed`, { ...details, error: error instanceof Error ? error.message : String(error) });
}

/** Stores results together, or one by one when that fails. Returns how many could not be stored. */
async function storeResults(results: DevicePatchComplianceResult[], claimed: ClaimedDevices, evaluatedAt: Date): Promise<number> {
  try {
    await system(() => storeComplianceResults(results, claimed, evaluatedAt), 'patch compliance results');
    return 0;
  } catch (error) {
    if (results.length === 1) {
      reportFailure('store', error, { deviceId: results[0]!.deviceId });
      return 1;
    }
  }
  let failed = 0;
  for (const result of results) failed += await storeResults([result], claimed, evaluatedAt);
  return failed;
}

export async function runPatchComplianceTick(): Promise<PatchComplianceTick> {
  const result: PatchComplianceTick = { created: 0, evaluated: 0, failed: 0 };
  try {
    result.created = await system(() => createMissingComplianceRows(PATCH_COMPLIANCE_CREATE_PER_TICK), 'patch compliance rows');
  } catch (error) {
    reportFailure('create', error, {});
  }

  for (let batch = 0; batch < BATCHES_PER_TICK && !stopping; batch++) {
    const claimed = await system(() => claimDueDevices(BATCH), 'patch compliance claim');
    if (claimed.size === 0) break;
    let cohorts: PatchComplianceCohort[] = [];
    try {
      cohorts = await system(() => groupDevicesByPatchPolicy([...claimed.keys()]), 'patch compliance policies');
    } catch (error) {
      result.failed += claimed.size;
      reportFailure('policies', error, { devices: claimed.size });
    }
    for (const cohort of cohorts) {
      try {
        const now = new Date();
        const results = await system(() => evaluatePatchComplianceCohort(cohort, now), 'patch compliance evaluation');
        for (let i = 0; i < results.length; i += STORE_BATCH) {
          const batch = results.slice(i, i + STORE_BATCH);
          const failed = await storeResults(batch, claimed, now);
          result.failed += failed;
          result.evaluated += batch.length - failed;
        }
      } catch (error) {
        result.failed += cohort.devices.length;
        reportFailure('evaluate', error, { configPolicyId: cohort.configPolicyId, devices: cohort.devices.length });
      }
    }
    if (claimed.size < BATCH) break;
  }
  return result;
}

function tick() {
  if (!active) active = runPatchComplianceTick().catch(captureException).finally(() => { active = null; });
}
export function initializePatchComplianceWorker(): void {
  if (timer) return;
  stopping = false;
  timer = setInterval(tick, PATCH_COMPLIANCE_INTERVAL_MS); timer.unref?.();
  kick = setTimeout(tick, 60_000); kick.unref?.();
}
export async function shutdownPatchComplianceWorker(): Promise<void> {
  stopping = true;
  if (timer) { clearInterval(timer); timer = null; }
  if (kick) { clearTimeout(kick); kick = null; }
  await active;
}
