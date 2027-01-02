import type { Queue } from 'bullmq';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { automationRuns, configPolicyAssignments, configurationPolicies, organizations } from '../db/schema';
import { formatScheduleTriggerKey, CONFIG_POLICY_NOT_RUN_SUFFIX } from '../services/automationRuntime';
import { enqueueOrReplaceStale, isReusableState } from '../services/bullmqUtils';
import { createCronLookback } from '../services/cronDue';
import type { ScheduledAutomationWithTarget } from '../services/featureConfigResolver';
import { getRedis } from '../services/redis';
import { orgConfigurationChangedAt } from '../services/scheduleLookback';
import { captureException } from '../services/sentry';
import {
  collectDueConfigPolicyScheduleDispatches,
  configPolicyScheduleSlotJob,
  configPolicySlotOccurrence,
} from './configPolicyAutomationJobShapes';
import type { AutomationQueueJobData } from './queueSchemas';

/**
 * The schedule scan's look-back: a slot whose minute passed while no scan ran
 * (a restart, Redis away), or whose job was lost before it wrote a run, is
 * queued late instead of dropped. Bounded on purpose:
 *
 *  - at most SCHEDULE_LOOKBACK_MINUTES back, so nothing starts hours late;
 *  - only the latest due slot of a schedule, so an automation that is due
 *    every minute does not run fifteen times after an outage;
 *  - never a slot from before the automation, its policy or the assignment was
 *    last changed, or, for a policy's automation, any configuration policy of the
 *    organizations it can reach (a closer one had its devices until then): switching on a 10:00 automation at 10:05 must not run it.
 *    (A run counts as a change, so a manual run at 10:03 takes the slot's
 *    place.)
 *
 * One run per slot is guaranteed where it always was, by the unique occurrence
 * key of the run row; the reads here only avoid needless jobs. A slot job that
 * completed without a run decided not to run (`noteSlotDecided`), and is not
 * asked again: its tenant may be active again by now, or its devices free.
 */
export const SCHEDULE_LOOKBACK_MINUTES = 15;
/** Longer than any look-back that could still ask for the slot. */
const SLOT_DECIDED_SECONDS = (SCHEDULE_LOOKBACK_MINUTES + 5) * 60;
const slotDecidedKey = (jobId: string): string => `automation-slot-decided:${jobId}`;

const JOB_OPTIONS = { removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } } as const;
const LOG = '[AutomationWorker]';

export interface LookbackAutomation {
  id: string;
  updatedAt: Date;
  cron: string;
  timezone: string;
}

type SlotJob = { name: 'trigger-schedule' | 'trigger-config-policy-schedule'; jobId: string; data: AutomationQueueJobData };

/** The latest due slot, when it is an earlier minute than the scan's own. */
type MissedSlotOf = (cron: string, timezone: string) => Date | null;

function missedSlotReader(scanDate: Date): MissedSlotOf {
  const latest = createCronLookback(scanDate, SCHEDULE_LOOKBACK_MINUTES);
  const currentMinute = Math.floor(scanDate.getTime() / 60_000) * 60_000;
  return (cron, timezone) => {
    try {
      const slot = latest(cron, timezone);
      return slot && slot.getTime() < currentMinute ? slot : null;
    } catch {
      // A schedule that cannot be evaluated is the scan's to report.
      return null;
    }
  };
}

async function standaloneJobs(automations: readonly LookbackAutomation[], missedSlot: MissedSlotOf): Promise<SlotJob[]> {
  const missed = automations.flatMap((automation) => {
    const slot = missedSlot(automation.cron, automation.timezone);
    return slot && automation.updatedAt.getTime() <= slot.getTime()
      ? [{ id: automation.id, slot, slotKey: formatScheduleTriggerKey(slot) }]
      : [];
  });
  if (missed.length === 0) return [];
  const recorded = await db
    .select({ automationId: automationRuns.automationId, occurrenceKey: automationRuns.occurrenceKey })
    .from(automationRuns)
    .where(and(
      inArray(automationRuns.automationId, [...new Set(missed.map((m) => m.id))]),
      inArray(automationRuns.occurrenceKey, [...new Set(missed.map((m) => `schedule:${m.slotKey}`))]),
    ));
  const done = new Set(recorded.map((row) => `${row.automationId}|${row.occurrenceKey}`));
  return missed.filter((m) => !done.has(`${m.id}|schedule:${m.slotKey}`)).map((m) => ({
    name: 'trigger-schedule' as const,
    jobId: `automation-schedule-${m.id}-${m.slotKey}`,
    data: { type: 'trigger-schedule' as const, automationId: m.id, slotKey: m.slotKey, scanAt: m.slot.toISOString() },
  }));
}

