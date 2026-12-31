import type { Queue } from 'bullmq';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { automationRunDeviceResults, automationRuns } from '../db/schema';
import {
  AUTOMATION_LATEST_START_MINUTES,
  AUTOMATION_RUN_START_MINUTES,
  RUN_STOPPED_REASON,
  runDeviceRowStarted,
  runDevicesActedOn,
} from '../services/automationRunExecutionClaim';
import { releaseAutomationRunDevices } from '../services/automationQuietPeriod';
import { closeStalledAutomationRun } from '../services/automationRuntime';
import { enqueueOrReplaceStale, isReusableState } from '../services/bullmqUtils';
import { captureException } from '../services/sentry';
import { configPolicyOccurrenceSlotInstant, configPolicyRunJobIdOf } from './configPolicyAutomationJobShapes';
import type { AutomationQueueJobData } from './queueSchemas';

/**
 * The one-minute pass over automation runs that are still `running` with no
 * job left to finish them. Read from the run rows and their ledger; the queue
 * is only asked whether a job is still live.
 *
 *  - NOT STARTED (no action row, no device past `pending`) with a job that
 *    still waits: left alone, behind a long queue as well, until it is
 *    AUTOMATION_LATEST_START_MINUTES late. Then it is closed as failed, here
 *    or by its own job when that comes first. A run of a schedule counts from
 *    its slot, any other from when it was recorded.
 *  - NOT STARTED and without a job, up to AUTOMATION_RUN_START_MINUTES old:
 *    queued again when the row records the occurrence it is for (a schedule
 *    slot, an event, a signed webhook delivery), because a repeated occurrence
 *    meets that run. The row records its devices and trigger context, and each
 *    action is claimed once, so a second job for it sends nothing twice. So
 *    does the response to a monitor's alert. Any other run (started by hand,
 *    by a call with the webhook secret, by a compliance check) is not queued
 *    again, because its caller may have started another. It is not closed yet
 *    either: `created_at` is the start of the transaction that wrote it, and
 *    its job comes after the commit, which can be minutes later.
 *  - NOT STARTED, without a job, and older: closed as failed, saying that
 *    nothing was sent. A script must not start long after the event or the
 *    click that asked for it. Like every run that fails before its first
 *    action, it publishes no event.
 *  - STARTED, then silent for AUTOMATION_RUN_SILENT_MINUTES: never started
 *    again. What was sent keeps its own result; what was not is closed, and the
 *    outcome is published as usual. For a run older than a day it is not:
 *    nobody should be alerted today about a run of last month.
 *
 * A run of a configuration policy item belongs to the item's row as it was when
 * the run was recorded. A save of the policy writes a new row, whose triggers
 * and actions can be others: such a run is closed, never started from that row.
 *
 * A NOT STARTED remediation run of a compliance policy (`policy:<id>`) is left
 * to the scan for due policies (jobs/policyRemediationRunSweep.ts): only that
 * one knows whether the policy still asks for it. Once such a run has started
 * it is like any other, and closed here when it falls silent.
 */
export const AUTOMATION_RUN_SILENT_MINUTES = 30;
/** Seconds are normal between the commit of a run and its job. */
const FIRST_LOOK_MINUTES = 2;
const QUIET_AFTER_HOURS = 24;
const PAGE_SIZE = 200;
/** The pass ends before the next tick; the rest follows then. */
const MAX_PASS_MS = 40_000;
const LOG = '[AutomationRunSweep]';
const JOB_OPTIONS = { removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } } as const;

export const RUN_NOT_STARTED_REASON =
  `The run did not start within ${AUTOMATION_RUN_START_MINUTES} minutes and was closed. Nothing was sent to a device.`;
export const RUN_NOT_QUEUED_REASON =
  'The run was not in the queue any more, so it did not start and was closed. Nothing was sent to a device. Run it again if it is still needed.';
export const RUN_TOO_LATE_REASON =
  `The run did not start within ${AUTOMATION_LATEST_START_MINUTES / 60} hour of its time and was closed. Nothing was sent to a device.`;
export const RUN_ITEM_REPLACED_REASON =
  'The configuration policy was saved again or the automation was removed before the run started, so it was closed. Nothing was sent to a device.';
