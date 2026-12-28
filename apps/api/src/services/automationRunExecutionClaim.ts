/**
 * The execute claim on a configuration-policy run.
 *
 * The trigger stage writes the run row and queues a job naming it. Before the
 * execute stage runs anything it claims the row for its queue job in one
 * UPDATE: the row is unclaimed, or this same job id claimed it less than
 * `CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS` ago (BullMQ's stalled-job re-run of
 * the same job resumes its own run). Any other job naming the row is refused,
 * so two workers never both run one recorded run. Two racing claimers: the row
 * lock makes the second UPDATE re-check after the first commits, and it loses.
 * The claim commits in its own system transaction, before the run executes.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { automationRunDeviceResults, automationRuns } from '../db/schema';

/** Same bound and reasoning as the erasure and merge request claims. */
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
        ${automationRuns.executionClaimedAt} IS NULL
        OR (${automationRuns.executionClaimedBy} = ${jobId}
            AND ${automationRuns.executionClaimedAt} > now() - make_interval(secs => ${CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS}))
      )`,
    ))
    .returning({ id: automationRuns.id }), 'automationRunExecutionClaim.claim'));
  return rows.length === 1;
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
 * runs nothing.
 */
export async function closeUnexecutedConfigPolicyRun(input: {
  runId: string;
  jobId: string;
  configPolicyAutomationId: string;
  /**
   * #13838 (C10) — the automation's item key, when known: its runs' occurrence
   * keys start with it (`<itemKey>:<triggerKey>:…`); null for an automation
   * that was deleted, whose new-format runs are then left (an unclaimed run
   * holds no device, see `runningItemRunsHolding`).
   */
  itemKey: string | null;
  configPolicyId: string;
  /** `cancelled` when the automation was disabled, retired or deleted. */
  status: 'completed' | 'cancelled' | 'failed';
  reason: string;
}): Promise<boolean> {
  const entry = [{
    timestamp: new Date().toISOString(),
    level: input.status === 'failed' ? 'error' : 'warning',
    message: input.reason,
    details: { phase: 'execution_admission', configPolicyAutomationId: input.configPolicyAutomationId },
  }];
  const deviceStatus = input.status === 'completed' ? 'skipped' : input.status;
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
        sql`NOT EXISTS (SELECT 1 FROM automation_run_device_results rdr WHERE rdr.run_id = ${automationRuns.id} AND rdr.status <> 'pending')`,
      ))
      .returning({ id: automationRuns.id });
    if (rows.length !== 1) return false;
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
    return true;
  }, 'automationRunExecutionClaim.closeUnexecuted'));
}
