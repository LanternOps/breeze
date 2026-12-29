import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { evaluatePatchComplianceCohort, groupDevicesByPatchPolicy } from '../services/patchCompliance/evaluate';
import { claimDueDevices, createMissingComplianceRows, storeComplianceResults } from '../services/patchCompliance/store';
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
 * a day after it was last judged. Devices of one patch policy are judged together, and
 * one policy that fails does not stop the others: its devices stay claimed, which puts
 * them off for PATCH_COMPLIANCE_CLAIM_MS.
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

export async function runPatchComplianceTick(): Promise<PatchComplianceTick> {
  const result: PatchComplianceTick = { created: 0, evaluated: 0, failed: 0 };
  try {
    result.created = await system(() => createMissingComplianceRows(PATCH_COMPLIANCE_CREATE_PER_TICK), 'patch compliance rows');
  } catch (error) {
    captureException(error, undefined, { worker: 'patchCompliance', step: 'create' });
    console.warn('[patch-compliance] creating rows failed', error instanceof Error ? error.message : String(error));
  }

  for (let batch = 0; batch < BATCHES_PER_TICK && !stopping; batch++) {
    const claimed = await system(() => claimDueDevices(BATCH), 'patch compliance claim');
    if (claimed.size === 0) break;
    const cohorts = await system(() => groupDevicesByPatchPolicy([...claimed.keys()]), 'patch compliance policies');
    for (const cohort of cohorts) {
      try {
        const now = new Date();
        const results = await system(() => evaluatePatchComplianceCohort(cohort, now), 'patch compliance evaluation');
        for (let i = 0; i < results.length; i += STORE_BATCH) {
          await system(() => storeComplianceResults(results.slice(i, i + STORE_BATCH), claimed, now), 'patch compliance results');
        }
        result.evaluated += results.length;
      } catch (error) {
        result.failed += cohort.devices.length;
        captureException(error, undefined, { worker: 'patchCompliance', step: 'evaluate' });
        console.warn('[patch-compliance] evaluation failed', {
          configPolicyId: cohort.configPolicyId, devices: cohort.devices.length,
          error: error instanceof Error ? error.message : String(error),
        });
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
