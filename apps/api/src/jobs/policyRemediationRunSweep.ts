import type { Queue } from 'bullmq';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { automationPolicies, automationRunDeviceResults, automationRuns, automations } from '../db/schema';
import { AUTOMATION_LATEST_START_MINUTES, runDeviceRowStarted } from '../services/automationRunExecutionClaim';
import { enqueueOrReplaceStale, isReusableState } from '../services/bullmqUtils';
import { automationPolicyIsObserveOnly, automationPolicyTargetedDeviceIds, resolvePolicyRemediationAutomationIdForOrg } from '../services/policyEvaluationService';
import { captureException } from '../services/sentry';

/**
 * Remediation runs of a compliance policy that no job executes. The evaluation
 * writes them in its transaction and queues them after it; a process that ends
 * in between leaves them `running`, and the evaluation is not due again for a
 * whole interval.
 *
 * Part of the one-minute scan for due policies. A run that nothing was sent for
 * is queued again under its own job id, so it runs once however often it is
 * queued, while:
 *
 *  - it is at most RUN_START_LIMIT_MINUTES old;
 *  - its policy is on, enforces, and still names the same remediation;
 *  - the policy still applies to the device, which can have moved to another
 *    organization or site, or left a group;
 *  - the device failed the check at its last evaluation, and that evaluation is
 *    the one that made the run. A later one has made its own run, or found the
 *    device compliant.
 *
 * Otherwise it is closed, and says why. Nothing was sent to the device then.
 * While the policy is due again, or being evaluated, its runs wait: that
 * evaluation decides about them.
 */
export const RUN_START_LIMIT_MINUTES = AUTOMATION_LATEST_START_MINUTES;
const PAGE_SIZE = 200;
/** The scan is due again after a minute; the rest follows then. */
const MAX_PASS_MS = 30_000;
const JOB_OPTIONS = { removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } } as const;
const LOG = '[PolicyRemediationRunSweep]';

export const CLOSED_BECAUSE = {
  late: `The remediation did not start within ${RUN_START_LIMIT_MINUTES} minutes and was closed. Nothing was sent to the device.`,
  policy: 'The policy was switched off or changed before the remediation started, so it was closed. Nothing was sent to the device.',
  device: 'The policy does not apply to the device any more, so the remediation was closed. Nothing was sent to the device.',
  checked: 'The device was checked again before the remediation started, so it was closed. Nothing was sent to the device.',
} as const;

type WaitingRun = {
  id: string;
  created_at: string;
  automation_id: string | null;
  policy_id: string;
  device_id: string | null;
  device_org_id: string | null;
  late: boolean;
  /** The compliance row says that the device failed, and at the evaluation this run is of. */
  current: boolean;
  /** The next evaluation of the policy is owed. It counts as made when it commits. */
  policy_due: boolean;
  unsent: boolean;
};

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

const NOTHING_SENT = sql`
  NOT EXISTS (SELECT 1 FROM automation_action_results a WHERE a.run_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM automation_run_device_results d WHERE d.run_id = r.id AND ${runDeviceRowStarted()})`;

/**
 * A page of running runs first (automation_runs_running_created_idx), the
 * conditions on it afterwards. `created_at` is the start of the evaluation's
 * transaction; the first log entry is written right after the device's check,
 * by the same clock as `last_checked_at`.
 */
function readRuns(which: { after: { created_at: string; id: string } | null } | { id: string }): Promise<WaitingRun[]> {
  return system(async () => {
    // Row security makes the planner expect far more work than there is, and it
    // would compile the query first, which takes 450 ms for a read of 2.
    await db.execute(sql`SET LOCAL jit = off`);
    return await db.execute(sql`
    WITH r AS MATERIALIZED (
      SELECT id, automation_id, triggered_by, target_device_ids, created_at, logs
      FROM automation_runs
      WHERE status = 'running' AND triggered_by LIKE 'policy:%'
        ${'id' in which ? sql`AND id = ${which.id}::uuid`
          : which.after ? sql`AND (created_at, id) > (${which.after.created_at}::timestamp, ${which.after.id}::uuid)` : sql``}
      ORDER BY created_at, id
      LIMIT ${PAGE_SIZE}
    )
    SELECT r.id, r.created_at::text AS created_at, r.automation_id, substr(r.triggered_by, 8) AS policy_id,
           v.id AS device_id, v.org_id AS device_org_id,
           r.created_at < now() - ${RUN_START_LIMIT_MINUTES} * interval '1 minute' AS late,
           COALESCE(c.status = 'non_compliant' AND c.last_checked_at <= (r.logs->0->>'timestamp')::timestamptz AT TIME ZONE 'UTC', false) AS current,
           COALESCE(p.last_evaluated_at <= now() AT TIME ZONE 'UTC' - GREATEST(p.check_interval_minutes, 1) * interval '1 minute', false) AS policy_due,
           (${NOTHING_SENT}) AS unsent
    FROM r
    LEFT JOIN devices v ON v.id = r.target_device_ids[1]
    LEFT JOIN automation_policy_compliance c ON c.policy_id::text = substr(r.triggered_by, 8) AND c.device_id = v.id
    LEFT JOIN automation_policies p ON p.id = c.policy_id
    ORDER BY r.created_at, r.id
  `) as unknown as WaitingRun[];
  }, 'policyRemediationRunSweep.read');
}