export const RUN_NO_RECORD_REASON =
  'The run did not finish and was closed. It is from an earlier version, and there is no record of what it sent.';

export interface AutomationRunSweepResult {
  requeued: number;
  closed: number;
}

type RunningRun = {
  id: string;
  execution_claimed_by: string | null;
  config_policy_id: string | null;
  config_item_key: string | null;
  target_device_ids: string[] | null;
};
type UnstartedRun = RunningRun & {
  automation_id: string | null;
  occurrence_key: string | null;
  late: boolean;
  /** Too late even for a run whose job still waits. */
  too_late: boolean;
  /** The occurrence or the signed delivery it is for is recorded, so nothing else starts it a second time. */
  repeat_safe: boolean;
};
type SilentRun = RunningRun & { quiet: boolean };

const minutes = (n: number) => sql`${n} * interval '1 minute'`;
const NOT_STARTED = sql`
  NOT EXISTS (SELECT 1 FROM automation_action_results a WHERE a.run_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM automation_run_device_results d WHERE d.run_id = r.id AND ${runDeviceRowStarted()})`;

function system<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/** The place of a run in the order the pages are read in: automation_runs_running_created_idx. */
type Cursor = { page_at: string; id: string };
/** One page of running runs, those the half is for marked `due`. */
type ReadPage<T> = (after: Cursor | null) => Promise<Array<T & Cursor & { due: boolean }>>;

/**
 * The page first (`MATERIALIZED`, its size limited), the conditions on it
 * afterwards. Row security hides the statistics of `status`, so in one step
 * the planner expects a large part of the table to be running and reads every
 * action there ever was to test 200 runs. By id alone it would walk the
 * primary key, which is every run there ever was.
 */
function readPage<T>(olderThanMinutes: number, columns: SQL, due: SQL, label: string): ReadPage<T> {
  return (after) => system(async () => await db.execute(sql`
    WITH r AS MATERIALIZED (
      SELECT id, automation_id, config_policy_id, config_item_key, occurrence_key,
             webhook_signature_digest, execution_claimed_by, target_device_ids, triggered_by, created_at
      FROM automation_runs
      WHERE status = 'running' AND created_at < now() - ${minutes(olderThanMinutes)}
        ${after === null ? sql`` : sql`AND (created_at, id) > (${after.page_at}::timestamp, ${after.id}::uuid)`}
      ORDER BY created_at, id
      LIMIT ${PAGE_SIZE}
    )
    SELECT r.id, r.created_at::text AS page_at, r.execution_claimed_by,
           r.config_policy_id, r.config_item_key, r.target_device_ids, ${columns}, (${due}) AS due
    FROM r
    ORDER BY r.created_at, r.id
  `) as unknown as Array<T & Cursor & { due: boolean }>, label);
}

const readUnstarted = readPage<UnstartedRun>(FIRST_LOOK_MINUTES, sql`
  r.automation_id, r.occurrence_key,
  (r.occurrence_key IS NOT NULL OR r.webhook_signature_digest IS NOT NULL) AS repeat_safe,
  r.created_at < now() - ${minutes(AUTOMATION_RUN_START_MINUTES)} AS late,
  r.created_at < now() - ${minutes(AUTOMATION_LATEST_START_MINUTES)} AS too_late
`, sql`r.triggered_by NOT LIKE 'policy:%' AND ${NOT_STARTED}`, 'automationRunSweep.unstarted');

/** Silent runs with work nobody will do any more, or with every action done and no outcome. */
const readSilent = readPage<SilentRun>(AUTOMATION_RUN_SILENT_MINUTES, sql`
  r.created_at < now() - ${QUIET_AFTER_HOURS} * interval '1 hour' AS quiet
`, sql`
  NOT (${NOT_STARTED})
  AND NOT EXISTS (
    SELECT 1 FROM automation_action_results a
    WHERE a.run_id = r.id AND a.updated_at > now() - ${minutes(AUTOMATION_RUN_SILENT_MINUTES)})
  AND NOT EXISTS (
    SELECT 1 FROM automation_run_device_results d
    WHERE d.run_id = r.id AND d.updated_at > now() - ${minutes(AUTOMATION_RUN_SILENT_MINUTES)})
  AND (
    EXISTS (SELECT 1 FROM automation_action_results a WHERE a.run_id = r.id AND a.status = 'pending')
    OR EXISTS (
      SELECT 1 FROM automation_run_device_results d
      WHERE d.run_id = r.id AND d.status IN ('pending', 'running')
        AND NOT EXISTS (SELECT 1 FROM automation_action_results a WHERE a.run_id = r.id AND a.device_id = d.device_id))
    OR NOT EXISTS (
      SELECT 1 FROM automation_action_results a
      WHERE a.run_id = r.id AND a.status IN ('pending', 'dispatching', 'queued', 'delivered', 'running'))
  )
`, 'automationRunSweep.silent');