async function configPolicyJobs(candidates: readonly ScheduledAutomationWithTarget[], missedSlot: MissedSlotOf): Promise<SlotJob[]> {
  const bySlot = new Map<number, ScheduledAutomationWithTarget[]>();
  for (const candidate of candidates) {
    if (!candidate.trigger.cron) continue;
    const slot = missedSlot(candidate.trigger.cron, candidate.trigger.timezone || 'UTC');
    if (!slot || candidate.automation.updatedAt.getTime() > slot.getTime()) continue;
    const list = bySlot.get(slot.getTime()) ?? [];
    list.push(candidate);
    bySlot.set(slot.getTime(), list);
  }
  if (bySlot.size === 0) return [];

  const policyIds = [...new Set([...bySlot.values()].flat().map((candidate) => candidate.policyId))];
  const policies = await db
    .select({
      id: configurationPolicies.id,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      updatedAt: configurationPolicies.updatedAt,
    })
    .from(configurationPolicies)
    .where(inArray(configurationPolicies.id, policyIds));
  const assignments = await db
    .select({
      policyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      createdAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, policyIds));
  /** By owner, so that the policies of one organization or partner share the read. */
  const reachChangedAt = new Map<string, number>();
  const changedAt = new Map<string, number>();
  for (const { id, orgId, partnerId, updatedAt } of policies) {
    const owner = orgId ?? partnerId;
    if (!owner) continue;
    let reach = reachChangedAt.get(owner);
    if (reach === undefined) {
      const at = await orgConfigurationChangedAt(orgId ? eq(organizations.id, orgId) : eq(organizations.partnerId, owner));
      reach = at?.getTime() ?? Infinity;
      reachChangedAt.set(owner, reach);
    }
    changedAt.set(id, Math.max(updatedAt.getTime(), reach));
  }
  const assignedAt = new Map(assignments.map((a) => [`${a.policyId}|${a.level}|${a.targetId}`, a.createdAt.getTime()]));

  const due = [...bySlot].flatMap(([at, list]) => {
    const slot = new Date(at);
    const settled = list.filter((candidate) => (changedAt.get(candidate.policyId) ?? Infinity) <= at
      && (assignedAt.get(`${candidate.policyId}|${candidate.assignmentLevel}|${candidate.assignmentTargetId}`) ?? Infinity) <= at);
    const slotKey = formatScheduleTriggerKey(slot);
    return collectDueConfigPolicyScheduleDispatches(settled, slot).map((dispatch) => {
      const automation = settled.find((candidate) => candidate.automation.id === dispatch.configPolicyAutomationId)!.automation;
      return {
        policyId: dispatch.policyId,
        occurrence: configPolicySlotOccurrence(automation, dispatch.legacyShape ? undefined : dispatch.triggerKey, slotKey),
        ...configPolicyScheduleSlotJob(dispatch, slotKey, slot.toISOString()),
      };
    });
  });
  if (due.length === 0) return [];
  // A slot that ran has its occurrence; one that was recorded as not run has it with the suffix.
  const recorded = await db
    .select({ policyId: automationRuns.configPolicyId, occurrenceKey: automationRuns.occurrenceKey })
    .from(automationRuns)
    .where(and(
      isNull(automationRuns.automationId),
      inArray(automationRuns.configPolicyId, [...new Set(due.map((d) => d.policyId))]),
      inArray(automationRuns.occurrenceKey, due.flatMap((d) => [d.occurrence, `${d.occurrence}${CONFIG_POLICY_NOT_RUN_SUFFIX}`])),
    ));
  const done = new Set(recorded.map((row) => `${row.policyId}|${row.occurrenceKey}`));
  return due
    .filter((d) => !done.has(`${d.policyId}|${d.occurrence}`) && !done.has(`${d.policyId}|${d.occurrence}${CONFIG_POLICY_NOT_RUN_SUFFIX}`))
    .map(({ data, jobId }) => ({ name: 'trigger-config-policy-schedule' as const, jobId, data }));
}

/**
 * Marks a slot job as done, whatever it decided. The job itself does not tell:
 * the queue keeps only its newest completed jobs, often for less than a
 * minute. Never throws: without the mark the slot can be asked again, which
 * its run row or the job's own checks answer.
 */
export async function noteSlotDecided(jobId: string | undefined): Promise<void> {
  if (!jobId) return;
  try {
    await getRedis()?.set(slotDecidedKey(jobId), '1', 'EX', SLOT_DECIDED_SECONDS);
  } catch (error) {
    console.error(`${LOG} Could not note that slot job ${jobId} is done:`, error);
  }
}

/** What the schedule scan read, for the look-back that follows it. */
export interface MissedSlotScan {
  scanDate: Date;
  automations: readonly LookbackAutomation[];
  configPolicyCandidates: readonly ScheduledAutomationWithTarget[];
}

/** Call with no DB context held. Returns how many slots it queued late. */
export async function queueMissedScheduleSlots(scan: MissedSlotScan, queue: Queue<AutomationQueueJobData>): Promise<number> {
  const missedSlot = missedSlotReader(scan.scanDate);
  const jobs = await withSystemDbAccessContext(async () => [
    ...await standaloneJobs(scan.automations, missedSlot),
    ...await configPolicyJobs(scan.configPolicyCandidates, missedSlot),
  ], 'automationScheduleLookback.read');
  if (jobs.length === 0) return 0;
  const redis = getRedis();
  if (!redis) throw new Error('schedule look-back: Redis is unavailable');
  const decided = await redis.mget(...jobs.map((job) => slotDecidedKey(job.jobId)));
  let queued = 0;
  for (const [n, { name, jobId, data }] of jobs.entries()) {
    if (decided[n]) continue;
    try {
      // Still on its way, or done.
      const state = await (await queue.getJob(jobId))?.getState();
      if (state && (state === 'completed' || isReusableState(state))) continue;
      await enqueueOrReplaceStale(queue as Queue, name, jobId, data, JOB_OPTIONS, LOG);
      queued += 1;
    } catch (error) {
      // The next scan asks for this slot again.
      console.error(`${LOG} Could not queue the missed slot ${jobId}:`, error);
      captureException(error, undefined, { jobId }, { fingerprint: ['automation-schedule-lookback'] });
    }
  }
  if (queued > 0) console.warn(`${LOG} Queued ${queued} schedule slot(s) of the last ${SCHEDULE_LOOKBACK_MINUTES} minutes late`);
  return queued;
}