/** The automation each policy, as it is now, starts for a device of an organization; null for none. One read per pass. */
function armedAutomations(): (policyId: string, orgId: string | null) => Promise<string | null> {
  const known = new Map<string, Promise<string | null>>();
  const read = async (policyId: string, orgId: string | null): Promise<string | null> => {
    const [policy] = await db.select().from(automationPolicies).where(eq(automationPolicies.id, policyId)).limit(1);
    if (!policy?.enabled || policy.enforcement !== 'enforce' || automationPolicyIsObserveOnly(policy)) return null;
    const automationId = await resolvePolicyRemediationAutomationIdForOrg(policy, orgId);
    if (!automationId) return null;
    const [automation] = await db.select({ id: automations.id }).from(automations)
      .where(and(eq(automations.id, automationId), eq(automations.enabled, true), isNull(automations.retiredAt))).limit(1);
    return automation?.id ?? null;
  };
  return (policyId, orgId) => {
    const key = `${policyId}|${orgId}`;
    if (!known.has(key)) known.set(key, system(() => read(policyId, orgId), 'policyRemediationRunSweep.policy'));
    return known.get(key)!;
  };
}

/** Whether the policy, as it is now, applies to the device where it is now. */
function policyAppliesTo(policyId: string, deviceId: string): Promise<boolean> {
  return system(async () => {
    const [policy] = await db.select().from(automationPolicies).where(eq(automationPolicies.id, policyId)).limit(1);
    return policy !== undefined && (await automationPolicyTargetedDeviceIds(policy, [deviceId])).has(deviceId);
  }, 'policyRemediationRunSweep.applies');
}

/** Closes a run nothing was sent for. Asked again under the run's lock, which every writer of its results takes first. */
function close(runId: string, reason: string): Promise<boolean> {
  return system(async () => {
    await db.select({ id: automationRuns.id }).from(automationRuns).where(eq(automationRuns.id, runId)).limit(1).for('update');
    const now = new Date();
    const entry = [{ timestamp: now.toISOString(), level: 'error', message: reason, details: { phase: 'policy_run_sweep' } }];
    const closed = await db.execute(sql`
      UPDATE automation_runs r
      SET status = 'failed', completed_at = now(), logs = COALESCE(r.logs, '[]'::jsonb) || ${JSON.stringify(entry)}::jsonb
      WHERE r.id = ${runId}::uuid AND r.status = 'running' AND ${NOTHING_SENT}
      RETURNING r.id
    `) as unknown as unknown[];
    if (closed.length === 0) return false;
    await db.update(automationRunDeviceResults)
      .set({ status: 'failed', completedAt: now, error: reason, updatedAt: now })
      .where(and(eq(automationRunDeviceResults.runId, runId), eq(automationRunDeviceResults.status, 'pending')));
    return true;
  }, 'policyRemediationRunSweep.close');
}

/**
 * Asked when a run starts, whatever queued it: a remediation that nothing was
 * sent for is closed when its policy does not apply to the device any more. True
 * when it was. Any other run is none of this one's business.
 */
export async function closeRemediationOutOfReach(runId: string): Promise<boolean> {
  const [run] = await readRuns({ id: runId });
  if (!run?.unsent) return false;
  if (run.device_id && await policyAppliesTo(run.policy_id, run.device_id)) return false;
  return close(runId, CLOSED_BECAUSE.device);
}

export async function sweepPolicyRemediationRuns(queue: Queue): Promise<{ requeued: number; closed: number }> {
  const result = { requeued: 0, closed: 0 };
  const endAt = Date.now() + MAX_PASS_MS;
  const armedAutomation = armedAutomations();
  for (let after: WaitingRun | null = null; ;) {
    const page: WaitingRun[] = await readRuns({ after });
    for (const run of page) {
      if (!run.unsent) continue;
      if (Date.now() >= endAt) {
        console.warn(`${LOG} Out of time for this pass; the rest follows in the next one`);
        return result;
      }
      try {
        const jobId = `automation-run-${run.id}`;
        const state = await (await queue.getJob(jobId))?.getState();
        // A waiting job starts a late run no more than this pass does. One at work may be about to write its first result.
        if (state === 'active' || (!run.late && state && isReusableState(state))) continue;
        // As it is now: the page may be half a minute old.
        const [fresh] = await readRuns({ id: run.id });
        if (!fresh?.unsent) continue;
        const automationId = await armedAutomation(fresh.policy_id, fresh.device_org_id);
        let reason: string | null = null;
        if (fresh.late) reason = CLOSED_BECAUSE.late;
        else if (!run.automation_id || automationId !== run.automation_id) reason = CLOSED_BECAUSE.policy;
        else if (!fresh.device_id || !await policyAppliesTo(fresh.policy_id, fresh.device_id)) reason = CLOSED_BECAUSE.device;
        else if (!fresh.current) reason = CLOSED_BECAUSE.checked;
        if (reason) {
          if (await close(run.id, reason)) result.closed += 1;
          continue;
        }
        if (fresh.policy_due) continue;
        await enqueueOrReplaceStale(
          queue, 'execute-run', jobId,
          { type: 'execute-run', runId: run.id, targetDeviceIds: [fresh.device_id!] }, JOB_OPTIONS, LOG,
        );
        result.requeued += 1;
      } catch (error) {
        // The row is unchanged: the next pass takes it again.
        console.error(`${LOG} run ${run.id} could not be handled:`, error);
        captureException(error, undefined, run.device_org_id ? { org_id: run.device_org_id } : undefined, { fingerprint: ['policy-remediation-run-sweep'] });
      }
    }
    if (page.length < PAGE_SIZE) break;
    after = page[page.length - 1]!;
  }
  if (result.requeued > 0 || result.closed > 0) console.warn(`${LOG} pass`, result);
  return result;
}