/**
 * The row of the policy item a policy run was recorded for, by the first entry
 * of its log, and whether that row is still there. Not by the item key: a save
 * of the policy gives the key to a new row.
 */
async function configAutomationOf(run: UnstartedRun): Promise<{ id: string; present: boolean } | null> {
  const [row] = await system(async () => await db.execute(sql`
    SELECT r.automation_id AS id, (c.id IS NOT NULL) AS present
    FROM (
      SELECT logs->0->'details'->>'configPolicyAutomationId' AS automation_id FROM automation_runs WHERE id = ${run.id}::uuid
    ) r
    LEFT JOIN config_policy_automations c ON c.id::text = r.automation_id
  `) as unknown as Array<{ id: string | null; present: boolean }>, 'automationRunSweep.item');
  return row?.id ? { id: row.id, present: row.present } : null;
}

const jobIdOf = (run: { id: string; execution_claimed_by: string | null }): string =>
  run.execution_claimed_by ?? `automation-run-${run.id}`;

/**
 * Closes a run nothing was sent for. The guards are read again under the run
 * lock, which every ledger writer takes first: a job that started meanwhile
 * wins, and one that comes later finds the run finished.
 */
async function closeUnstarted(
  { id: runId, target_device_ids }: Pick<RunningRun, 'id' | 'target_device_ids'>,
  why: string,
  /** The run's own job asks: not when another job has claimed the run. */
  askedByJob?: string,
): Promise<boolean> {
  // A run from before the device list and the action ledger may have sent
  // something without a record of it.
  const reason = target_device_ids ? why : RUN_NO_RECORD_REASON;
  return system(async () => {
    await db.select({ id: automationRuns.id }).from(automationRuns).where(eq(automationRuns.id, runId)).limit(1).for('update');
    const now = new Date();
    const entry = [{ timestamp: now.toISOString(), level: 'error', message: reason, details: { phase: 'run_sweep' } }];
    const closed = await db.update(automationRuns).set({
      status: 'failed',
      completedAt: now,
      logs: sql`COALESCE(${automationRuns.logs}, '[]'::jsonb) || ${JSON.stringify(entry)}::jsonb`,
    }).where(and(
      eq(automationRuns.id, runId),
      eq(automationRuns.status, 'running'),
      askedByJob === undefined ? undefined : claimedByNoOther(askedByJob),
      sql`NOT EXISTS (SELECT 1 FROM automation_action_results a WHERE a.run_id = ${automationRuns.id})`,
      sql`NOT EXISTS (SELECT 1 FROM automation_run_device_results d WHERE d.run_id = ${automationRuns.id} AND ${runDeviceRowStarted()})`,
    )).returning({ id: automationRuns.id });
    if (closed.length === 0) return false;
    await db.update(automationRunDeviceResults)
      .set({ status: 'failed', completedAt: now, error: reason, updatedAt: now })
      .where(and(eq(automationRunDeviceResults.runId, runId), eq(automationRunDeviceResults.status, 'pending')));
    return true;
  }, 'automationRunSweep.closeUnstarted');
}

const claimedByNoOther = (jobId: string): SQL =>
  sql`(${automationRuns.executionClaimedBy} IS NULL OR ${automationRuns.executionClaimedBy} = ${jobId})`;

/** Whether the slot a schedule started this run for is too long ago; false for every other run. */
function slotIsTooLate(occurrenceKey: string | null): boolean {
  if (!occurrenceKey) return false;
  // `schedule:<slot>` for a standalone automation, with the item before it for a policy's.
  const slot = configPolicyOccurrenceSlotInstant(occurrenceKey.startsWith('schedule:') ? `run:${occurrenceKey}` : occurrenceKey);
  return slot !== null && Date.now() - slot.getTime() > AUTOMATION_LATEST_START_MINUTES * 60_000;
}

