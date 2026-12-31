/**
 * The execute claim on a configuration-policy run.
 *
 * The trigger stage writes the run row and queues a job naming it. Before the
 * execute stage runs anything it claims the row for its queue job in one
 * UPDATE: the row is unclaimed and still `running` (the run sweep closes one
 * that did not start in time), or this same job id claimed it less than
 * `CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS` ago (BullMQ's stalled-job re-run of
 * the same job resumes its own run). Any other job naming the row is refused,
 * so two workers never both run one recorded run. Two racing claimers: the row
 * lock makes the second UPDATE re-check after the first commits, and it loses.
 * The claim commits in its own system transaction, before the run executes.
 */
import type { AutomationRunSkipReason } from '@breeze/shared';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { automationActionResults, automationRunDeviceResults, automationRuns } from '../db/schema';

/**
 * How long after it was recorded a run without a job may still start. Until
 * then the run sweep queues it again; after it the run is closed
 * (jobs/automationRunSweep.ts).
 */
export const AUTOMATION_RUN_START_MINUTES = 30;
/**
 * The latest start of anything an automation has in the queue, counted from
 * the time it is for: a slot a job brings (jobs/automationWorker.ts), a run
 * that waits behind a long queue (jobs/automationRunSweep.ts) and a policy's
 * remediation (jobs/policyRemediationRunSweep.ts). Never for a run that has
 * started.
 */
export const AUTOMATION_LATEST_START_MINUTES = 60;

/**
 * How long the job that claimed a run may resume it. Not a limit on a late
 * start: the run was claimed in time. Same bound and reasoning as the erasure
 * and merge request claims.
 */
export const CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS = 6 * 60 * 60;

export async function claimConfigPolicyRunExecution(runId: string, jobId: string): Promise<boolean> {
  if (!jobId) return false;
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .update(automationRuns)
    .set({
      executionClaimedBy: jobId,
      executionClaimedAt: sql`COALESCE(${automationRuns.executionClaimedAt}, now())`,
    })
    .where(and(
      eq(automationRuns.id, runId),
      sql`(
        (${automationRuns.executionClaimedAt} IS NULL AND ${automationRuns.status} = 'running')
        OR (${automationRuns.executionClaimedBy} = ${jobId}
            AND ${automationRuns.executionClaimedAt} > now() - make_interval(secs => ${CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS}))
      )`,
    ))
    .returning({ id: automationRuns.id }), 'automationRunExecutionClaim.claim'));
  return rows.length === 1;
}

/** The policy item and the devices a closed run was recorded with. */
export interface ClosedUnexecutedRun {
  itemKey: string | null;
  deviceIds: string[];
}

/**
 * Closes a recorded configuration-policy run the execute stage is not going to
 * run (its automation was disabled, retired or deleted, no recorded device
 * still resolves to it, or its tenant was refused), so the row the trigger
 * stage wrote does not stay `running` with nothing left to finish it.
 *
 * One transaction, the run row locked first (as every ledger writer does):
 * only a still-`running` row that is this policy's run of this automation
 * (its occurrence key starts with the automation id or, #13838, its item key),
 * that no other job holds (unclaimed, or claimed by this job), that has no
 * action row and no device row past `pending` is closed. Device rows an
 * earlier attempt seeded (`pending`) before it stopped, with no action seeded,
 * are closed with the run (cancelled, failed, or skipped for a run closed
 * completed). A run an attempt already started is left to that attempt and the
 * reconciler. A job that claims the row afterwards finds the run finished and
 * runs nothing. Returns what the closed run had claimed for the quiet period,
 * for the caller to give back; null when it closed nothing.
 */
export async function closeUnexecutedConfigPolicyRun(input: {
  runId: string;
  jobId: string;
  configPolicyAutomationId: string;
  /**
   * #13838 (C10) — the automation's item key, when known: its runs' occurrence
   * keys start with it (`<itemKey>:<triggerKey>:…`); null for an automation
   * that was deleted, whose new-format runs are then left to the run sweep
   * (jobs/automationRunSweep.ts).
   */
  itemKey: string | null;
  configPolicyId: string;
  /** `cancelled` when the automation was disabled, retired or deleted; `skipped` names its reason in `skipReason`. */
  status: 'completed' | 'cancelled' | 'failed' | 'skipped';
  skipReason?: AutomationRunSkipReason;
  reason: string;
}): Promise<ClosedUnexecutedRun | null> {
  const entry = [{
    timestamp: new Date().toISOString(),
    level: input.status === 'failed' ? 'error' : 'warning',
    message: input.reason,
    details: { phase: 'execution_admission', configPolicyAutomationId: input.configPolicyAutomationId },
  }];
  const deviceStatus = input.status === 'completed' ? 'skipped' as const : input.status;
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // The run row first, FOR UPDATE: an action seed holds it FOR KEY SHARE,
    // so none can commit between the checks below and the device-row close.
    await db.select({ id: automationRuns.id }).from(automationRuns)
      .where(eq(automationRuns.id, input.runId)).limit(1).for('update');
    const now = new Date();
    const rows = await db
      .update(automationRuns)
      .set({
        status: input.status,
        ...(input.skipReason ? { skipReason: input.skipReason } : {}),
        completedAt: now,
        logs: sql`COALESCE(${automationRuns.logs}, '[]'::jsonb) || ${JSON.stringify(entry)}::jsonb`,
      })
      .where(and(
        eq(automationRuns.id, input.runId),
        eq(automationRuns.status, 'running'),
        isNull(automationRuns.automationId),
        eq(automationRuns.configPolicyId, input.configPolicyId),
        input.itemKey
          ? sql`(starts_with(${automationRuns.occurrenceKey}, ${`${input.configPolicyAutomationId}:`})
                 OR starts_with(${automationRuns.occurrenceKey}, ${`${input.itemKey}:`}))`
          : sql`starts_with(${automationRuns.occurrenceKey}, ${`${input.configPolicyAutomationId}:`})`,
        sql`(${automationRuns.executionClaimedAt} IS NULL OR ${automationRuns.executionClaimedBy} = ${input.jobId})`,
        sql`NOT EXISTS (SELECT 1 FROM automation_action_results aar WHERE aar.run_id = ${automationRuns.id})`,
        sql`NOT EXISTS (SELECT 1 FROM automation_run_device_results d WHERE d.run_id = ${automationRuns.id} AND ${runDeviceRowStarted()})`,
      ))
      .returning({ itemKey: automationRuns.configItemKey, deviceIds: automationRuns.targetDeviceIds });
    const closed = rows[0];
    if (!closed) return null;
    await db
      .update(automationRunDeviceResults)
      .set({
        status: deviceStatus,
        completedAt: now,
        ...(input.status === 'failed' ? { error: input.reason } : {}),
        updatedAt: now,
      })
      .where(and(
        eq(automationRunDeviceResults.runId, input.runId),
        eq(automationRunDeviceResults.status, 'pending'),
      ));
    return { itemKey: closed.itemKey, deviceIds: closed.deviceIds ?? [] };
  }, 'automationRunExecutionClaim.closeUnexecuted'));
}