/**
 * Asked by a run's own job before it starts the run. True: the run comes too
 * late, was closed, and must not start. A run that has started, or that another
 * job has claimed, is not touched.
 */
export async function closeAutomationRunComingTooLate(runId: string, jobId: string): Promise<boolean> {
  const [run] = await system(() => db
    .select({
      id: automationRuns.id,
      execution_claimed_by: automationRuns.executionClaimedBy,
      config_policy_id: automationRuns.configPolicyId,
      config_item_key: automationRuns.configItemKey,
      target_device_ids: automationRuns.targetDeviceIds,
      occurrenceKey: automationRuns.occurrenceKey,
      tooLate: sql<boolean>`${automationRuns.createdAt} < now() - ${minutes(AUTOMATION_LATEST_START_MINUTES)}`,
    })
    .from(automationRuns)
    .where(and(eq(automationRuns.id, runId), eq(automationRuns.status, 'running'), claimedByNoOther(jobId)))
    .limit(1), 'automationRunSweep.comingTooLate');
  if (!run || !(run.tooLate || slotIsTooLate(run.occurrenceKey))) return false;
  if (!await closeUnstarted(run, RUN_TOO_LATE_REASON, jobId)) return false;
  await giveBackDevices(run, new Set());
  return true;
}

/** The run's execute job, from what the run row records; null when the row does not say enough. */
async function executeJob(run: UnstartedRun): Promise<{ name: string; data: AutomationQueueJobData } | null> {
  // A row without its device list would be resolved again from the targets the
  // automation has now, which can be more devices than the run was made for.
  if (!run.target_device_ids) return null;
  if (run.automation_id) return { name: 'execute-run', data: { type: 'execute-run', runId: run.id } };
  if (!run.config_policy_id) return null;
  const item = await configAutomationOf(run);
  if (!item) return null;
  return {
    name: 'execute-config-policy-run',
    data: {
      type: 'execute-config-policy-run',
      configPolicyAutomationId: item.id,
      configPolicyId: run.config_policy_id,
      runId: run.id,
    },
  };
}

/**
 * Every run a read finds, a page at a time. All of them, because a run whose
 * job still waits stays in the result: behind a long queue such runs would
 * fill a single page and hide the ones without a job.
 */
async function eachRun<T extends { id: string }>(read: ReadPage<T>, endAt: number, handle: (run: T) => Promise<void>): Promise<void> {
  for (let after: Cursor | null = null; ;) {
    const page = await read(after);
    for (const run of page) {
      if (!run.due) continue;
      if (Date.now() >= endAt) {
        console.warn(`${LOG} Out of time for this pass; the rest follows in the next one`);
        return;
      }
      try {
        await handle(run);
      } catch (error) {
        // The row is unchanged: the next pass takes it again.
        console.error(`${LOG} run ${run.id} could not be handled:`, error);
        captureException(error, undefined, { runId: run.id }, { fingerprint: ['automation-run-sweep'] });
      }
    }
    if (page.length < PAGE_SIZE) return;
    after = page[page.length - 1]!;
  }
}

/** One half of the pass: a failed read is reported and leaves the other half to run. */
async function settled(half: string, work: Promise<void>): Promise<void> {
  try {
    await work;
  } catch (error) {
    console.error(`${LOG} the pass over runs that are ${half} failed:`, error);
    captureException(error, undefined, undefined, { fingerprint: ['automation-run-sweep', 'read', half] });
  }
}

/** The devices a closed run sent nothing to did not run: the next occurrence of the item may have them. */
async function giveBackDevices(run: RunningRun, actedOn: ReadonlySet<string>): Promise<void> {
  if (!run.config_policy_id || !run.config_item_key || !run.target_device_ids) return;
  const deviceIds = run.target_device_ids.filter((id) => !actedOn.has(`${run.id}|${id.toLowerCase()}`));
  if (deviceIds.length === 0) return;
  await releaseAutomationRunDevices({
    configPolicyId: run.config_policy_id, itemKey: run.config_item_key, runId: run.id, deviceIds,
  });
}