/** The run was closed after it was prepared; this action was never sent (jobs/automationRunSweep.ts). */
export const RUN_STOPPED_REASON =
  'The run stopped before every action was sent, so this one was not started. Actions already sent keep their own result.';
export const RUN_DEVICE_IN_MAINTENANCE_REASON =
  'Not run: the device was in a maintenance window that suppresses automations when the run started.';

/** A device row `d` a run has begun with. One it only left out does not count: nothing was sent to it. */
export const runDeviceRowStarted = (): SQL => sql`(d.status <> 'pending' AND NOT (d.status = 'skipped' AND d.error = ${RUN_DEVICE_IN_MAINTENANCE_REASON}))`;

/**
 * Of these runs, as `<run id>|<device id>`: the devices they sent something
 * to, or tried to. An action that was closed unsent is not one.
 */
export async function runDevicesActedOn(
  executor: Pick<typeof db, 'selectDistinct'>,
  runIds: readonly string[],
): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows = await executor
    .selectDistinct({ runId: automationActionResults.runId, deviceId: automationActionResults.deviceId })
    .from(automationActionResults)
    .where(and(
      inArray(automationActionResults.runId, [...runIds]),
      sql`${automationActionResults.status} <> 'pending'`,
      sql`NOT (${automationActionResults.status} IN ('failed', 'skipped')
        AND COALESCE(${automationActionResults.message}, '') IN (${RUN_STOPPED_REASON}, ${RUN_DEVICE_IN_MAINTENANCE_REASON}))`,
    ));
  return new Set(rows.map((row) => `${row.runId}|${row.deviceId}`));
}

/**
 * Leaves devices out of a claimed run because they are in a maintenance window
 * now. A device an earlier attempt of the job sent anything to is not touched;
 * one it only prepared gets its waiting actions closed. Returns every device
 * the run leaves out, also those an earlier attempt did: the decision stands
 * for the run.
 */
export async function leaveOutRunDevicesInMaintenance(runId: string, deviceIds: readonly string[]): Promise<Set<string>> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // The run row first, as every ledger writer: no action can be claimed meanwhile.
    const [run] = await db.select({ status: automationRuns.status }).from(automationRuns)
      .where(eq(automationRuns.id, runId)).limit(1).for('update');
    if (run?.status === 'running' && deviceIds.length > 0) {
      const ids = sql`${`{${deviceIds.join(',')}}`}::uuid[]`;
      const reached = sql`SELECT 1 FROM automation_action_results s
        WHERE s.run_id = ${runId}::uuid AND s.device_id = d.id AND s.status <> 'pending'`;
      await db.execute(sql`
        WITH unreached AS (
          SELECT d.id, d.org_id FROM devices d WHERE d.id = ANY(${ids}) AND NOT EXISTS (${reached})
        ), closed AS (
          UPDATE automation_action_results a
          SET status = 'skipped', terminal_source = 'dispatch', message = ${RUN_DEVICE_IN_MAINTENANCE_REASON},
              completed_at = now(), updated_at = now()
          FROM unreached u
          WHERE a.run_id = ${runId}::uuid AND a.device_id = u.id AND a.status = 'pending'
        )
        INSERT INTO automation_run_device_results (run_id, device_id, org_id, status, error, completed_at)
        SELECT ${runId}::uuid, u.id, u.org_id, 'skipped', ${RUN_DEVICE_IN_MAINTENANCE_REASON}, now() FROM unreached u
        ON CONFLICT (run_id, device_id) DO UPDATE
          SET status = 'skipped', error = EXCLUDED.error, completed_at = now(), updated_at = now()
          WHERE automation_run_device_results.status = 'pending'
      `);
    }
    const skipped = await db
      .select({ deviceId: automationRunDeviceResults.deviceId })
      .from(automationRunDeviceResults)
      .where(and(eq(automationRunDeviceResults.runId, runId), eq(automationRunDeviceResults.status, 'skipped')));
    const actedOn = await runDevicesActedOn(db, [runId]);
    return new Set(skipped.map((row) => row.deviceId).filter((id) => !actedOn.has(`${runId}|${id}`)));
  }, 'automationRunExecutionClaim.leaveOut'));
}