/**
 * The response to a monitor's alert records no occurrence, but is one: its
 * episode admits it once and names the run. Its outbox can also still hold it,
 * for longer than this pass waits (services/subjectResponseOutbox.ts).
 */
async function isMonitorResponse(run: UnstartedRun): Promise<boolean> {
  const rows = await system(async () => await db.execute(sql`
    SELECT 1 FROM automations a
    JOIN monitor_episodes e ON e.monitor_id = a.managed_by_monitor_id
    WHERE a.id = ${run.automation_id}::uuid
      AND e.device_id = ANY(${`{${(run.target_device_ids ?? []).join(',')}}`}::uuid[]) AND e.response_run_id = ${run.id}::uuid
    LIMIT 1
  `) as unknown as unknown[], 'automationRunSweep.monitorResponse');
  return rows.length > 0;
}

export async function sweepUnfinishedAutomationRuns(queue: Queue<AutomationQueueJobData>): Promise<AutomationRunSweepResult> {
  const result: AutomationRunSweepResult = { requeued: 0, closed: 0 };
  const jobState = async (jobId: string): Promise<string | null> => {
    const job = await queue.getJob(jobId);
    return job ? job.getState() : null;
  };

  const startedAt = Date.now();
  /**
   * The state of the run's job: a live one if there is any. A policy run no
   * job has claimed yet has the job id of its occurrence, not its own.
   */
  const stateOf = async (run: UnstartedRun): Promise<string | null> => {
    const own = await jobState(jobIdOf(run));
    if ((own && isReusableState(own)) || run.execution_claimed_by || !run.config_policy_id || !run.occurrence_key) return own;
    const occurrenceJobId = configPolicyRunJobIdOf({
      occurrenceKey: run.occurrence_key, automationId: (await configAutomationOf(run))?.id ?? null, policyId: run.config_policy_id,
    });
    return occurrenceJobId ? jobState(occurrenceJobId) : own;
  };
  const close = async (run: UnstartedRun, why: string): Promise<void> => {
    if (!await closeUnstarted(run, why)) return;
    result.closed += 1;
    await giveBackDevices(run, new Set());
  };
  // Half of the time each: a long queue of runs that wait must not hide the silent ones.
  const unstarted = eachRun(readUnstarted, startedAt + MAX_PASS_MS / 2, async (run) => {
    const state = await stateOf(run);
    // An executing job may be about to write its first row.
    if (state === 'active') return;
    const tooLate = run.too_late || slotIsTooLate(run.occurrence_key);
    if (state && isReusableState(state)) {
      if (tooLate) await close(run, RUN_TOO_LATE_REASON);
      return;
    }
    if (run.late) {
      await close(run, run.repeat_safe ? RUN_NOT_STARTED_REASON : RUN_NOT_QUEUED_REASON);
      return;
    }
    if (tooLate) {
      await close(run, RUN_TOO_LATE_REASON);
      return;
    }
    // Whoever started it by hand or by a call got an error, or can see that it
    // does not run, and may have started another one: this one must not run too.
    if (!run.repeat_safe && !await isMonitorResponse(run)) return;
    if (run.config_policy_id && !run.automation_id && (await configAutomationOf(run))?.present === false) {
      await close(run, RUN_ITEM_REPLACED_REASON);
      return;
    }
    const job = await executeJob(run);
    if (!job) return;
    await enqueueOrReplaceStale(queue as Queue, job.name, jobIdOf(run), job.data, JOB_OPTIONS, LOG);
    result.requeued += 1;
  });

  await settled('not started', unstarted);

  const silent = eachRun(readSilent, startedAt + MAX_PASS_MS, async (run) => {
    const state = await jobState(jobIdOf(run));
    if (state && isReusableState(state)) return;
    await closeStalledAutomationRun(run.id, RUN_STOPPED_REASON, { publish: !run.quiet });
    result.closed += 1;
    await giveBackDevices(run, await system(() => runDevicesActedOn(db, [run.id]), 'automationRunSweep.actedOn'));
  });
  await settled('silent', silent);

  if (result.requeued > 0 || result.closed > 0) console.warn(`${LOG} pass`, result);
  return result;
}
