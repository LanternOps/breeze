/**
 * Automation Worker
 *
 * Handles:
 * - schedule trigger scans
 * - event trigger dispatch
 * - execution of automation runs
 */

import { captureException } from '../services/sentry';
import { recordAlertDeviceConsumerSkipped, recordEventDeviceConsumerSkipped } from '../services/alertDeviceConsumerMetrics';
import { isDeviceSubjectEvent } from '../services/deviceSubjectEvents';
import { Job, Queue, Worker } from 'bullmq';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { groupOwnerMatchesDeviceOrg } from '../services/deviceGroupOwnership';
import * as dbModule from '../db';
import { isTransientLockError, pgErrorCode } from '../utils/pgErrors';
import {
  automationRuns,
  automations,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
  deviceGroups,
  monitorDeviceState,
  organizations,
} from '../db/schema';
import { type BreezeEvent } from '../services/eventBus';
import {
  type AutomationTrigger,
  type AutomationTargetDiagnostics,
  type AutomationTriggerContext,
  automationOwnerRefusalForOccurrence,
  automationTargetIncludesDevice,
  checkAutomationTargetsWithinSiteScope,
  createAutomationRunRecord,
  executeAutomationRun,
  executeConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRunNotStarted,
  CONFIG_POLICY_NOT_RUN_SUFFIX,
  type ConfigPolicyRunTrigger,
  formatScheduleTriggerKey,
  isCronDue,
  normalizeAutomationTrigger,
  resolveAutomationTargetDeviceIds,
  resolveAutomationTargetsDetailed,
} from '../services/automationRuntime';
import { devicesInPlaceSince, isLateSlot } from '../services/scheduleLookback';
import {
  scanScheduledAutomations,
  resolveAutomationsForDevice,
  resolveAutomationsForDeviceWithPolicy,
  resolveMaintenanceConfigForDevice,
  isInMaintenanceWindow,
  type ScheduledAutomationWithTarget,
} from '../services/featureConfigResolver';
import { getBullMQConnection, isRedisAvailable } from '../services/redis';
import {
  configPolicyOccurrenceRecorded,
  configPolicyOccurrenceRun,
  legacyScheduleTrigger,
  loadItemTriggerList,
  loadItemTriggers,
} from '../services/configPolicyAutomationTriggerReads';
import {
  claimAutomationDevices,
  configPolicyRunIdFor,
  countTriggerOutcome,
  releaseAutomationRunDevices,
  takeAutomationEventRunSlot,
} from '../services/automationQuietPeriod';
import { isReusableState } from '../services/bullmqUtils';
import { assertQueueJobName, parseQueueJobData } from '../services/bullmqValidation';
import { automationQueueJobDataSchema, type AutomationAssignmentLevel, type AutomationQueueJobData } from './queueSchemas';
import {
  collectDueConfigPolicyScheduleDispatches,
  configPolicyEventOccurrenceFor,
  configPolicyEventRunJobId,
  configPolicyScheduleOccurrence,
  configPolicyScheduleSlotJob,
  configPolicySlotOccurrence,
  configPolicySlotRunJobId,
  isConfigPolicyOccurrenceOf,
  legacyConfigPolicyScheduleOccurrence,
} from './configPolicyAutomationJobShapes';
import { closeAutomationRunComingTooLate, RUN_ITEM_REPLACED_REASON, sweepUnfinishedAutomationRuns } from './automationRunSweep';
import { closeRemediationOutOfReach } from './policyRemediationRunSweep';
import { noteSlotDecided, queueMissedScheduleSlots, type LookbackAutomation, type MissedSlotScan } from './automationScheduleLookback';
import { attachWorkerObservability } from './workerObservability';
import { reportUnevaluableSchedule, scheduleIsEvaluable } from '../services/unevaluableScheduleReport';
import { policyWorkflowApplies } from '../services/monitors/conversion/workflows';
import { ALERT_RULE_GROUP_SKIP_REASON, alertRuleGroupReach, type AlertRuleGroupReach } from '../services/alertRuleGroupReach';
import { recordEpisodeResponse } from '../services/monitors/episodeService';
import { admitSubjectResponse, drainSubjectResponseOutbox } from '../services/subjectResponseOutbox';
import { loadOpenTriggerAlert } from '../services/automationTriggerAlert';
import {
  AUTOMATION_LATEST_START_MINUTES,
  claimConfigPolicyRunExecution,
  closeUnexecutedConfigPolicyRun,
  leaveOutRunDevicesInMaintenance,
} from '../services/automationRunExecutionClaim';
import { reconcileAutomationRun } from '../services/automationActionResults';
import { checkDeviceMaintenanceWindows, resolveMaintenanceSettingsForDevices } from '../services/maintenanceWindowBatch';
import { getUserPermissions, canAccessSite } from '../services/permissions';
import { writeAuditEvent, requestLikeFromSnapshot } from '../services/auditEvents';
import { createExecutionTargetScan, auditRefusedExecutionGroups, type ExecutionTargetScan } from '../services/executionTargetGating';
import { readExecutionGroupMembers } from '../services/executionGroupMembers';
import { notHoldingOrgCondition } from '../services/unassignedPool/selectorPredicate';
import { isUnassignedPoolOrgType } from '../services/unassignedPool/orgType';
import {
  AutomationTenantInactiveError,
  automationOwnerAcceptsWork,
  automationTargetsOfActiveTenants,
  orgAcceptsAutomationWork,
} from '../services/tenantWorkEligibility';
import { occurrenceKey, type AutomationRunSkipReason } from '@breeze/shared';
import {
  OccurrenceClaimedError,
  claimOccurrence,
  currentConversionForAutomation,
  eventInstant,
  eventOccurrenceKey,
  legacyPrefers,
  loadSwitchedConvertedAutomations,
  reportOccurrenceAnomaly,
  scheduleInstantFromSlotKey,
  switchedConvertedAutomationCondition,
  type ClaimExisting,
  type ConversionStateView,
  type ShadowFanoutView,
} from '../services/flows/conversion/claims';
import type { ShadowRunTrigger } from '../services/flows/conversion/shadow';

/**
 * #5221 B4 — the shadow hooks load on first use: only a row with a shadow
 * conversion ever reaches them, so the worker (and every suite that mocks its
 * DB and schema partially) never loads the converter's read path otherwise.
 */
const loadShadow = () => import('../services/flows/conversion/shadow');

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};
/** `fn` in a savepoint of the held transaction: a failed statement rolls back to it and leaves the transaction usable. */
const runInSavepoint = async <T>(fn: () => Promise<T>): Promise<T> => {
  const savepoint = dbModule.withDbTransaction;
  return typeof savepoint === 'function' ? savepoint(fn) : fn();
};
const runOutsideDbAccess = <T>(fn: () => T): T => {
  const outside = dbModule.runOutsideDbContext;
  return typeof outside === 'function' ? outside(fn) : fn();
};

/** Devices per bulk read of maintenance settings. */
const MAINTENANCE_READ_CHUNK = 500;

/** Check if a Drizzle/Postgres error is "relation does not exist" (42P01). */
function isRelationNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const cause = (error as { cause?: { code?: string } }).cause;
  // eslint-disable-next-line breeze/no-direct-sqlstate -- Existing guard explicitly reads the Drizzle driver cause.
  return cause?.code === '42P01';
}

const _missingTableWarned = new Set<string>();
function logMissingTableWarning(worker: string, feature: string): void {
  const key = `${worker}:${feature}`;
  if (!_missingTableWarned.has(key)) {
    _missingTableWarned.add(key);
    console.warn(`[${worker}] Config policy tables not found — run "pnpm db:migrate" to create them. Skipping ${feature} scan.`);
  }
}

const AUTOMATION_QUEUE = 'automations';
const SCHEDULE_SCAN_INTERVAL_MS = 60 * 1000;

// Per-variant types are derived from the Zod union so they can never drift from
// the schema validated at the dequeue boundary (see queueSchemas.ts:233-241).
type TriggerScheduleJobData = Extract<AutomationQueueJobData, { type: 'trigger-schedule' }>;
type TriggerEventJobData = Extract<AutomationQueueJobData, { type: 'trigger-event' }>;
type ExecuteRunJobData = Extract<AutomationQueueJobData, { type: 'execute-run' }>;
type TriggerConfigPolicyScheduleJobData = Extract<AutomationQueueJobData, { type: 'trigger-config-policy-schedule' }>;
type ExecuteConfigPolicyRunJobData = Extract<AutomationQueueJobData, { type: 'execute-config-policy-run' }>;

// Shared shape for a resolved (level, targetId) assignment pair, matching the
// element type of the schema's assignmentTargets[] array.
type ConfigPolicyAssignmentTarget = { level: AutomationAssignmentLevel; targetId: string };

type AutomationJobData = AutomationQueueJobData;

let automationQueue: Queue<AutomationJobData> | null = null;
let automationWorker: Worker<AutomationJobData> | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizePayload(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function getNestedValue(payload: Record<string, unknown>, path: string): unknown {
  const segments = path.split('.').filter(Boolean);
  if (segments.length === 0) return undefined;

  let cursor: unknown = payload;
  for (const segment of segments) {
    if (!isPlainRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }

  return cursor;
}

function valuesEqual(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string') {
    return String(actual ?? '') === expected;
  }

  if (typeof expected === 'number' || typeof expected === 'boolean') {
    return expected === actual;
  }

  if (Array.isArray(expected)) {
    if (Array.isArray(actual)) {
      return expected.every((item) => actual.includes(item));
    }
    return expected.includes(actual);
  }

  if (isPlainRecord(expected) && isPlainRecord(actual)) {
    return Object.entries(expected).every(([key, value]) => valuesEqual(value, actual[key]));
  }

  return expected === actual;
}

function matchesEventFilter(filter: Record<string, unknown> | undefined, payload: Record<string, unknown>): boolean {
  if (!filter) return true;

  for (const [key, expected] of Object.entries(filter)) {
    const actual = getNestedValue(payload, key);
    if (!valuesEqual(expected, actual)) {
      return false;
    }
  }

  return true;
}

export function shouldTriggerScheduleAutomation(trigger: Extract<AutomationTrigger, { type: 'schedule' }>, scanDate: Date): boolean {
  return isCronDue(trigger.cronExpression, trigger.timezone, scanDate);
}

export function shouldTriggerEventAutomation(
  trigger: Extract<AutomationTrigger, { type: 'event' }>,
  eventType: string,
  payload: Record<string, unknown>,
): boolean {
  return trigger.eventType === eventType && matchesEventFilter(trigger.filter, payload);
}

// Moved to ./configPolicyAutomationJobShapes (#13838); re-exported for existing callers.
export { collectDueConfigPolicyScheduleDispatches, type DueConfigPolicyScheduleDispatch } from './configPolicyAutomationJobShapes';

export function getAutomationQueue(): Queue<AutomationJobData> {
  if (!automationQueue) {
    automationQueue = new Queue<AutomationJobData>(AUTOMATION_QUEUE, {
      connection: getBullMQConnection(),
    });
  }

  return automationQueue;
}

export async function enqueueConfigPolicyRun(
  data: ExecuteConfigPolicyRunJobData,
  stableJobId?: string,
): Promise<{ jobId?: string }> {
  const queue = getAutomationQueue();

  if (stableJobId) {
    const existing = await queue.getJob(stableJobId);
    if (existing) {
      const state = await existing.getState();
      if (isReusableState(state)) {
        return { jobId: existing.id ? String(existing.id) : stableJobId };
      }
      await existing.remove().catch((error) => {
        console.error(`[AutomationWorker] Failed to remove stale config-policy run job ${stableJobId}:`, error);
      });
    }
  }

  const job = await queue.add(
    'execute-config-policy-run',
    data,
    {
      ...(stableJobId ? { jobId: stableJobId } : {}),
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 500 },
    },
  );

  return { jobId: job.id ? String(job.id) : stableJobId };
}

async function executeRunInline(
  runId: string,
  targetDeviceIds?: string[],
  triggerContext?: AutomationTriggerContext,
): Promise<void> {
  if (await closeRemediationOutOfReach(runId)) return;
  await runWithSystemDbAccess(async () => {
    await executeAutomationRun(runId, targetDeviceIds, triggerContext);
  });
}

export async function enqueueAutomationRun(
  runId: string,
  targetDeviceIds?: string[],
  triggerContext?: AutomationTriggerContext,
): Promise<{ enqueued: boolean; jobId?: string }> {
  if (!isRedisAvailable()) {
    setImmediate(() => {
      executeRunInline(runId, targetDeviceIds, triggerContext).catch((error) => {
        console.error(`[AutomationWorker] Inline run execution failed for ${runId}:`, error);
      });
    });

    return { enqueued: false };
  }

  try {
    const queue = getAutomationQueue();
    // '-' separator (not ':') — BullMQ rejects custom jobIds whose colon-split
    // length !== 3, and this 2-part id would throw. See #1101.
    const stableJobId = `automation-run-${runId}`;
    const existing = await queue.getJob(stableJobId);
    if (existing) {
      const state = await existing.getState();
      if (isReusableState(state)) {
        return {
          enqueued: true,
          jobId: existing.id ? String(existing.id) : stableJobId,
        };
      }
      await existing.remove().catch((error) => {
        console.error(`[AutomationWorker] Failed to remove stale automation run job ${stableJobId}:`, error);
      });
    }

    const job = await queue.add(
      'execute-run',
      {
        type: 'execute-run',
        runId,
        targetDeviceIds,
        ...(triggerContext ? { triggerContext } : {}),
      },
      {
        jobId: stableJobId,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    );

    return {
      enqueued: true,
      jobId: job.id ? String(job.id) : undefined,
    };
  } catch (error) {
    console.error(`[AutomationWorker] Failed to enqueue run ${runId}, using inline fallback:`, error);

    setImmediate(() => {
      executeRunInline(runId, targetDeviceIds, triggerContext).catch((err) => {
        console.error(`[AutomationWorker] Inline fallback failed for ${runId}:`, err);
      });
    });

    return { enqueued: false };
  }
}

type ScheduleScan = { due: number; missedSlots: MissedSlotScan };

async function processScanSchedules(scanAt: string): Promise<{ due: number }> {
  return { due: (await scanSchedules(scanAt)).due };
}

/**
 * The minute tick: queue what is due now, then what the last minutes missed,
 * then finish the runs no job will finish. The last ones are recovery: they
 * never delay or fail the first or each other, they run also when the first has
 * failed, and each opens its own short contexts.
 */
async function processScheduleTick(scanAt: string): Promise<{ due: number }> {
  const recover = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await runOutsideDbAccess(fn);
    } catch (error) {
      console.error(`[AutomationWorker] ${what} failed:`, error);
      captureException(error);
    }
  };
  let scan: ScheduleScan | undefined;
  try {
    scan = await runWithSystemDbAccess(() => scanSchedules(scanAt));
    return { due: scan.due };
  } finally {
    const missedSlots = scan?.missedSlots;
    if (missedSlots) await recover('Look-back for missed schedule slots', () => queueMissedScheduleSlots(missedSlots, getAutomationQueue()));
    await recover('Dispatch of monitor responses', drainCommittedSubjectResponses);
    await recover('Sweep of unfinished runs', () => sweepUnfinishedAutomationRuns(getAutomationQueue()));
  }
}

async function scanSchedules(_scanAt: string): Promise<ScheduleScan> {
  const scanDate = new Date();

  const queue = getAutomationQueue();
  const slotKey = formatScheduleTriggerKey(scanDate);

  // ---- Standalone automations scan ----
  const candidates = await db
    .select()
    .from(automations)
    .where(eq(automations.enabled, true));
  // #5221 B2 (Decision 6) — legacy keeps loading SWITCHED rows (the switch
  // disabled them), for the occurrences it still prefers: those before
  // switch_at. A row disabled any other way is never read here.
  const switchedRows = await loadSwitchedConvertedAutomations(db);
  const slotInstant = new Date(Math.floor(scanDate.getTime() / 60_000) * 60_000);

  let due = 0;
  const lookback: LookbackAutomation[] = [];

  const entries: Array<{ automation: typeof candidates[number]; switched: ConversionStateView | null }> = [
    ...candidates.map((automation) => ({ automation, switched: null })),
    ...switchedRows.map(({ automation, conversion }) => ({ automation, switched: conversion })),
  ];
  for (const { automation, switched } of entries) {
    const row = { kind: 'automation', id: automation.id } as const;
    let trigger;
    try {
      trigger = normalizeAutomationTrigger(automation.trigger);
    } catch {
      if (isPlainRecord(automation.trigger) && automation.trigger.type === 'schedule') {
        reportUnevaluableSchedule(row, 'malformed_trigger');
      }
      continue;
    }

    if (trigger.type !== 'schedule') {
      continue;
    }

    if (!scheduleIsEvaluable(row, trigger.cronExpression, trigger.timezone)) {
      continue;
    }

    // A switched row is left out: its flow has a look-back of its own.
    if (!switched) {
      lookback.push({ id: automation.id, updatedAt: automation.updatedAt, cron: trigger.cronExpression, timezone: trigger.timezone });
    }

    if (!shouldTriggerScheduleAutomation(trigger, scanDate)) {
      continue;
    }

    if (switched && !legacyPrefers(switched, slotInstant, false)) {
      continue;
    }

    due += 1;

    await queue.add(
      'trigger-schedule',
      {
        type: 'trigger-schedule',
        automationId: automation.id,
        slotKey,
        scanAt: scanDate.toISOString(),
        ...(switched ? { enqueuedWhileUnswitched: false } : {}),
      },
      {
        jobId: `automation-schedule-${automation.id}-${slotKey}`,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    );
  }

  // ---- Config policy automations scan ----
  let configPolicyCandidates: ScheduledAutomationWithTarget[] = [];
  try {
    configPolicyCandidates = await scanScheduledAutomations();
    const dueConfigPolicyDispatches = collectDueConfigPolicyScheduleDispatches(configPolicyCandidates, scanDate);

    for (const dispatch of dueConfigPolicyDispatches) {
      due += 1;
      // The legacy trigger's job keeps the v0.133.0 shape and id for one
      // release (configPolicyAutomationJobShapes.ts, remove with B3 #13842).
      const { data, jobId } = configPolicyScheduleSlotJob(dispatch, slotKey, scanDate.toISOString());
      await queue.add('trigger-config-policy-schedule', data, {
        jobId,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      });
    }
  } catch (error: unknown) {
    // If config policy tables don't exist yet (migration not run), log once and skip
    if (isRelationNotFoundError(error)) {
      logMissingTableWarning('AutomationWorker', 'config policy automations');
    } else {
      console.error('[AutomationWorker] Failed to scan config policy automations:', error);
      throw error; // Propagate so BullMQ can retry the job
    }
  }

  return { due, missedSlots: { scanDate, automations: lookback, configPolicyCandidates } };
}

/**
 * #7187 — what a trigger handler decided inside its transaction. `afterCommit`
 * (the #3445 continuation shape) carries the `execute-run` enqueue: the run row
 * is INSERTed in the handler's transaction, and the execute-run worker reads it
 * on its own connection, so the job must not exist until that row commits.
 * Enqueued inside the transaction, a fast worker finds no run and throws
 * `Automation run not found`, and a rollback leaves a job for a run that never
 * existed.
 */
type TriggerAdmission<R extends object> = R & { afterCommit?: () => Promise<void> };

/**
 * Runs a trigger handler in its own system transaction, then — only once that
 * transaction has committed — runs the enqueue it deferred. A transaction that
 * throws (including a failed commit) propagates before `afterCommit` runs, so a
 * rolled-back run is never enqueued. The worker calls these under
 * `runOutsideDbAccess`, so this transaction is the outermost one and really
 * commits when it returns.
 */
async function commitThenEnqueue<R extends object>(
  admit: () => Promise<TriggerAdmission<R>>,
): Promise<R> {
  const { afterCommit, ...result } = await runWithSystemDbAccess(admit);
  if (afterCommit) await afterCommit();
  return result as unknown as R;
}

type TriggerResult = { runId?: string; skipped?: string; claimedBy?: ClaimExisting };

/**
 * How far a schedule trigger's scan time may lie from now. The scanner stamps
 * the job with the minute it scanned and the job normally runs within
 * seconds. A job that waited out a worker outage longer than the age bound is
 * dropped (the next scan schedules the next slot); a scan time ahead of now is
 * never legitimate beyond clock skew.
 */
const SCHEDULE_SLOT_MAX_AGE_MS = AUTOMATION_LATEST_START_MINUTES * 60 * 1000;
const SCHEDULE_SLOT_MAX_LEAD_MS = 5 * 60 * 1000;
const COMPACT_SLOT_KEY_RE = /^[0-9]{12}$/;

/**
 * A schedule trigger's slot and scan time come from its queue job. They are
 * accepted only when the slot is the UTC minute of the scan time (the
 * occurrence claim is keyed on the slot, the due test runs on the scan time,
 * so the two must agree) and the scan time is recent. Whether the schedule is
 * due at that time is still decided from the automation row in the database.
 * Returns the skip reason, or null when the slot is acceptable.
 */
function scheduleSlotRefusal(data: { slotKey: string; scanAt: string }, now = Date.now()): string | null {
  const scanDate = new Date(data.scanAt);
  if (Number.isNaN(scanDate.getTime()) || typeof data.slotKey !== 'string' || !COMPACT_SLOT_KEY_RE.test(data.slotKey)) {
    return 'schedule_slot_mismatch';
  }
  const minute = new Date(Math.floor(scanDate.getTime() / 60_000) * 60_000);
  const expected = `${minute.getUTCFullYear()}${String(minute.getUTCMonth() + 1).padStart(2, '0')}`
    + `${String(minute.getUTCDate()).padStart(2, '0')}${String(minute.getUTCHours()).padStart(2, '0')}`
    + `${String(minute.getUTCMinutes()).padStart(2, '0')}`;
  if (data.slotKey !== expected) return 'schedule_slot_mismatch';
  const offset = scanDate.getTime() - now;
  if (offset > SCHEDULE_SLOT_MAX_LEAD_MS || -offset > SCHEDULE_SLOT_MAX_AGE_MS) {
    return 'schedule_slot_out_of_window';
  }
  return null;
}


/**
 * #5221 B2 (Decision 6) — the legacy half of the occurrence-claim contract,
 * for a STANDALONE row (classes M, A and P can never carry a conversion and
 * never reach this). Runs inside the admission transaction, right before the
 * run insert:
 *  - locks the automation row and reads its generation
 *    (`currentConversionForAutomation`); no generation ⇒ today's path, no hook;
 *  - `legacyPrefers` false ⇒ the occurrence is not attempted at all;
 *  - otherwise returns the `onCreated` hook that claims the occurrence in the
 *    run's own transaction and, on a conflict, throws `OccurrenceClaimedError`
 *    so the run rolls back with it.
 * An occurrence with no key (an event id that is not a uuid) is admitted
 * without a claim; a switched flow never attempts it.
 */
async function legacyOccurrenceGate(
  automation: typeof automations.$inferSelect,
  o: { key: string | null; instant: Date | null; enqueuedWhileUnswitched: boolean; eventLabel?: string },
): Promise<{
  skip?: 'occurrence_not_preferred';
  onCreated?: NonNullable<Parameters<typeof createAutomationRunRecord>[0]['onCreated']>;
  conversion?: ConversionStateView;
}> {
  const conversion = await currentConversionForAutomation(db, automation.id);
  if (!conversion) return {};
  if (o.eventLabel !== undefined) {
    if (!o.key) reportOccurrenceAnomaly('flow_conversion_event_key_unbuildable', 'legacy', o.eventLabel);
    else if (!o.instant) reportOccurrenceAnomaly('flow_conversion_event_instant_missing', 'legacy', o.key);
  }
  if (!legacyPrefers(conversion, o.instant, o.enqueuedWhileUnswitched)) return { skip: 'occurrence_not_preferred', conversion };
  const key = o.key;
  if (!key) {
    if (o.eventLabel === undefined) console.warn(`[AutomationWorker] automation ${automation.id}: occurrence has no claim key; admitted without a claim`);
    return { conversion };
  }
  return {
    conversion,
    onCreated: async (tx, run) => {
      const claim = await claimOccurrence(tx, {
        automationId: automation.id,
        owner: { orgId: automation.orgId, partnerId: automation.partnerId },
        keys: [key],
        engine: 'legacy',
        conversionId: conversion.id,
        legacyRunId: run.id,
        occurrenceAt: o.instant,
      });
      if (!claim.ok) throw new OccurrenceClaimedError(claim.existing);
    },
  };
}

/** `createAutomationRunRecord` with the gate's hook; a lost claim becomes the `occurrence_claimed` skip. */
async function createGatedRunRecord(
  options: Parameters<typeof createAutomationRunRecord>[0],
  onCreated: Parameters<typeof createAutomationRunRecord>[0]['onCreated'],
): Promise<Awaited<ReturnType<typeof createAutomationRunRecord>> | { claimedBy: ClaimExisting }> {
  try {
    return await createAutomationRunRecord(onCreated ?{ ...options, onCreated } : options);
  } catch (err) {
    if (err instanceof OccurrenceClaimedError) return { claimedBy: err.existing };
    throw err;
  }
}

/**
 * #5221 B4 (Decision 3) — after a legacy run of a SHADOW row commits, compare
 * it with the converted draft (target set, fleet cap, would-park). Gated on the
 * conversion the occurrence gate already read: a row without a conversion, or
 * a switched / reverted one, does nothing here. Best effort: the observation
 * never throws, and this wrapper guarantees a failure can never fail the run.
 */
async function observeShadowAfterRun(
  conversion: ConversionStateView | undefined,
  automation: typeof automations.$inferSelect,
  run: ShadowRunTrigger,
  legacyTargetIds: readonly string[],
): Promise<void> {
  if (conversion?.state !== 'shadow') return;
  try {
    const { observeShadowRun } = await loadShadow();
    await observeShadowRun({
      conversionId: conversion.id,
      automation: { id: automation.id, orgId: automation.orgId, partnerId: automation.partnerId },
      run,
      legacyTargetIds,
    });
  } catch (err) {
    console.error(`[AutomationWorker] shadow observation failed for automation ${automation.id}`, err);
    captureException(err);
  }
}

/** #5221 B4 — the fan-out's trigger comparison for a shadow row (both directions). Never throws. */
async function observeShadowTrigger(
  conversionId: string,
  shadow: ShadowFanoutView,
  event: BreezeEvent<Record<string, unknown>>,
  legacyMatched: boolean,
): Promise<void> {
  try {
    const { recordShadow, shadowTriggerVerdict } = await loadShadow();
    const verdict = shadowTriggerVerdict({ flowTrigger: shadow.flowTrigger, eventType: event.type, payload: event.payload, legacyMatched });
    if (verdict) await recordShadow(conversionId, { ...verdict, documentDigest: shadow.documentDigest });
  } catch (err) {
    console.error(`[AutomationWorker] shadow trigger comparison failed for conversion ${conversionId}`, err);
    captureException(err);
  }
}

/**
 * An automation of an organization or partner that is not active is refused
 * at run creation (`AutomationTenantInactiveError`). The occurrence is skipped:
 * the admission transaction rolls back, nothing is enqueued, and nothing
 * catches it up later. The catch is outside that transaction.
 */
async function skipWhenTenantInactive(
  automationId: string,
  admit: () => Promise<TriggerResult>,
): Promise<TriggerResult> {
  try {
    return await admit();
  } catch (err) {
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    console.debug(`[AutomationWorker] Skipping automation ${automationId}: tenant_inactive (${err.reason})`);
    return { skipped: 'tenant_inactive' };
  }
}

/**
 * A replayed occurrence of a tenant that is not active: its existing run is
 * queued again with the run's own recorded devices (none when the run was
 * closed, whose job then does nothing), and with the trigger context the
 * trigger path recorded on the run row when it has one. The context comes
 * from that row, never from the event payload; the executor reads the row's
 * copy in any case.
 */
function replayedRunAdmission(
  replay: { run: { id: string; triggerContext?: AutomationTriggerContext | null }; targetDeviceIds: string[] },
): TriggerAdmission<TriggerResult> {
  const triggerContext = replay.run.triggerContext ?? undefined;
  return {
    runId: replay.run.id,
    afterCommit: async () => {
      if (triggerContext) {
        await enqueueAutomationRun(replay.run.id, replay.targetDeviceIds, triggerContext);
      } else {
        await enqueueAutomationRun(replay.run.id, replay.targetDeviceIds);
      }
    },
  };
}

function processTriggerSchedule(data: TriggerScheduleJobData): Promise<TriggerResult> {
  return skipWhenTenantInactive(data.automationId, () => commitThenEnqueue(() => admitTriggerSchedule(data)));
}

async function admitTriggerSchedule(
  data: TriggerScheduleJobData,
): Promise<TriggerAdmission<TriggerResult>> {
  const slotRefusal = scheduleSlotRefusal(data);
  if (slotRefusal) {
    console.warn(`[AutomationWorker] Skipping schedule trigger for automation ${data.automationId}: ${slotRefusal} (slot ${data.slotKey}, scanAt ${data.scanAt})`);
    return { skipped: slotRefusal };
  }
  // #5221 B2: or a switched row (its own predicate; see the scan).
  const [automation] = await db
    .select()
    .from(automations)
    .where(and(
      eq(automations.id, data.automationId),
      or(eq(automations.enabled, true), switchedConvertedAutomationCondition()),
    ))
    .limit(1);

  if (!automation) {
    return { skipped: 'automation_not_found_or_disabled' };
  }

  // The owner first: for a tenant that is not active, no permission load, no
  // target resolution and no audit entry. A refusal is thrown (the occurrence
  // is skipped); an occurrence that already has a run gets it back.
  const ownerRefusal = await automationOwnerRefusalForOccurrence({
    automation,
    occurrenceKey: `schedule:${data.slotKey}`,
  });
  if (ownerRefusal) return replayedRunAdmission(ownerRefusal);

  let trigger;
  try {
    trigger = normalizeAutomationTrigger(automation.trigger);
  } catch {
    return { skipped: 'invalid_trigger' };
  }

  if (trigger.type !== 'schedule') {
    return { skipped: 'not_schedule_trigger' };
  }

  const scanDate = new Date(data.scanAt);
  if (!shouldTriggerScheduleAutomation(trigger, scanDate)) {
    return { skipped: 'not_due' };
  }

  // Unattended cron dispatch: checkAutomationTargetsWithinSiteScope otherwise
  // only runs at create/update time and at manual-trigger time (both have a
  // caller in the request), against the target set resolved THEN. A `groups`
  // target that resolved to 0 (or fewer) devices at that time passes cleanly;
  // members added to the group since — including ones outside the creator's
  // site allowlist — are targeted by this schedule run with no recheck at
  // all. Re-derive the creator's CURRENT site allowlist and re-resolve the
  // CURRENT target set here, dropping anything outside it, before the run is
  // created. An unrestricted creator (no allowedSiteIds) is unaffected.
  let boundDeviceIds: string[] | undefined;
  let boundTargetDiagnostics: AutomationTargetDiagnostics | undefined;
  if (automation.createdBy) {
    const perms = await getUserPermissions(automation.createdBy, {
      orgId: automation.orgId ?? undefined,
      partnerId: automation.partnerId ?? undefined,
    });
    if (perms?.allowedSiteIds) {
      const check = await checkAutomationTargetsWithinSiteScope(automation, perms);
      if (!check.ok) {
        if (check.unbounded) {
          console.warn(
            `[AutomationWorker] Skipping automation ${automation.id}: schedule_target_unbounded_outside_site_ceiling`,
          );
          return { skipped: 'schedule_target_unbounded_outside_site_ceiling' };
        }

        // Reuse the target set `checkAutomationTargetsWithinSiteScope` already
        // resolved instead of re-resolving here: group/filter membership (and
        // Field-provenance exclusions, which are computed fresh on every
        // resolution) can change between two independent calls, so a second
        // resolution is not guaranteed to agree with the one the site-scope
        // decision above was actually based on.
        const outOfScope = new Set(check.outOfScopeDeviceIds);
        boundDeviceIds = check.targetDeviceIds.filter((id) => !outOfScope.has(id));
        // #8598 — a broken group target must still fail the run visibly.
        boundTargetDiagnostics = check.targetDiagnostics;

        writeAuditEvent(requestLikeFromSnapshot({}), {
          orgId: automation.orgId ?? null,
          action: 'automation.schedule_run_targets_dropped_outside_site_ceiling',
          resourceType: 'automation',
          resourceId: automation.id,
          result: 'success',
          actorType: 'system',
          details: {
            droppedDeviceIds: check.outOfScopeDeviceIds,
            slotKey: data.slotKey,
          },
        });

        if (boundDeviceIds.length === 0 && !boundTargetDiagnostics?.problems.length) {
          return { skipped: 'schedule_targets_all_outside_site_ceiling' };
        }
      }
    }
  }

  // Made up for after its minute: a device that came to its place since is not
  // one that the schedule was for.
  if (isLateSlot(scanDate, new Date())) {
    if (!boundDeviceIds) {
      const { deviceIds, warnings, problems } = await resolveAutomationTargetsDetailed(automation);
      boundDeviceIds = deviceIds;
      boundTargetDiagnostics = { warnings, problems };
    }
    const targeted = boundDeviceIds.length;
    boundDeviceIds = await devicesInPlaceSince(boundDeviceIds, scanDate);
    if (targeted > 0 && boundDeviceIds.length === 0 && !boundTargetDiagnostics?.problems.length) {
      return { skipped: 'schedule_targets_all_moved_since' };
    }
  }

  // #5221 B2 — the claim is the UTC ISO minute of the slot (automation_runs
  // keeps legacy's compact spelling; claims.ts reads both as history).
  const slotInstant = scheduleInstantFromSlotKey(data.slotKey);
  const gate = await legacyOccurrenceGate(automation, {
    key: slotInstant ? occurrenceKey.schedule(slotInstant) : null,
    instant: slotInstant,
    enqueuedWhileUnswitched: data.enqueuedWhileUnswitched ?? true,
  });
  if (gate.skip) return { skipped: gate.skip };

  // #3189 — the slot is the occurrence. A replay of this job (stalled-job
  // recovery) gets the run the first attempt minted back, and the enqueue
  // below then either dedupes on the stable `automation-run-<runId>` job id,
  // resumes a half-dispatched run, or short-circuits a finished one.
  const created = await createGatedRunRecord({
    automation,
    triggeredBy: `schedule:${data.slotKey}`,
    details: {
      slotKey: data.slotKey,
      scanAt: data.scanAt,
    },
    ...(boundDeviceIds ? { boundDeviceIds } : {}),
    ...(boundDeviceIds && boundTargetDiagnostics ? { targetDiagnostics: boundTargetDiagnostics } : {}),
    occurrenceKey: `schedule:${data.slotKey}`,
  }, gate.onCreated);
  if ('claimedBy' in created) return { skipped: 'occurrence_claimed', claimedBy: created.claimedBy };
  const { run, targetDeviceIds } = created;

  return {
    runId: run.id,
    // #7187 — enqueued only after this transaction commits (commitThenEnqueue).
    afterCommit: async () => {
      await enqueueAutomationRun(run.id, targetDeviceIds);
      // A replayed job that got its first run back was observed the first time.
      if (!created.reused) await observeShadowAfterRun(gate.conversion, automation, { kind: 'schedule', at: slotInstant }, targetDeviceIds);
    },
  };
}

/** Recheck maintenance at both boundaries; a failed lookup must not run a workflow. */
async function policyWorkflowMaintenanceSuppressed(deviceId: string): Promise<boolean> {
  try {
    const settings = await resolveMaintenanceConfigForDevice(deviceId);
    if (!settings) return false;
    const window = isInMaintenanceWindow(settings);
    return window.active && window.suppressAutomations;
  } catch (error) {
    console.warn(`[AutomationWorker] Maintenance check failed for workflow device ${deviceId}, skipping:`, error);
    return true;
  }
}

/** Waits before the 2nd and 3rd attempt of an event's target check. */
const TARGET_CHECK_RETRY_DELAYS_MS = [50, 250] as const;

/**
 * A failure a short retry can clear: a lost lock race (deadlock,
 * serialization, lock timeout) or a cancelled statement (a statement timeout,
 * such as the filter engine's own limit). Anything else is a fault.
 */
function isTransientTargetCheckError(error: unknown): boolean {
  return isTransientLockError(error) || pgErrorCode(error) === '57014';
}

/**
 * `automationTargetIncludesDevice` for an event's device, in a savepoint of
 * the admission transaction, tried at most three times when it fails for a
 * transient reason. A failure is never an answer: the last one, or any other
 * error, fails the trigger-event job as before, with no run and no skip.
 */
async function checkEventDeviceTarget(
  automation: Parameters<typeof automationTargetIncludesDevice>[0] & { id: string },
  device: Parameters<typeof automationTargetIncludesDevice>[1],
): ReturnType<typeof automationTargetIncludesDevice> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runInSavepoint(() => automationTargetIncludesDevice(automation, device));
    } catch (error) {
      const delayMs = TARGET_CHECK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isTransientTargetCheckError(error)) throw error;
      console.warn(
        `[AutomationWorker] Target check for automation ${automation.id} failed (${pgErrorCode(error)}); `
        + `trying again (attempt ${attempt + 2} of ${TARGET_CHECK_RETRY_DELAYS_MS.length + 1})`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** The run an earlier admission of this event already committed, if any (`automation_runs_automation_occurrence_uq`). */
async function committedEventOccurrenceRun(
  automationId: string,
  eventId: string | undefined,
): Promise<{ id: string } | undefined> {
  if (!eventId) return undefined;
  const [run] = await db
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .where(and(eq(automationRuns.automationId, automationId), eq(automationRuns.occurrenceKey, `event:${eventId}`)))
    .limit(1);
  return run;
}

function processTriggerEvent(data: TriggerEventJobData): Promise<TriggerResult> {
  return skipWhenTenantInactive(data.automationId, () => commitThenEnqueue(() => admitTriggerEvent(data)));
}

async function admitTriggerEvent(
  data: TriggerEventJobData,
): Promise<TriggerAdmission<TriggerResult>> {
  // #5221 B2: or a switched row (see the scan).
  const [automation] = await db
    .select()
    .from(automations)
    .where(and(
      eq(automations.id, data.automationId),
      or(and(eq(automations.enabled, true), isNull(automations.retiredAt)), switchedConvertedAutomationCondition()),
    ))
    .limit(1);

  if (!automation) {
    return { skipped: 'automation_not_found_or_disabled' };
  }

  // The owner first, as in the scheduled admission.
  const ownerRefusal = await automationOwnerRefusalForOccurrence({
    automation,
    ...(data.eventId ? { occurrenceKey: `event:${data.eventId}` } : {}),
  });
  if (ownerRefusal) {
    return replayedRunAdmission(ownerRefusal);
  }

  let trigger;
  try {
    trigger = normalizeAutomationTrigger(automation.trigger);
  } catch {
    return { skipped: 'invalid_trigger' };
  }

  if (trigger.type !== 'event') {
    return { skipped: 'event_mismatch' };
  }

  const payload = normalizePayload(data.eventPayload);
  const isPolicyWorkflow = Boolean(trigger.filter?._policyWorkflow);
  if (trigger.filter?._policyWorkflow) {
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : undefined;
    if (!deviceId || !await policyWorkflowApplies(automation, deviceId, db)) {
      return { skipped: 'policy_workflow_not_assigned' };
    }
    if (await policyWorkflowMaintenanceSuppressed(deviceId)) {
      return { skipped: 'maintenance_window' };
    }
    const { _policyWorkflow, ...filter } = trigger.filter!;
    trigger = { ...trigger, filter };
  }
  // A managed automation's alert event is matched on the alert row's rule and
  // severity, the same values its run records below; the payload only names
  // the alert.
  const managedRow = typeof automation.managedByAgentId === 'string'
    || typeof automation.managedByMonitorId === 'string';
  const managedTriggerAlert = managedRow && data.eventType.startsWith('alert.') && typeof payload.deviceId === 'string'
    ? await loadOpenTriggerAlert(payload.alertId, payload.deviceId)
    : undefined;
  const filterPayload = managedTriggerAlert
    ? { ...payload, severity: managedTriggerAlert.severity, ruleId: managedTriggerAlert.ruleId }
    : payload;
  if (!shouldTriggerEventAutomation(trigger, data.eventType, filterPayload)) {
    return { skipped: 'filter_mismatch' };
  }

  // Alert events without a device must never fall back to static/org targets.
  if (data.eventType.startsWith('alert.') && typeof payload.deviceId !== 'string') {
    console.warn(`[AutomationWorker] Skipping automation ${automation.id}: alert_has_no_device`, {
      reason: 'alert_has_no_device', automationId: automation.id,
      alertId: payload.alertId ?? null, eventId: data.eventId ?? null,
      orgId: data.eventOrgId ?? payload.orgId ?? automation.orgId,
      owner: payload.owner ?? { kind: payload.ownerKind ?? null, ref: payload.ownerRef ?? null },
    });
    recordAlertDeviceConsumerSkipped('automation');
    return { skipped: 'alert_has_no_device' };
  }

  // Nor may a vendor event about a computer that is not a Breeze device.
  if (isDeviceSubjectEvent(data.eventType) && typeof payload.deviceId !== 'string') {
    console.warn(`[AutomationWorker] Skipping automation ${automation.id}: event_has_no_device`, {
      reason: 'event_has_no_device', automationId: automation.id, eventType: data.eventType,
      eventId: data.eventId ?? null, orgId: data.eventOrgId ?? payload.orgId ?? automation.orgId,
    });
    recordEventDeviceConsumerSkipped(data.eventType);
    return { skipped: 'event_has_no_device' };
  }

  // `typeof === 'string'` rather than `!== null`: an absent property (a
  // partially-selected row) would read as MANAGED under `!== null` and start
  // binding/skipping every ordinary customer automation. Fail toward unmanaged.
  const isAgentManaged = typeof automation.managedByAgentId === 'string';
  // #5289 — a compiled MONITOR automation binds the same way. It is an ordinary
  // `alert.triggered` event automation with no conditions and no trigger
  // deviceIds, so without this it falls through to "every device in the owning
  // org" (every org under the partner, for a partner-wide monitor): one disk
  // alert on one workstation would run the monitor's response fleet-wide.
  const isMonitorManaged = typeof automation.managedByMonitorId === 'string';
  const isManaged = isAgentManaged || isMonitorManaged;
  let boundDeviceIds: string[] | undefined;
  let boundTargetDiagnostics: AutomationTargetDiagnostics | undefined;
  let triggerContext: AutomationTriggerContext | undefined;
  if (isManaged) {
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : null;
    if (!deviceId) {
      // A managed automation binds to the triggering device — an event with no
      // device has nothing to act on. Skip loudly, never fan out.
      return { skipped: 'managed_automation_event_has_no_device' };
    }
    if (isAgentManaged && typeof payload.automationId === 'string') {
      // Alert was CREATED by an automation (create_alert publishes automationId).
      // Triaging automation output invites feedback loops; deliberate default
      // until wave 6 revisits it.
      return { skipped: 'managed_automation_skips_automation_created_alerts' };
    }
    // #5290 — a monitor whose recurrence latch fired pauses its own compiled
    // response for THIS device only. The latch and the pause are written under
    // the state row lock before the alert is ever published, so this read can
    // never observe a half-latched pair.
    if (isMonitorManaged) {
      // W03 Task 11 — only the episode's atomic first-alert owner runs its
      // compiled response. Two subjects on the same device both publish
      // `alert.triggered`, but exactly one carries `responsesOwner: true`
      // (Task 8's `linkEpisodeAlert` CAS). Returns before even reading pause
      // state or `monitorDeviceState`, so a non-owner event costs one query.
      if (payload.responsesOwner === false) {
        return { skipped: 'subject_alert_not_response_owner' };
      }
      const monitorId = automation.managedByMonitorId as string;
      const [state] = await db
        .select({ paused: monitorDeviceState.responsesPaused })
        .from(monitorDeviceState)
        .where(
          and(
            eq(monitorDeviceState.monitorId, monitorId),
            eq(monitorDeviceState.deviceId, deviceId),
          ),
        )
        .limit(1);

      if (state?.paused) {
        await recordEpisodeResponse({ monitorId, deviceId, outcome: 'skipped_paused' });
        return { skipped: 'monitor_responses_paused' };
      }
    }

    boundDeviceIds = [deviceId];
    // The trigger context recorded on the run feeds agent admission and patch
    // routing, so it comes from database rows, never from the event payload.
    // An alert event must name an open alert of this device in the device's
    // current organization; severity and rule are that row's. Any other event
    // type has no row to read: it records no alert, severity or rule, and the
    // executor admits such a trigger at the lowest severity.
    if (data.eventType.startsWith('alert.')) {
      const alert = managedTriggerAlert;
      if (!alert) {
        console.warn(`[AutomationWorker] Skipping automation ${automation.id}: managed_automation_alert_not_open (device ${deviceId}, event ${data.eventId ?? 'missing'})`);
        return { skipped: 'managed_automation_alert_not_open' };
      }
      triggerContext = {
        alertId: alert.id,
        eventId: data.eventId ?? null,
        severity: alert.severity,
        ruleId: alert.ruleId,
      };
    } else {
      triggerContext = { alertId: null, eventId: data.eventId ?? null, severity: null, ruleId: null };
    }
  } else if (typeof payload.deviceId === 'string') {
    // Event targets must not fall back to the static fleet-wide conditions.
    // Recheck current ownership: the device/org may have moved since publication.
    const [device] = await db
      .select({ id: devices.id, orgId: devices.orgId, partnerId: organizations.partnerId, siteId: devices.siteId })
      .from(devices)
      .innerJoin(organizations, eq(devices.orgId, organizations.id))
      .where(eq(devices.id, payload.deviceId))
      .limit(1);
    const belongsToOwner = device && (automation.orgId
      ? device.orgId === automation.orgId
      : automation.partnerId && device.partnerId === automation.partnerId);
    if (!belongsToOwner) {
      console.warn(`[AutomationWorker] Skipping automation ${automation.id}: event_device_outside_automation_scope (device ${payload.deviceId})`);
      return { skipped: 'event_device_outside_automation_scope' };
    }

    // Event triggers bind straight to the triggering device with no site
    // check — checkAutomationTargetsWithinSiteScope only runs at create/update
    // time, against the resolved STATIC target set. A site-restricted creator
    // could therefore end up with an automation whose event trigger fires on
    // devices at sites outside their allowlist, whenever that device raises
    // the subscribed event. Re-derive the creator's CURRENT site ceiling here
    // (it may have narrowed since creation) and re-check the actual device.
    if (automation.createdBy) {
      const perms = await getUserPermissions(automation.createdBy, {
        orgId: automation.orgId ?? undefined,
        partnerId: automation.partnerId ?? undefined,
      });
      const ceiling = perms?.allowedSiteIds;
      if (ceiling && !(typeof device.siteId === 'string' && canAccessSite(perms!, device.siteId))) {
        console.warn(`[AutomationWorker] Skipping automation ${automation.id}: event_device_outside_automation_site_ceiling (device ${payload.deviceId})`);
        return { skipped: 'event_device_outside_automation_site_ceiling' };
      }
    }

    // The automation's own device target applies to the event's device: it
    // runs only when a scheduled run of the same automation would include
    // that device now. A target with problems (a refused or missing group, a refused filter)
    // includes no device. The device id is the stored one, whatever case the
    // event payload used.
    const target = await checkEventDeviceTarget(automation, { deviceId: device.id, orgId: device.orgId });
    if (!target.included) {
      // A replay of an event whose run was already committed (a crash between
      // the commit and the enqueue) gets that run queued again for its device,
      // even if the device has left the target since.
      const committed = await committedEventOccurrenceRun(automation.id, data.eventId);
      if (committed) {
        return { runId: committed.id, afterCommit: () => enqueueAutomationRun(committed.id, [device.id]).then(() => undefined) };
      }
      const reason = target.problems.length > 0 ? 'event_automation_target_unresolvable' : 'event_device_outside_automation_target';
      // The resolver's reasons (codes, group ids, field names): a refused
      // target reads differently from an ordinary non-match.
      const reasons = [...target.problems, ...target.warnings];
      const why = reasons.length > 0 ? `: ${reasons.join('; ')}` : '';
      console.warn(`[AutomationWorker] Skipping automation ${automation.id}: ${reason} (device ${device.id})${why}`);
      return { skipped: reason };
    }

    boundDeviceIds = [device.id];
    boundTargetDiagnostics = { warnings: target.warnings, problems: [] };
  }

  // #13824 A3d — an alert whose rule reached the device through a group (a
  // rule that targets the group, or a monitor attached through it) starts an
  // automation only for the group's execution members: an ordinary group's
  // stored members, a reviewed group's admitted devices
  // (alertRuleGroupReach.ts). Detection itself keeps the stored members.
  if (data.eventType.startsWith('alert.') && boundDeviceIds?.length === 1) {
    const deviceId = boundDeviceIds[0]!;
    const reach = await alertRuleGroupReach(payload.alertId, deviceId);
    if (!reach.acts) {
      // A replay of an event whose run was already committed gets that run
      // queued again, as the target check above does.
      const committed = await committedEventOccurrenceRun(automation.id, data.eventId);
      if (committed) {
        const context = triggerContext;
        return {
          runId: committed.id,
          afterCommit: () => (context ? enqueueAutomationRun(committed.id, [deviceId], context) : enqueueAutomationRun(committed.id, [deviceId]))
            .then(() => undefined),
        };
      }
      console.warn(
        `[AutomationWorker] Skipping automation ${automation.id}: ${ALERT_RULE_GROUP_SKIP_REASON} `
        + `(device ${deviceId}, rule ${reach.ruleId}, group ${reach.groupId ?? 'via monitor'}, ${reach.why})`,
      );
      return { skipped: ALERT_RULE_GROUP_SKIP_REASON };
    }
  }

  // W03 Task 10 — a hardware-subject event routes through the durable
  // response-admission outbox instead of the legacy synchronous path: the
  // admission CAS on `monitor_episodes.responses_admitted_at` is the
  // single-response-owner guarantee, and `automation.started` publishes only
  // after that admission transaction commits. Missing/NULL-subject events
  // (every other monitor-managed or unmanaged automation) keep today's path,
  // including recurrence actions.
  if (isMonitorManaged && typeof payload.subjectKey === 'string') {
    if (payload.responsesOwner !== true || typeof payload.episodeId !== 'string'
        || typeof payload.alertId !== 'string' || !boundDeviceIds?.[0] || !triggerContext) {
      return { skipped: 'subject_response_identity_missing' };
    }
    return admitSubjectResponse({
      automation,
      episodeId: payload.episodeId,
      alertId: payload.alertId,
      deviceId: boundDeviceIds[0],
      eventType: data.eventType,
      eventId: data.eventId,
      eventTimestamp: data.eventTimestamp,
      triggerContext,
    });
  }

  // #5221 B2 — a standalone row only: classes M, A and P never carry a
  // conversion (the converter refuses managed_row / policy_workflow), so their
  // admission is left exactly as it was.
  let onCreated: Parameters<typeof createAutomationRunRecord>[0]['onCreated'];
  let conversion: ConversionStateView | undefined;
  if (!isManaged && !isPolicyWorkflow) {
    const gate = await legacyOccurrenceGate(automation, {
      key: eventOccurrenceKey(data.eventId),
      instant: eventInstant(data.eventTimestamp),
      enqueuedWhileUnswitched: data.enqueuedWhileUnswitched ?? true,
      eventLabel: `event:${data.eventId ?? 'missing'}`,
    });
    if (gate.skip) return { skipped: gate.skip };
    onCreated = gate.onCreated;
    conversion = gate.conversion;
  }

  const created = await createGatedRunRecord({
    automation,
    triggeredBy: `event:${data.eventType}`,
    details: {
      eventId: data.eventId,
      eventType: data.eventType,
      eventTimestamp: data.eventTimestamp,
    },
    ...(boundDeviceIds ? { boundDeviceIds } : {}),
    ...(boundDeviceIds && boundTargetDiagnostics ? { targetDiagnostics: boundTargetDiagnostics } : {}),
    ...(triggerContext ? { triggerContext } : {}),
    // #3189 — one run per (automation, event). Without an event id there is no
    // occurrence identity to deduplicate on.
    ...(data.eventId ? { occurrenceKey: `event:${data.eventId}` } : {}),
  }, onCreated);
  if ('claimedBy' in created) return { skipped: 'occurrence_claimed', claimedBy: created.claimedBy };
  const { run, targetDeviceIds } = created;

  // #5290 — record the response attempt on the OPEN episode for the pair. The
  // outcome walks forward only: automationActionResults terminalises it to
  // completed/failed when the run finishes.
  if (isMonitorManaged && boundDeviceIds?.[0]) {
    const actions = Array.isArray(automation.actions) ? automation.actions : [];
    await recordEpisodeResponse({
      monitorId: automation.managedByMonitorId as string,
      deviceId: boundDeviceIds[0],
      runId: run.id,
      outcome: actions.length === 0 ? 'skipped_no_response' : 'queued',
    });
  }

  return {
    runId: run.id,
    // #7187 — enqueued only after this transaction commits (commitThenEnqueue).
    afterCommit: async () => {
      if (triggerContext) {
        await enqueueAutomationRun(run.id, targetDeviceIds, triggerContext);
      } else {
        await enqueueAutomationRun(run.id, targetDeviceIds);
      }
      if (!created.reused) await observeShadowAfterRun(conversion, automation, { kind: 'event', eventType: data.eventType, payload }, targetDeviceIds);
    },
  };
}

async function processExecuteRun(
  data: ExecuteRunJobData,
  jobId = `automation-run-${data.runId}`,
): Promise<{ runId: string; skipped?: string }> {
  // After an outage the queue brings its jobs before the minute's sweep has looked.
  if (await closeAutomationRunComingTooLate(data.runId, jobId)) return { runId: data.runId, skipped: 'run_too_late' };
  if (await closeRemediationOutOfReach(data.runId)) return { runId: data.runId, skipped: 'policy_not_for_device' };
  await executeAutomationRun(data.runId, data.targetDeviceIds, data.triggerContext);
  return { runId: data.runId };
}

// ============================================
// Config Policy Automation Handlers
// ============================================

/**
 * Resolves target device IDs based on an assignment level and target ID.
 *   - device:       just the single device
 *   - device_group: all devices in the group
 *   - site:         all devices at the site
 *   - organization: all devices in the org
 *   - partner:      all devices across all orgs belonging to the partner
 *
 * Quick Support exclusion: ephemeral devices (`devices.isEphemeral`) live in the
 * hidden per-partner 'quick_support' org and are a stranger's personal machine
 * borrowed for one ~20-minute session. That org stays inside technicians'
 * accessibleOrgIds for RLS reasons, so the partner-wide fan-out would otherwise
 * resolve them and run the MSP's automation scripts on a home PC. Every branch
 * that resolves a SET of devices filters them out; the explicit device-level
 * branches are by-id lookups of an operator-chosen target and are left alone.
 */
/** @internal exported for tests */
/**
 * What a schedule slot's targets resolved through reviewed groups (#13824):
 * the reviewed groups, their admitted devices before the device filters, their
 * stored members no person admitted, and the targets that are not reviewed
 * groups (any other level, an ordinary or refused group).
 */
export interface ReviewedTargetCounts { groups: number; admitted: number; notAdmitted: number; otherTargets: number }

export async function resolveDeviceIdsForAssignment(
  assignmentLevel: string,
  assignmentTargetId: string,
  // null for partner-owned library policies (#1724, #2280) — they have no
  // single owning org and may carry a partner-level assignment (resolved
  // across all the partner's orgs) AND/OR org/site/group/device-level SUBSET
  // assignments into individual orgs under the partner.
  policyOrgId: string | null,
  // The policy's own partnerId (set for partner-owned policies, null for
  // org-owned ones). Used ONLY to re-clamp subset (org/site/group/device)
  // resolution below when policyOrgId is null — see the comment above the
  // switch for why this exists (#2286, mirroring the patch-scheduler fix in
  // PR #2285).
  policyPartnerId: string | null,
  // Shared by every assignment of one run, so each group's member check runs once.
  scan: ExecutionTargetScan = createExecutionTargetScan(),
  // Counts the reviewed groups resolved and their stored members no person
  // admitted (#13824), for the run record. Optional; the device list is the same.
  reviewed?: ReviewedTargetCounts,
): Promise<string[]> {
  if (reviewed && assignmentLevel !== 'device_group') reviewed.otherTargets += 1;
  if (assignmentLevel === 'partner') {
    // A partner-wide policy (policyOrgId null, #1724) resolves EVERY device
    // under the assigned partner. A legacy org-owned policy at partner level
    // (now rejected at assign time) still clamps to its own org as a backstop.
    const conditions = [
      eq(organizations.partnerId, assignmentTargetId),
      eq(devices.isEphemeral, false),
      // Never a device parked in the partner's holding org.
      notHoldingOrgCondition(),
    ];
    if (policyOrgId) conditions.push(eq(devices.orgId, policyOrgId));
    const partnerDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .innerJoin(organizations, eq(devices.orgId, organizations.id))
      .where(and(...conditions));
    return partnerDevices.map((d) => d.id);
  }

  // Every remaining level is org/site/group/device-scoped. For an org-owned
  // policy, policyOrgId clamps the target to the policy's own org as
  // defense-in-depth. For a partner-owned library policy (#2280) resolving a
  // SUBSET assignment — org/site/group/device, not the partner-wide 'partner'
  // level above — policyOrgId is null: there is no single owning org to clamp
  // to, since the same policy can carry subset assignments into several of the
  // partner's orgs. The target itself was partner-scoped at ASSIGN time
  // (validateAssignmentTarget), but that check is a point-in-time snapshot —
  // if the target org is later reparented to a different partner, the stale
  // assignment row would otherwise still resolve those devices (TOCTOU). So
  // every subset branch below re-clamps to the policy's partner on every run
  // via an inner join on organizations, the same re-verification the
  // 'partner' branch above already does for assignmentTargetId (#2286).
  const needsPartnerClamp = !policyOrgId && Boolean(policyPartnerId);

  switch (assignmentLevel) {
    case 'device': {
      if (needsPartnerClamp) {
        const [device] = await db
          .select({ id: devices.id })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .where(and(eq(devices.id, assignmentTargetId), eq(organizations.partnerId, policyPartnerId!)))
          .limit(1);
        return device ? [device.id] : [];
      }
      const conditions = [eq(devices.id, assignmentTargetId)];
      if (policyOrgId) conditions.push(eq(devices.orgId, policyOrgId));
      const [device] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(...conditions))
        .limit(1);
      return device ? [device.id] : [];
    }

    case 'device_group': {
      // Execution-target field-provenance tiering — a device_group-level assignment
      // resolved here feeds `processTriggerConfigPolicySchedule`, which
      // dispatches an automation run: always execution-bearing, unlike the
      // config-policy resolver's per-feature-type tiering. The shared execution
      // member reader (#13824) judges the group and returns the devices it runs
      // on, the same reader the deployment-target resolver, update-ring
      // expansion and patch scheduling use. An automation run grants a
      // capability, so it runs on the reader's execution groups: an accepted
      // group's stored members, and a reviewed group's admitted devices once
      // reviewed groups run.
      const { groups, refusedGroups } = await readExecutionGroupMembers([assignmentTargetId], { scan });
      if (refusedGroups.length > 0) {
        auditRefusedExecutionGroups(policyOrgId, 'automation_schedule.execution_target_refused_agent_reported_fields', refusedGroups, { partnerId: policyPartnerId });
      }
      if (reviewed) {
        if (refusedGroups.length > 0 || groups.some((group) => group.source !== 'admissions')) reviewed.otherTargets += 1;
        for (const group of groups) {
          if (group.source !== 'admissions') continue;
          reviewed.groups += 1;
          reviewed.admitted += group.deviceIds.length;
          reviewed.notAdmitted += group.notAdmitted;
        }
      }
      const memberIds = [...new Set(groups.flatMap((group) => group.deviceIds))];
      if (memberIds.length === 0) {
        return [];
      }

      // The reader's devices, selected by id in one array parameter (a group
      // can hold tens of thousands of members). #3182: the group's owner is
      // checked against the org the device sits in, as well as the policy
      // clamp, in both system-context paths.
      const conditions = [
        sql`${devices.id} = ANY(${sql.param(memberIds)}::uuid[])`,
        eq(devices.isEphemeral, false),
      ];
      const ownedGroup = and(eq(deviceGroups.id, assignmentTargetId), groupOwnerMatchesDeviceOrg());
      if (needsPartnerClamp) {
        const members = await db
          .select({ id: devices.id })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .innerJoin(deviceGroups, ownedGroup)
          .where(and(...conditions, eq(organizations.partnerId, policyPartnerId!)));
        return members.map((m) => m.id);
      }
      if (policyOrgId) conditions.push(eq(devices.orgId, policyOrgId));
      const members = await db
        .select({ id: devices.id })
        .from(devices)
        .innerJoin(deviceGroups, ownedGroup)
        .where(and(...conditions));
      return members.map((m) => m.id);
    }

    case 'site': {
      if (needsPartnerClamp) {
        const siteDevices = await db
          .select({ id: devices.id })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .where(and(
            eq(devices.siteId, assignmentTargetId),
            eq(organizations.partnerId, policyPartnerId!),
            eq(devices.isEphemeral, false),
          ));
        return siteDevices.map((d) => d.id);
      }
      const conditions = [eq(devices.siteId, assignmentTargetId), eq(devices.isEphemeral, false)];
      if (policyOrgId) conditions.push(eq(devices.orgId, policyOrgId));
      const siteDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(...conditions));
      return siteDevices.map((d) => d.id);
    }

    case 'organization': {
      if (needsPartnerClamp) {
        const orgDevices = await db
          .select({ id: devices.id })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .where(and(
            eq(devices.orgId, assignmentTargetId),
            eq(organizations.partnerId, policyPartnerId!),
            eq(devices.isEphemeral, false),
          ));
        return orgDevices.map((d) => d.id);
      }
      const conditions = [eq(devices.orgId, assignmentTargetId), eq(devices.isEphemeral, false)];
      if (policyOrgId) conditions.push(eq(devices.orgId, policyOrgId));
      const orgDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(...conditions));
      return orgDevices.map((d) => d.id);
    }

    default:
      console.warn(`[AutomationWorker] Unknown assignment level: ${assignmentLevel}`);
      return [];
  }
}

/**
 * The devices among `deviceIds` whose WINNING automation assignment (the same
 * hierarchy resolution the rest of the product uses) is `policyId` and
 * includes `cpAutomationId`. Batched: this can cover a whole MSP fleet.
 * `unresolved` counts the devices whose automations could not be resolved.
 */
async function devicesWonByPolicyAutomation(
  deviceIds: string[],
  policyId: string,
  cpAutomationId: string,
): Promise<{ winners: string[]; unresolved: number }> {
  const winners: string[] = [];
  let unresolved = 0;
  // The resolver judges each device's candidate groups whole, as the group
  // assignment's own run does; with one scan each group is read once for the set.
  const scan = createExecutionTargetScan();
  const WINNER_BATCH_SIZE = 50;
  for (let i = 0; i < deviceIds.length; i += WINNER_BATCH_SIZE) {
    const batch = deviceIds.slice(i, i + WINNER_BATCH_SIZE);
    const resolvedBatch = await Promise.all(
      batch.map(async (deviceId) => ({
        deviceId,
        // A device whose automations cannot be resolved is skipped, not assumed
        // to win: an unresolvable device is a denial, not an absence of
        // constraint.
        resolved: await resolveAutomationsForDeviceWithPolicy(deviceId, db, { scan }),
      })),
    );
    for (const { deviceId, resolved } of resolvedBatch) {
      if (!resolved) unresolved++;
      if (!resolved || resolved.configPolicyId !== policyId) continue;
      if (resolved.automations.some((a) => a.id === cpAutomationId)) winners.push(deviceId);
    }
  }
  return { winners, unresolved };
}

/** How many covering run ids a skipped slot's record names. */
const COVERED_BY_LISTED = 20;

/** Closes a recorded run that did not run and gives its devices back: it covers nothing. False when it closed nothing. */
async function closeUnexecutedRun(input: Parameters<typeof closeUnexecutedConfigPolicyRun>[0]): Promise<boolean> {
  const closed = await closeUnexecutedConfigPolicyRun(input);
  if (!closed) return false;
  const itemKey = closed.itemKey ?? input.itemKey;
  if (itemKey) {
    await releaseAutomationRunDevices({ configPolicyId: input.configPolicyId, itemKey, runId: input.runId, deviceIds: closed.deviceIds });
  }
  return true;
}

/**
 * #13838 — closes, as failed, a recorded run nothing is going to execute (its
 * execute job could not be queued, or the job naming it was refused). Never
 * throws: the caller's own outcome (a rethrown error, a skip) is what it
 * reports; a close that fails is logged, and the run sweep closes the run
 * later (jobs/automationRunSweep.ts).
 */
async function closeRunNobodyExecutes(input: {
  runId: string;
  jobId: string;
  cpAutomation: { id: string; itemKey: string };
  configPolicyId: string;
  reason: string;
}): Promise<void> {
  try {
    const closed = await closeUnexecutedRun({
      runId: input.runId,
      jobId: input.jobId,
      configPolicyAutomationId: input.cpAutomation.id,
      itemKey: input.cpAutomation.itemKey,
      configPolicyId: input.configPolicyId,
      status: 'failed',
      reason: input.reason,
    });
    if (!closed) {
      // Its guards refused: it is finished, another job holds it, it already
      // started, or its occurrence is not this item's. Left as it is.
      console.warn(`[AutomationWorker] Config-policy run ${input.runId} (automation ${input.cpAutomation.id}, policy ${input.configPolicyId}) was not closed: it is not an unstarted, unclaimed run of this item`);
    }
  } catch (closeErr) {
    console.error(`[AutomationWorker] Could not close config-policy run ${input.runId} (automation ${input.cpAutomation.id}, policy ${input.configPolicyId}) that nothing will execute:`, closeErr);
    captureException(closeErr);
  }
}

async function processTriggerConfigPolicySchedule(
  data: TriggerConfigPolicyScheduleJobData,
): Promise<{ runId?: string; skipped?: string; devicesQueued?: number }> {
  const slotRefusal = scheduleSlotRefusal(data);
  if (slotRefusal) {
    console.warn(`[AutomationWorker] Skipping config-policy schedule trigger for automation ${data.configPolicyAutomationId}: ${slotRefusal} (slot ${data.slotKey}, scanAt ${data.scanAt})`);
    return { skipped: slotRefusal };
  }

  // Re-verify the automation still exists and is enabled
  const [cpAutomation] = await db
    .select()
    .from(configPolicyAutomations)
    .where(and(eq(configPolicyAutomations.id, data.configPolicyAutomationId), eq(configPolicyAutomations.enabled, true), isNull(configPolicyAutomations.retiredAt)))
    .limit(1);

  if (!cpAutomation) {
    return { skipped: 'config_policy_automation_not_found_or_disabled' };
  }

  // #13838 (C10) — which of the item's schedule triggers this slot is for,
  // read from the item's trigger list now (not from the job): a trigger the
  // policy no longer has runs nothing. A job without a trigger key is the
  // item's legacy trigger (for one release the scan queues it in the v0.133.0
  // shape, and v0.133.0 queued every slot that way): it runs the legacy
  // columns under the legacy occurrence key and execute job id, so a v0.133.0
  // replica that takes either job finds and runs the same run
  // (configPolicyAutomationJobShapes.ts; remove with B3, #13842). The run
  // still records which trigger of the list that is.
  const triggers = await loadItemTriggerList(cpAutomation);
  const legacyTrigger = legacyScheduleTrigger(cpAutomation, triggers);
  let slotTrigger: { key: string; cron: string | null; timezone: string };
  if (data.triggerKey) {
    const wanted = data.triggerKey.toLowerCase();
    const found = triggers.find((trigger) => trigger.kind === 'schedule' && trigger.id.toLowerCase() === wanted);
    if (!found || found.kind !== 'schedule') return { skipped: 'trigger_not_found' };
    slotTrigger = { key: found.id, cron: found.cron, timezone: found.timezone };
  } else {
    if (cpAutomation.triggerType !== 'schedule') return { skipped: 'not_due' };
    slotTrigger = {
      key: legacyTrigger?.id ?? cpAutomation.itemKey,
      cron: cpAutomation.cronExpression,
      timezone: cpAutomation.timezone || 'UTC',
    };
  }
  const slotOccurrence = configPolicySlotOccurrence(cpAutomation, data.triggerKey ? slotTrigger.key : undefined, data.slotKey);
  const runTrigger = { kind: 'schedule' as const, key: slotTrigger.key };

  // The slot comes from the job; whether the trigger's schedule is due at it
  // is decided from the database, as the scan does.
  if (!slotTrigger.cron || !isCronDue(slotTrigger.cron, slotTrigger.timezone || 'UTC', new Date(data.scanAt))) {
    return { skipped: 'not_due' };
  }

  // Re-load the owning policy's ownership (orgId/partnerId) at RUN time — not
  // from the queued job data — so device resolution below re-verifies against
  // current truth. The assignment targets were only partner/org-scoped at
  // ASSIGN time; without this clamp a target reparented to a different partner
  // after assignment would still resolve its devices (TOCTOU, #2286).
  // #5080: read by the ASSIGNED policy id, NOT by joining the feature link.
  // Through the effective view one link id belongs to the authoring parent and
  // every child of it, so a link→policy reverse map would clamp a child's run
  // to whichever owner the planner happened to return. Pre-#5080 jobs carry
  // only `policyId`, which has always held the same value.
  const assignedPolicyId = data.configPolicyId ?? data.policyId;
  // Per trigger (#13838); the legacy trigger's keeps the v0.133.0 id (one release, remove with B3 #13842).
  const executeJobId = configPolicySlotRunJobId(cpAutomation.id, data.triggerKey ? slotTrigger.key : undefined, assignedPolicyId, data.slotKey);

  const [policyOwner] = await db
    .select({
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      status: configurationPolicies.status,
    })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, assignedPolicyId))
    .limit(1);

  // Not found or no longer active: skip. A missing policy is a denial, never
  // "nothing constrains this run". The two are reported separately because the
  // skip reason is the only diagnostic this path produces, and "not found" sent
  // an operator hunting for a deleted row when the policy was merely archived.
  if (!policyOwner) {
    console.warn(
      `[AutomationWorker] Config-policy automation ${cpAutomation.id}: assigned policy ${assignedPolicyId} no longer exists — skipping the run`,
    );
    return { skipped: 'config_policy_not_found' };
  }
  // …and the automation must still be EFFECTIVE for that policy: a child that
  // has since authored its own automation link no longer inherits the parent's,
  // so a dispatch queued a tick ago must not fire against it.
  const [effectiveLink] = await db
    .select({ id: configPolicyEffectiveFeatureLinks.id })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.id, cpAutomation.featureLinkId),
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, assignedPolicyId),
    ))
    .limit(1);

  if (!effectiveLink) {
    console.warn(
      `[AutomationWorker] Config-policy automation ${cpAutomation.id} is no longer effective for policy ${assignedPolicyId} (the policy overrode the feature after this tick was queued) — skipping the run`,
    );
    return { skipped: 'automation_not_effective_for_policy' };
  }

  // One release only (#13838, remove with B3 #13842): a save that reorders
  // the list between the scan and this stage can bring one trigger's slot
  // here once under the legacy key and once under its trigger key. Whichever
  // ran first is the slot's run.
  if (data.triggerKey && legacyTrigger?.id === slotTrigger.key
    && await configPolicyOccurrenceRecorded(assignedPolicyId, legacyConfigPolicyScheduleOccurrence(cpAutomation.id, data.slotKey))) {
    return { skipped: 'occurrence_ran_under_legacy_key' };
  }
  if (!data.triggerKey
    && await configPolicyOccurrenceRecorded(assignedPolicyId, configPolicyScheduleOccurrence(cpAutomation.itemKey, slotTrigger.key, data.slotKey))) {
    return { skipped: 'occurrence_ran_under_trigger_key' };
  }

  // A redelivered slot job (a stalled job, or one an older replica took and
  // died on after writing the run row) finds the occurrence's run. That run
  // is the slot's: one nobody executes yet is queued again (the stable job id
  // makes this a no-op while its execute job is still queued), and the quiet
  // period is not taken again, so the run cannot end up covered by itself.
  const existing = await configPolicyOccurrenceRun(assignedPolicyId, slotOccurrence);
  if (existing) {
    if (existing.status !== 'running' || existing.executionClaimed) {
      return { skipped: 'occurrence_recorded', runId: existing.id };
    }
    await enqueueConfigPolicyRun(
      {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: cpAutomation.id,
        configPolicyId: assignedPolicyId,
        runId: existing.id,
      },
      executeJobId,
    );
    return { runId: existing.id };
  }

  // #13622 — from here on the automation IS this policy's, so a slot it was due
  // to run but does not leaves a terminal run row with the reason (see
  // recordConfigPolicyAutomationRunNotStarted, which keys it apart from a real
  // run of the slot). Only for reasons an operator can act on: not for a
  // missing or disabled automation or a deleted policy (nothing left to attach
  // the row to), not for an automation the policy no longer inherits (it is not
  // this policy's automation any more), and not for a `no_winning_devices` slot
  // whose devices resolve to ANOTHER policy (that sibling dispatch runs them).
  // `no_assignment_targets` is unreachable from the scan (it joins assignments).
  // Best effort, like the runtime's own recorder: a failure to record is logged
  // and reported, and the skip itself still returns.
  // #9900 A1a — a deliberate skip is `skipped` with its reason; a slot that
  // could not run because a check failed is `failed` with no skip reason.
  const recordSlotNotRun = async (
    reason: string,
    details: Record<string, unknown>,
    outcome: { status: 'skipped'; skipReason: AutomationRunSkipReason } | { status: 'failed' },
    devicesNotAdmitted: number | null = null,
  ): Promise<void> => {
    try {
      await recordConfigPolicyAutomationRunNotStarted({
        automation: cpAutomation,
        configPolicyId: assignedPolicyId,
        triggeredBy: `schedule:${data.slotKey}`,
        ...outcome,
        devicesNotAdmitted,
        reason,
        occurrenceKey: slotOccurrence,
        trigger: runTrigger,
        details: { slotKey: data.slotKey, ...details },
      });
    } catch (error) {
      console.error(
        `[AutomationWorker] Could not record the skipped slot ${data.slotKey} of config-policy automation ${cpAutomation.id} (policy ${assignedPolicyId}):`,
        error,
      );
      captureException(error);
    }
  };

  if (policyOwner.status !== 'active') {
    console.warn(
      `[AutomationWorker] Config-policy automation ${cpAutomation.id}: assigned policy ${assignedPolicyId} is ${policyOwner.status}, not active — skipping the run`,
    );
    await recordSlotNotRun(
      `Skipped: the configuration policy is ${policyOwner.status}, not active`,
      {},
      { status: 'skipped', skipReason: 'policy_inactive' },
    );
    return { skipped: 'config_policy_inactive' };
  }

  // A policy of an organization or partner that is not active runs nothing:
  // skipped before any device is read, and not run later.
  const policyTenant = { orgId: policyOwner.orgId, partnerId: policyOwner.partnerId };
  if (!(await automationOwnerAcceptsWork(policyTenant))) {
    console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive`);
    return { skipped: 'tenant_inactive' };
  }

  const requestedTargets =
    data.assignmentTargets && data.assignmentTargets.length > 0
      ? data.assignmentTargets
      : data.assignmentLevel && data.assignmentTargetId
        ? [{ level: data.assignmentLevel, targetId: data.assignmentTargetId }]
        : [];

  // The job's assignment targets only narrow the dispatch: each must be an
  // assignment of the assigned policy in the database right now. A target the
  // job names that the policy is not assigned to (or no longer is) is dropped.
  const assignedRows = requestedTargets.length > 0
    ? await db
      .select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
      .from(configPolicyAssignments)
      .where(eq(configPolicyAssignments.configPolicyId, assignedPolicyId))
    : [];
  const assignedKeys = new Set(assignedRows.map((row) => `${row.level}:${row.targetId}`));
  const assignmentTargets = requestedTargets.filter((target) => assignedKeys.has(`${target.level}:${target.targetId}`));

  if (assignmentTargets.length === 0) {
    return { skipped: 'no_assignment_targets' };
  }

  // Resolve target devices across all assignment targets, then deduplicate.
  const allDeviceIdSet = new Set<string>();
  const scan = createExecutionTargetScan();
  const reviewed: ReviewedTargetCounts = { groups: 0, admitted: 0, notAdmitted: 0, otherTargets: 0 };
  for (const target of assignmentTargets) {
    const ids = await resolveDeviceIdsForAssignment(
      target.level,
      target.targetId,
      policyOwner.orgId,
      policyOwner.partnerId,
      scan,
      reviewed,
    );
    for (const id of ids) {
      allDeviceIdSet.add(id);
    }
  }
  let resolvedDeviceIds = Array.from(allDeviceIdSet);
  // Set on every record of a slot that resolved a reviewed group; null otherwise.
  const devicesNotAdmitted = reviewed.groups > 0 ? reviewed.notAdmitted : null;

  // Only when the slot's every target is a reviewed group and none of them has
  // an admitted device: otherwise the generic reason, with the count recorded.
  if (resolvedDeviceIds.length === 0 && devicesNotAdmitted !== null && reviewed.admitted === 0 && reviewed.otherTargets === 0) {
    await recordSlotNotRun(
      'Skipped: the policy runs on a reviewed device group and no device of it is admitted yet; admit devices from the group\'s review list',
      { assignmentTargets, devicesNotAdmitted },
      { status: 'skipped', skipReason: 'no_admitted_members' },
      devicesNotAdmitted,
    );
    return { skipped: 'no_admitted_members' };
  }

  if (resolvedDeviceIds.length === 0) {
    await recordSlotNotRun(
      'Skipped: the policy\'s assignments resolve to no devices',
      devicesNotAdmitted === null ? { assignmentTargets } : { assignmentTargets, devicesNotAdmitted },
      { status: 'skipped', skipReason: 'no_target_devices' },
      devicesNotAdmitted,
    );
    return { skipped: 'no_target_devices' };
  }

  // Made up for after its minute: a device that came to its place since is not
  // one that the slot was for.
  const slotAt = new Date(data.scanAt);
  if (isLateSlot(slotAt, new Date())) {
    const devicesConsidered = resolvedDeviceIds.length;
    resolvedDeviceIds = await devicesInPlaceSince(resolvedDeviceIds, slotAt);
    if (resolvedDeviceIds.length === 0) {
      await recordSlotNotRun(
        'Skipped: the slot was made up for late, and every target device was moved or changed since its time',
        { assignmentTargets, devicesConsidered },
        { status: 'skipped', skipReason: 'no_target_devices' },
        devicesNotAdmitted,
      );
      return { skipped: 'no_target_devices' };
    }
  }

  // A partner-owned policy acts only on the devices of active organizations
  // (one read for the set); with none left, the occurrence is skipped.
  let allDeviceIds: string[];
  try {
    allDeviceIds = await automationTargetsOfActiveTenants(policyTenant, resolvedDeviceIds);
  } catch (err) {
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive (${err.reason})`);
    return { skipped: 'tenant_inactive' };
  }

  // Filter out devices in maintenance windows that suppress automations, now
  // or at the slot's own time: a slot that is processed late (the look-back, a
  // slow queue) must not run on a device that was in one when it was due.
  const maintenanceInstants = [new Date(), new Date(data.scanAt)];
  const eligibleDeviceIds: string[] = [];
  let maintenanceCheckErrors = 0;
  for (let i = 0; i < allDeviceIds.length; i += MAINTENANCE_READ_CHUNK) {
    const chunk = allDeviceIds.slice(i, i + MAINTENANCE_READ_CHUNK);
    // A chunk that cannot be read in bulk is read device by device below, so
    // one unreadable device does not decide for the others.
    const settingsByDevice = await runInSavepoint(() => resolveMaintenanceSettingsForDevices(chunk)).catch((err: unknown) => {
      console.warn(`[AutomationWorker] Bulk maintenance read failed for ${chunk.length} devices, reading them one by one:`, err);
      return null;
    });
    for (const deviceId of chunk) {
      try {
        const maintenanceSettings = settingsByDevice
          ? settingsByDevice.get(deviceId)
          : await resolveMaintenanceConfigForDevice(deviceId);
        if (maintenanceSettings) {
          const suppressed = maintenanceInstants.some((at) => {
            const windowStatus = isInMaintenanceWindow(maintenanceSettings, at);
            return windowStatus.active && windowStatus.suppressAutomations;
          });
          if (suppressed) {
            continue;
          }
        }
        eligibleDeviceIds.push(deviceId);
      } catch (err) {
        // If maintenance check fails, exclude the device (fail-closed) to avoid
        // running automations during an active maintenance window we can't verify.
        maintenanceCheckErrors++;
        console.warn(`[AutomationWorker] Maintenance check failed for device ${deviceId}, excluding from run:`, err);
      }
    }
  }

  if (eligibleDeviceIds.length === 0) {
    // A failed lookup is not a maintenance window: when EVERY device was
    // excluded because its lookup failed, the slot failed rather than skipped.
    const allChecksFailed = maintenanceCheckErrors === allDeviceIds.length;
    await recordSlotNotRun(
      allChecksFailed
        ? 'Failed: the maintenance status of every target device could not be checked, so none was run'
        : 'Skipped: every target device is in a maintenance window that suppresses automations, or was in one at the time of the slot, or its maintenance status could not be checked',
      { devicesConsidered: allDeviceIds.length, maintenanceCheckErrors },
      allChecksFailed ? { status: 'failed' } : { status: 'skipped', skipReason: 'all_devices_in_maintenance' },
    );
    return { skipped: 'all_devices_in_maintenance' };
  }

  // One execution per device per tick (#5080). Splitting dispatches per assigned
  // policy means a device covered by BOTH a parent's assignment and a child's
  // (parent at org level, child at site level) appears in two dispatches of the
  // same inherited automation. Each dispatch keeps only the devices whose
  // WINNING automation assignment — by the same hierarchy resolution the rest of
  // the product uses — is this dispatch's policy, so exactly one of them runs it.
  //
  // Batched rather than a bare sequential `for await`: a partner-wide
  // automation can point this path at a whole MSP fleet, every minute. Same
  // shape as
  // `resolveAllVulnerabilityEnabledDevices`, which solves the same
  // "verify each candidate through a full hierarchy resolution" problem.
  const { winners, unresolved: unresolvedDevices } = await devicesWonByPolicyAutomation(
    eligibleDeviceIds,
    assignedPolicyId,
    cpAutomation.id,
  );

  if (winners.length === 0) {
    // Deliberately a log line and NOT a Sentry event: this is a ROUTINE outcome
    // of per-policy dispatch. When a parent is assigned at org level and a child
    // at site level, and every one of the org's devices is at that site, the
    // parent's dispatch legitimately keeps nobody — the child's dispatch runs
    // them all. Alerting on it would page on a correct configuration. It is only
    // suspicious when no overlapping assignment exists, which is why the counts
    // are in the message: `eligible=N winners=0` with no sibling dispatch in the
    // same slot is the shape worth investigating.
    console.warn(
      `[AutomationWorker] Config-policy automation ${cpAutomation.id}, policy ${assignedPolicyId}, slot ${data.slotKey}: eligible=${eligibleDeviceIds.length} winners=0 unresolved=${unresolvedDevices} — no candidate device resolves to this policy for this automation, so this dispatch runs nothing`,
    );
    // #13622 — when NO candidate resolved at all, no sibling dispatch is
    // running them either: that is a failure to record, not a hand-off.
    if (unresolvedDevices === eligibleDeviceIds.length) {
      await recordSlotNotRun(
        'Failed: the policy assignments of the target devices could not be resolved, so none was run',
        { devicesConsidered: eligibleDeviceIds.length },
        { status: 'failed' },
      );
    }
    return { skipped: 'no_winning_devices' };
  }

  // #13838 (C10) — the quiet period: a device that ran this item within its
  // period (from any trigger), or whose run of it is still running, is
  // covered by that run and left out. The claim is taken under the run's id,
  // derived from the occurrence, before the row exists; a replayed slot meets
  // its own claim.
  const runId = configPolicyRunIdFor(assignedPolicyId, slotOccurrence);
  const claim = await claimAutomationDevices({
    configPolicyId: assignedPolicyId,
    itemKey: cpAutomation.itemKey,
    runId,
    occurrenceKey: slotOccurrence,
    deviceIds: [...winners].sort(),
    quietPeriodMinutes: cpAutomation.quietPeriodMinutes,
  });
  const coveredBy = [...new Set(claim.covered.map((entry) => entry.runId))];
  const coverage = claim.covered.length > 0
    ? { devicesCovered: claim.covered.length, coveredBy: coveredBy.slice(0, COVERED_BY_LISTED) }
    : null;
  if (claim.allowed.length === 0) {
    // Counted once per slot: a replay finds the skipped record already there.
    if (!await configPolicyOccurrenceRecorded(assignedPolicyId, `${slotOccurrence}${CONFIG_POLICY_NOT_RUN_SUFFIX}`)) {
      await countTriggerOutcome(slotTrigger.key, 'covered', claim.covered.length);
    }
    await recordSlotNotRun(
      `Skipped: every target device ran this automation within its quiet period (covered by run ${coveredBy.slice(0, COVERED_BY_LISTED).join(', ')}${coveredBy.length > COVERED_BY_LISTED ? ', …' : ''})`,
      coverage ?? {},
      { status: 'skipped', skipReason: 'all_devices_covered' },
      devicesNotAdmitted,
    );
    return { skipped: 'all_devices_covered' };
  }

  // The run row (devices, trigger label, occurrence) is written and committed
  // first; the execute job names only that row. Its admission re-checks the
  // policy owner: one that stopped being active since the check above records
  // no run, and the occurrence is skipped, not failed.
  let recorded: Awaited<ReturnType<typeof recordConfigPolicyAutomationRun>>;
  try {
    recorded = await recordConfigPolicyAutomationRun({
      automation: cpAutomation,
      configPolicyId: assignedPolicyId,
      targetDeviceIds: claim.allowed,
      triggeredBy: `schedule:${data.slotKey}`,
      occurrenceKey: slotOccurrence,
      devicesNotAdmitted,
      trigger: runTrigger,
      runId,
      ...(coverage ? { details: coverage } : {}),
    });
  } catch (err) {
    // Nothing runs on this claim, so it must not cover anything.
    await claim.release();
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive (${err.reason})`);
    return { skipped: 'tenant_inactive' };
  }
  // Counted once per slot: a replay gets the recorded run back.
  if (!recorded.reused) await countTriggerOutcome(slotTrigger.key, 'covered', claim.covered.length);
  try {
    await enqueueConfigPolicyRun(
      {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: cpAutomation.id,
        configPolicyId: assignedPolicyId,
        runId: recorded.runId,
      },
      executeJobId,
    );
  } catch (err) {
    // A slot job is not retried, so nothing would ever execute this run: it
    // is closed as failed (with the reason) and its devices given back, rather
    // than left `running` with no job. A run this call did not create (another
    // delivery's) is left to that delivery.
    if (!recorded.reused) {
      await closeRunNobodyExecutes({
        runId: recorded.runId,
        jobId: executeJobId,
        cpAutomation,
        configPolicyId: assignedPolicyId,
        reason: 'Failed: the run was recorded but could not be queued for execution; nothing was run',
      });
      await claim.release();
    }
    throw err;
  }

  return { devicesQueued: claim.allowed.length };
}

async function processExecuteConfigPolicyRun(
  data: ExecuteConfigPolicyRunJobData,
  jobId: string,
): Promise<{ runId?: string; skipped?: string }> {
  // Load the config policy automation row
  const [cpAutomation] = await runWithSystemDbAccess(() => db
    .select()
    .from(configPolicyAutomations)
    .where(eq(configPolicyAutomations.id, data.configPolicyAutomationId))
    .limit(1));

  // Disabled or retired since the dispatch was queued: nothing runs. A run
  // already executing is not interrupted; this is checked when the job starts.
  // The run the trigger stage recorded for this job is closed as cancelled.
  if (!cpAutomation || cpAutomation.enabled !== true || cpAutomation.retiredAt) {
    if (data.runId && data.configPolicyId) {
      await closeUnexecutedRun({
        runId: data.runId,
        jobId,
        configPolicyAutomationId: data.configPolicyAutomationId,
        itemKey: cpAutomation?.itemKey ?? null,
        configPolicyId: data.configPolicyId,
        status: 'cancelled',
        reason: cpAutomation
          ? 'Cancelled: the configuration policy automation was disabled or retired before the run started; nothing was run'
          : 'Cancelled: the configuration policy automation was deleted before the run started; nothing was run',
      });
    }
    return { skipped: cpAutomation ? 'config_policy_automation_not_found_or_disabled' : 'config_policy_automation_not_found' };
  }

  // #5080: the run's ownership comes from the ASSIGNED policy, which the
  // enqueueing stage put on the payload. A job without it can only be one
  // enqueued before this deploy; skip rather than guess an owner from the
  // feature link, which now maps to the parent and every child. The scheduler
  // re-enqueues on the next tick with the id present.
  if (!data.configPolicyId) {
    // Loud, because this DROPS one execution rather than deferring it. Only the
    // schedule stage re-enqueues, and only on the automation's own cron cadence
    // — for a weekly or monthly automation a deploy landing in the window costs
    // a whole cycle, with no automation_runs row to explain the gap.
    console.warn(
      `[AutomationWorker] Config-policy run for automation ${data.configPolicyAutomationId} carries no configPolicyId (queued before the #5080 deploy) — dropping this execution rather than guessing an owner; the next scheduled tick re-enqueues it`,
    );
    return { skipped: 'config_policy_id_missing' };
  }

  // The run row the trigger stage wrote is the record of what was asked: its
  // devices, trigger label and occurrence. The payload only names it. A row
  // that is not this policy's run of this automation is refused.
  const configPolicyId = data.configPolicyId;
  let runId: string;
  if (data.runId) {
    runId = data.runId;
  } else {
    // One release only (remove with the next): a job the previous version
    // queued carries its devices, trigger label and occurrence itself and
    // names no row. It is admitted the way the trigger stage admits one (its
    // occurrence must belong to this automation, and only the devices that
    // resolve to this policy's automation now are recorded), then runs as a
    // recorded run (claimed, narrowed and re-admitted below). A job with
    // neither is refused.
    const legacy = await admitLegacyConfigPolicyRun(data, cpAutomation, configPolicyId);
    if ('skipped' in legacy) return legacy;
    runId = legacy.runId;
  }
  const closeUnexecuted = (
    status: 'completed' | 'failed' | 'skipped',
    reason: string,
    skipReason?: AutomationRunSkipReason,
  ) => closeUnexecutedRun({
    runId, jobId, configPolicyAutomationId: cpAutomation.id, itemKey: cpAutomation.itemKey, configPolicyId, status, reason,
    ...(skipReason ? { skipReason } : {}),
  });
  const [run] = await runWithSystemDbAccess(() => db
    .select({
      id: automationRuns.id,
      automationId: automationRuns.automationId,
      configPolicyId: automationRuns.configPolicyId,
      occurrenceKey: automationRuns.occurrenceKey,
      triggeredBy: automationRuns.triggeredBy,
      targetDeviceIds: automationRuns.targetDeviceIds,
      triggerKind: automationRuns.triggerKind,
      triggerKey: automationRuns.triggerKey,
      // The row that the run was recorded for. A save writes the item as a new row under its key.
      itemRowId: sql<string | null>`${automationRuns.logs}->0->'details'->>'configPolicyAutomationId'`,
    })
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .limit(1));
  // An occurrence of this item: `<itemKey>:<triggerKey>:…` (#13838), or, for
  // one release, the legacy `<automationId>:…` a run recorded before it (or by
  // an older replica during its rolling deploy) carries.
  if (!run || run.automationId !== null || run.configPolicyId !== configPolicyId
    || !run.occurrenceKey || !isConfigPolicyOccurrenceOf(run.occurrenceKey, cpAutomation) || !run.targetDeviceIds) {
    console.warn(`[AutomationWorker] Config-policy run ${runId} is not a recorded run of automation ${cpAutomation.id} under policy ${configPolicyId}; refusing it`);
    // Nothing else will execute a run this job names (its one execute job):
    // close it as failed rather than leave it `running`. Only a config-policy
    // run of this policy is touched, and the close applies its own guards
    // (the occurrence is this item's, unclaimed by another job, nothing
    // started), so a row of another policy or item is left as it is.
    if (run && run.automationId === null && run.configPolicyId === configPolicyId) {
      await closeRunNobodyExecutes({
        runId,
        jobId,
        cpAutomation,
        configPolicyId,
        reason: 'Failed: the execute job named a run that is not a recorded run of this automation under this policy; nothing was run',
      });
    }
    return { skipped: 'run_record_mismatch' };
  }

  // An event or a slot that comes again names the item as it is now. The run was
  // recorded for what the item was then, and does not run as something else.
  if (run.itemRowId !== cpAutomation.id) {
    await closeRunNobodyExecutes({ runId, jobId, cpAutomation, configPolicyId, reason: RUN_ITEM_REPLACED_REASON });
    return { skipped: 'run_item_replaced' };
  }

  if (await closeAutomationRunComingTooLate(runId, jobId)) return { skipped: 'run_too_late' };

  // One job executes a recorded run. The claim commits before anything runs;
  // a second job naming the same run (a replayed or concurrent job) is
  // refused. A re-run of the claiming job itself (BullMQ stalled-job
  // recovery) resumes the run from its ledger, within the claim window.
  if (!await claimConfigPolicyRunExecution(runId, jobId)) {
    console.warn(`[AutomationWorker] Config-policy run ${runId} is held by another job or was closed before it started; refusing job ${jobId}`);
    return { skipped: 'run_execution_claimed' };
  }

  // The recorded devices only narrow further: each must still resolve to
  // this policy's automation (the test the trigger stage applied). The
  // runtime then clamps to the policy's owner as before.
  const { winners } = await runWithSystemDbAccess(() =>
    devicesWonByPolicyAutomation([...new Set(run.targetDeviceIds)].sort(), configPolicyId, cpAutomation.id));
  if (winners.length === 0) {
    await closeUnexecuted('completed', 'No recorded device still resolves to this configuration policy automation; nothing was run');
    return { skipped: 'no_winning_devices' };
  }

  // A window can have opened since the trigger stage looked (a slow queue, a
  // run that was queued again). A check that fails throws: the run stays as it
  // is, and the run sweep queues this job again.
  const windows = await runWithSystemDbAccess(() => checkDeviceMaintenanceWindows(winners, new Date()));
  const inWindow = winners.filter((id) => {
    const window = windows.get(id);
    return window !== undefined && window.active && window.suppressAutomations;
  });
  if (inWindow.length === winners.length && await closeUnexecuted(
    'skipped', 'Skipped: every target device is in a maintenance window that suppresses automations', 'all_devices_in_maintenance',
  )) {
    return { skipped: 'all_devices_in_maintenance' };
  }
  const leftOut = await leaveOutRunDevicesInMaintenance(runId, inWindow);
  if (leftOut.size > 0) {
    await releaseAutomationRunDevices({ configPolicyId, itemKey: cpAutomation.itemKey, runId, deviceIds: [...leftOut] });
  }
  const admittedDeviceIds = winners.filter((id) => !leftOut.has(id));
  // An earlier attempt had started the run, and nothing is left for this one:
  // its outcome follows from what is recorded.
  if (admittedDeviceIds.length === 0) {
    await runWithSystemDbAccess(() => reconcileAutomationRun(runId));
    return { skipped: 'all_devices_in_maintenance' };
  }

  // Re-admitting the recorded occurrence returns the recorded run (and a
  // replay resumes it from its ledger), never a second run.
  // A policy of a tenant that is not active is refused by the runtime: the
  // job is skipped, not failed.
  let result: Awaited<ReturnType<typeof executeConfigPolicyAutomationRun>>;
  try {
    result = await executeConfigPolicyAutomationRun(
      cpAutomation,
      configPolicyId,
      admittedDeviceIds,
      run.triggeredBy,
      {
        occurrenceKey: run.occurrenceKey,
        trigger: run.triggerKind && run.triggerKey ? { kind: run.triggerKind, key: run.triggerKey } : null,
      },
    );
  } catch (err) {
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive (${err.reason})`);
    await closeUnexecuted('failed', err.message);
    return { skipped: 'tenant_inactive' };
  }

  return { runId: result.runId };
}

/**
 * One release only (remove with the next, with legacyConfigPolicyRunRecord):
 * write the run row for an execute job queued before the trigger stage wrote
 * run rows first. The occurrence must be one of this automation's, and the
 * recorded devices are those of the job's list that resolve to this policy's
 * automation now (the trigger stage's own test). The returned run then goes
 * through the same checks as any recorded run.
 */
async function admitLegacyConfigPolicyRun(
  data: ExecuteConfigPolicyRunJobData,
  cpAutomation: typeof configPolicyAutomations.$inferSelect,
  configPolicyId: string,
): Promise<{ runId: string } | { skipped: string }> {
  const legacy = legacyConfigPolicyRunRecord(data, cpAutomation.id);
  if (!legacy) {
    console.warn(`[AutomationWorker] Config-policy run for automation ${data.configPolicyAutomationId} names no run record; refusing it (the trigger stage writes the run before it enqueues)`);
    return { skipped: 'run_record_missing' };
  }
  const { winners } = await runWithSystemDbAccess(() =>
    devicesWonByPolicyAutomation(legacy.targetDeviceIds, configPolicyId, cpAutomation.id));
  if (winners.length === 0) return { skipped: 'no_winning_devices' };
  try {
    const recorded = await recordConfigPolicyAutomationRun({
      automation: cpAutomation,
      configPolicyId,
      targetDeviceIds: [...winners].sort(),
      triggeredBy: legacy.triggeredBy,
      occurrenceKey: legacy.occurrenceKey,
    });
    if (recorded.reused) {
      // The previous version admitted this occurrence itself and wrote no
      // devices on the row; its job stalled across the upgrade. Record the
      // devices admitted above on that row while it is still running, so the
      // retry resumes it as a recorded run (claimed, narrowed again, resumed
      // from its ledger) rather than refusing it and leaving it running. A
      // row that already records devices, or has finished, is not touched.
      await runWithSystemDbAccess(() => db
        .update(automationRuns)
        .set({ targetDeviceIds: [...winners].sort() })
        .where(and(
          eq(automationRuns.id, recorded.runId),
          isNull(automationRuns.automationId),
          eq(automationRuns.configPolicyId, configPolicyId),
          eq(automationRuns.occurrenceKey, legacy.occurrenceKey),
          eq(automationRuns.status, 'running'),
          isNull(automationRuns.targetDeviceIds),
        )));
    }
    return { runId: recorded.runId };
  } catch (err) {
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive (${err.reason})`);
    return { skipped: 'tenant_inactive' };
  }
}

/**
 * One release only (remove with the next): the devices, trigger label and
 * occurrence a job queued by the previous version carries, when it names a
 * schedule or event occurrence of this automation. Null otherwise.
 */
function legacyConfigPolicyRunRecord(
  data: ExecuteConfigPolicyRunJobData,
  configPolicyAutomationId: string,
): { targetDeviceIds: string[]; triggeredBy: string; occurrenceKey: string } | null {
  const { targetDeviceIds, triggeredBy, occurrenceKey } = data;
  if (!targetDeviceIds || targetDeviceIds.length === 0 || !triggeredBy || !occurrenceKey) return null;
  // The previous version stamped `schedule:<slot>` on a `<id>:schedule:<slot>`
  // occurrence and `config-policy-event:<type>` on a `<id>:event:...` one.
  const schedule = occurrenceKey.startsWith(`${configPolicyAutomationId}:schedule:`)
    && triggeredBy.startsWith('schedule:');
  const event = occurrenceKey.startsWith(`${configPolicyAutomationId}:event:`)
    && triggeredBy.startsWith('config-policy-event:');
  if (!schedule && !event) return null;
  return { targetDeviceIds: [...new Set(targetDeviceIds)].sort(), triggeredBy, occurrenceKey };
}

/**
 * W03 Task 10 — dispatch every committed-but-undelivered response admission.
 * Uses the queue directly rather than `enqueueAutomationRun`: that helper can
 * swallow an enqueue failure and fall back to an in-memory inline execution,
 * which cannot acknowledge a durable outbox envelope. The stable `jobId`
 * (keyed on the episode's admitted run, not the triggering event) lets a
 * retry after an enqueue-success/ack-failure find the same execution job
 * rather than creating a duplicate; ordinary trigger jobs keep their existing
 * 200-job retention policy untouched. The database admission marker — not
 * either retention policy — is what prevents a second response run for the
 * episode.
 */
async function drainCommittedSubjectResponses(): Promise<void> {
  await drainSubjectResponseOutbox((pending) =>
    getAutomationQueue().add(
      'execute-run',
      { type: 'execute-run', runId: pending.runId, targetDeviceIds: [pending.deviceId], triggerContext: pending.triggerContext },
      {
        jobId: `automation-run-${pending.runId}`,
        // Kept seven days: a dispatch retry comes after the outbox's five-minute
        // lease, well inside that window, so it still finds the same job id.
        removeOnComplete: { age: 7 * 24 * 3600 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    ),
  );
}

export function createAutomationWorker(): Worker<AutomationJobData> {
  return new Worker<AutomationJobData>(
    AUTOMATION_QUEUE,
    async (job: Job<AutomationJobData>) => {
      const data = parseQueueJobData(AUTOMATION_QUEUE, job, automationQueueJobDataSchema);
      // Runtime execution deliberately owns a sequence of short system
      // contexts. Keeping the worker's historical ambient transaction here
      // would pin one pooled connection for the whole fleet run and force the
      // action-result seeder/reconciler either to reuse that long transaction
      // or allocate a second connection per device.
      if (data.type === 'execute-run') {
        assertQueueJobName(AUTOMATION_QUEUE, job, 'execute-run');
        return runOutsideDbAccess(() => processExecuteRun(data));
      }
      if (data.type === 'execute-config-policy-run') {
        assertQueueJobName(AUTOMATION_QUEUE, job, 'execute-config-policy-run');
        return runOutsideDbAccess(() => processExecuteConfigPolicyRun(data, String(job.id ?? `cp-run-${data.runId ?? 'missing'}`)));
      }
      // W03 Task 10 — a trigger-event admission commits its response outbox
      // envelope inside processTriggerEvent's own transaction; the drain below
      // MUST run after runWithSystemDbAccess returns (outside any ambient
      // context) or drainSubjectResponseOutbox's "must run after commit" guard
      // throws. scan-schedules drains too so a crash between a prior
      // admission's commit and its dispatch retries on the next minute tick
      // even without another alert event.
      //
      // #7187 — both trigger handlers own their transaction (commitThenEnqueue)
      // and enqueue `execute-run` only after it commits, so they run with NO
      // ambient context here: wrapped in a worker transaction, theirs would
      // join it and the enqueue would again precede the commit.
      if (data.type === 'trigger-event') {
        assertQueueJobName(AUTOMATION_QUEUE, job, 'trigger-event');
        const result = await runOutsideDbAccess(() => processTriggerEvent(data));
        await drainCommittedSubjectResponses();
        return result;
      }
      if (data.type === 'trigger-schedule') {
        assertQueueJobName(AUTOMATION_QUEUE, job, 'trigger-schedule');
        const result = await runOutsideDbAccess(() => processTriggerSchedule(data));
        await noteSlotDecided(job.id);
        return result;
      }
      if (data.type === 'scan-schedules') {
        assertQueueJobName(AUTOMATION_QUEUE, job, 'scan-schedules');
        return processScheduleTick(data.scanAt);
      }
      assertQueueJobName(AUTOMATION_QUEUE, job, 'trigger-config-policy-schedule');
      const result = await runWithSystemDbAccess(() => processTriggerConfigPolicySchedule(data));
      await noteSlotDecided(job.id);
      return result;
    },
    {
      connection: getBullMQConnection(),
      concurrency: 10,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    },
  );
}

async function scheduleAutomationScans(): Promise<void> {
  const queue = getAutomationQueue();
  const existingJobs = await queue.getRepeatableJobs();

  for (const job of existingJobs) {
    if (job.name === 'scan-schedules') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'scan-schedules',
    {
      type: 'scan-schedules',
      scanAt: new Date().toISOString(),
    },
    {
      repeat: { every: SCHEDULE_SCAN_INTERVAL_MS },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    },
  );
}

const SCRIPT_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set(['script.completed', 'script.failed']);

/** The exact `triggeredBy` strings this worker stamps on a run minted by a script terminal event. */
function isScriptTerminalEventRunTrigger(triggeredBy: string): boolean {
  for (const type of SCRIPT_TERMINAL_EVENT_TYPES) {
    if (triggeredBy === `event:${type}` || triggeredBy === `config-policy-event:${type}`) return true;
  }
  return false;
}

/**
 * #7277 - script->script loop guard for `script.completed` / `script.failed`.
 *
 * An automation "on script completed -> run script" would otherwise trigger
 * itself: its script's completion is the very event it listens for. The event
 * payload names the automation run that queued the execution
 * (`automationRunId`); that run says how it started.
 *
 *  - The origin run was itself started by a script terminal event: this is the
 *    second hop of a script-event chain. The event is not fanned out at all,
 *    which bounds every cycle (self-trigger and A->B->A) at one hop. The cost is
 *    that a two-step script-event chain stops after its first step.
 *  - Otherwise the event is delivered, except to the automation whose own run
 *    queued the script (`originAutomationId`), so a scheduled/alert automation
 *    that also listens for script events cannot answer its own script.
 *  - The run cannot be found (automation deleted, run purged): deliver. A run
 *    that no longer exists cannot be part of a live loop.
 *
 * Events with no `automationRunId` (manual, scheduled, API, monitor runs) are
 * unaffected. A failed lookup throws so the dispatcher retries (see
 * handleAutomationEvent).
 */
async function resolveScriptEventOrigin(
  event: BreezeEvent<Record<string, unknown>>,
): Promise<{ drop: boolean; originAutomationId: string | null }> {
  const none = { drop: false, originAutomationId: null };
  if (!SCRIPT_TERMINAL_EVENT_TYPES.has(event.type)) return none;
  const runId = normalizePayload(event.payload).automationRunId;
  if (typeof runId !== 'string' || runId.length === 0) return none;

  const [run] = await db
    .select({ automationId: automationRuns.automationId, triggeredBy: automationRuns.triggeredBy })
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .limit(1);

  if (!run) {
    // Deleted automation (runs cascade) or a retention-purged run. Neither can be
    // part of a live loop, and dropping would silence every unrelated listener.
    console.warn(`[AutomationWorker] ${event.type} ${event.id}: originating automation run ${runId} not found; delivering (loop guard cannot apply)`);
    return none;
  }
  if (isScriptTerminalEventRunTrigger(run.triggeredBy)) {
    console.warn(`[AutomationWorker] ${event.type} ${event.id}: script was queued by a run started by a script event (${run.triggeredBy}); not fanning out (loop guard)`);
    return { drop: true, originAutomationId: run.automationId ?? null };
  }
  return { drop: false, originAutomationId: run.automationId ?? null };
}

// Exported for the partner-RLS integration suite, which proves the dual-axis
// fan-out query against real Postgres (the BullMQ queue is mocked there).
export async function queueEventTriggers(event: BreezeEvent<Record<string, unknown>>): Promise<void> {
  const queue = getAutomationQueue();

  // #7277 - before any fan-out query.
  const scriptOrigin = await resolveScriptEventOrigin(event);
  if (scriptOrigin.drop) return;

  // --- Legacy standalone automations ---
  // Dual-ownership fan-out (#2133): match the event org's own automations OR
  // partner-wide automations (org_id NULL) owned by that org's partner. This
  // callback already runs under a system DB context, so RLS is not the filter
  // — a plain eq(orgId, ...) would silently never match partner-wide rows.
  const [eventOrg] = await db
    .select({ partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations)
    .where(eq(organizations.id, event.orgId))
    .limit(1);

  // Quick Support exclusion: events raised by an ephemeral device carry the
  // hidden per-partner 'quick_support' org. The partner-wide fan-out just below
  // matches every automation with org_id NULL owned by that partner, and the
  // config-policy branch at the bottom of this function would execute scripts
  // against payload.deviceId — i.e. run the MSP's automation library on a
  // stranger's home PC. Drop the whole event.
  if (eventOrg?.type === 'quick_support') {
    return;
  }
  // Same for an event raised for a device parked in its partner's holding
  // org: nothing partner-wide runs against a device that is not managed yet.
  if (isUnassignedPoolOrgType(eventOrg?.type)) {
    return;
  }
  // No automation runs for an event of an organization (or partner) that is
  // not active: nothing is fanned out, standalone or configuration-policy.
  if (!(await orgAcceptsAutomationWork(event.orgId))) {
    console.debug(`[AutomationWorker] Not fanning out ${event.type} for organization ${event.orgId}: tenant_inactive`);
    return;
  }

  const ownershipCondition = eventOrg?.partnerId
    ? or(
        eq(automations.orgId, event.orgId),
        and(isNull(automations.orgId), eq(automations.partnerId, eventOrg.partnerId)),
      )
    : eq(automations.orgId, event.orgId);

  const candidates = await db
    .select()
    .from(automations)
    .where(and(ownershipCondition, eq(automations.enabled, true), isNull(automations.retiredAt)));
  // #5221 B2 (Decision 6) — switched rows of the same owners. Their job says
  // what this read saw (`enqueuedWhileUnswitched: false`), and an event at or
  // after switch_at is the flow's: not enqueued here, and refused again at
  // admission if a job for it exists anyway.
  // #5221 B4 — the same read also returns the owners' SHADOW generations (with
  // the draft's trigger), the only rows the shadow hook looks at; a row with
  // no conversion is never in it.
  const convertedRows = await loadSwitchedConvertedAutomations(db, ownershipCondition, { withShadow: true });
  const switchedRows = convertedRows.filter((r) => r.conversion.state === 'switched');
  const shadowById = new Map(convertedRows.flatMap((r) => (r.shadow ? [[r.automation.id, { conversionId: r.conversion.id, view: r.shadow }] as const] : [])));
  const eventAt = eventInstant(event.metadata?.timestamp);

  const payload = normalizePayload(event.payload);

  const entries: Array<{ automation: typeof candidates[number]; switched: ConversionStateView | null }> = [
    ...candidates.map((automation) => ({ automation, switched: null })),
    ...switchedRows.map(({ automation, conversion }) => ({ automation, switched: conversion })),
  ];
  for (const { automation, switched } of entries) {
    if (switched && !legacyPrefers(switched, eventAt, false)) continue;
    // #7277: never hand an automation the terminal event of its own script.
    if (scriptOrigin.originAutomationId && automation.id === scriptOrigin.originAutomationId) continue;

    let trigger;
    try {
      trigger = normalizeAutomationTrigger(automation.trigger);
    } catch {
      continue;
    }

    if (trigger.type !== 'event') {
      continue;
    }

    if (trigger.filter?._policyWorkflow) {
      const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : undefined;
      if (!deviceId || !await policyWorkflowApplies(automation, deviceId, db)) continue;
      if (await policyWorkflowMaintenanceSuppressed(deviceId)) continue;
      const { _policyWorkflow, ...filter } = trigger.filter!;
      trigger = { ...trigger, filter };
    }

    const legacyMatched = shouldTriggerEventAutomation(trigger, event.type, payload);
    const shadow = switched ? undefined : shadowById.get(automation.id);
    if (shadow) await observeShadowTrigger(shadow.conversionId, shadow.view, event, legacyMatched);
    if (!legacyMatched) {
      continue;
    }

    await queue.add(
      'trigger-event',
      {
        type: 'trigger-event',
        automationId: automation.id,
        eventType: event.type,
        eventId: event.id,
        eventOrgId: event.orgId,
        eventPayload: payload,
        eventTimestamp: event.metadata.timestamp,
        ...(switched ? { enqueuedWhileUnswitched: false } : {}),
      },
      {
        jobId: `automation-event-${automation.id}-${event.id}`,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    );
  }

  // --- Config policy-based event automations ---
  // For event triggers we need a device context. If the event payload includes
  // a deviceId, resolve config-policy automations for that device.
  try {
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : undefined;

    // #5080: the WINNING assignment's policy travels with the automations — the
    // event-run job needs it for the same reason the scheduled one does. A null
    // resolution (device gone, or nothing assigned) means there is nothing to
    // run, so the whole block is skipped rather than defaulting the policy id to
    // something the run stage would have to reject.
    const resolved = deviceId ? await resolveAutomationsForDeviceWithPolicy(deviceId) : null;

    if (deviceId && resolved) {
      const { configPolicyId: cpAssignedPolicyId, deviceOrgId, automations: cpAutomations } = resolved;

      let alertReach: AlertRuleGroupReach | undefined;
      // #13838 (C10) — every trigger of the item: the item's event trigger
      // for this event type (at most one per type), read from its list.
      const live = cpAutomations.filter((cpAutomation) => cpAutomation.enabled && !cpAutomation.retiredAt);
      const triggerLists = await loadItemTriggers(live);
      for (const cpAutomation of live) {
        const eventTrigger = (triggerLists.get(cpAutomation.id) ?? [])
          .find((trigger) => trigger.kind === 'event' && trigger.eventType === event.type);
        if (!eventTrigger) continue;
        const runTrigger = { kind: 'event' as const, key: eventTrigger.id };
        // The item's legacy event trigger keeps the v0.133.0 occurrence key and
        // execute job id for one release, so a v0.133.0 replica taking the same
        // event, or the execute job, finds and runs this run
        // (configPolicyAutomationJobShapes.ts; remove with B3, #13842).
        const occurrence = configPolicyEventOccurrenceFor(cpAutomation, eventTrigger.id, event.type, deviceId, event.id);
        const executeJobId = configPolicyEventRunJobId(cpAutomation, eventTrigger.id, event.type, cpAssignedPolicyId, deviceId, event.id);

        // #13824 A3d — an alert whose rule reached the device through a group
        // runs the policy's automation only for the group's execution members
        // (alertRuleGroupReach.ts); the others get a skipped run in the
        // policy's run history. Judged once per event.
        if (event.type.startsWith('alert.')) {
          alertReach ??= await alertRuleGroupReach(payload.alertId, deviceId);
          if (!alertReach.acts) {
            await recordAlertRuleGroupSkip(cpAutomation, cpAssignedPolicyId, event, deviceId, alertReach, occurrence, runTrigger);
            continue;
          }
        }

        // Check maintenance window for this device
        try {
          const maintenanceSettings = await resolveMaintenanceConfigForDevice(deviceId);
          if (maintenanceSettings) {
            const windowStatus = isInMaintenanceWindow(maintenanceSettings);
            if (windowStatus.active && windowStatus.suppressAutomations) {
              continue;
            }
          }
        } catch (err) {
          // If maintenance check fails, skip this device (fail-closed)
          console.warn(`[AutomationWorker] Maintenance check failed for device ${deviceId} during event trigger, skipping:`, err);
          continue;
        }

        // A redelivered event (or one an older replica took and died on after
        // writing the run row) finds the occurrence's run. That run is the
        // event's: one nobody executes yet is queued again (a no-op while its
        // execute job is still queued); the quiet period and the rate limit
        // are not taken again, so it is neither covered by itself nor dropped.
        const existing = await configPolicyOccurrenceRun(cpAssignedPolicyId, occurrence);
        if (existing) {
          if (existing.status === 'running' && !existing.executionClaimed) {
            await enqueueConfigPolicyRun(
              {
                type: 'execute-config-policy-run',
                configPolicyAutomationId: cpAutomation.id,
                configPolicyId: cpAssignedPolicyId,
                runId: existing.id,
              },
              executeJobId,
            );
          }
          continue;
        }

        // #13838 (C10) — the quiet period, then the event rate limit,
        // counted in the organization the device is in now (the event names
        // the one it was in when it was published). A covered or dropped
        // event is a counter of its trigger, not a run row, so a flapping
        // device does not flood run history.
        const runId = configPolicyRunIdFor(cpAssignedPolicyId, occurrence);
        const claim = await claimAutomationDevices({
          configPolicyId: cpAssignedPolicyId,
          itemKey: cpAutomation.itemKey,
          runId,
          occurrenceKey: occurrence,
          deviceIds: [deviceId],
          quietPeriodMinutes: cpAutomation.quietPeriodMinutes,
        });
        if (claim.allowed.length === 0) {
          await countTriggerOutcome(eventTrigger.id, 'covered');
          continue;
        }
        // A delivery that already holds the device's claim (an earlier one of
        // this event stopped between its claim and its run row) was counted
        // against the limit then; a refusal now would also strand that claim.
        if (claim.held.length === 0 && !await takeAutomationEventRunSlot(cpAssignedPolicyId, cpAutomation.itemKey, deviceOrgId)) {
          await claim.release();
          await countTriggerOutcome(eventTrigger.id, 'dropped');
          continue;
        }

        // The run row is written and committed first (its own transaction,
        // outside this fan-out's); the execute job names only that row. A
        // policy owner that is not active records no run: that automation is
        // skipped and the fan-out goes on with the others.
        let recorded: Awaited<ReturnType<typeof recordConfigPolicyAutomationRun>>;
        try {
          recorded = await recordConfigPolicyAutomationRun({
            automation: cpAutomation,
            configPolicyId: cpAssignedPolicyId,
            targetDeviceIds: [deviceId],
            triggeredBy: `config-policy-event:${event.type}`,
            occurrenceKey: occurrence,
            trigger: runTrigger,
            runId,
          });
        } catch (err) {
          await claim.release();
          if (!(err instanceof AutomationTenantInactiveError)) throw err;
          console.debug(`[AutomationWorker] Skipping config-policy automation ${cpAutomation.id}: tenant_inactive (${err.reason})`);
          continue;
        }
        try {
          await enqueueConfigPolicyRun(
            {
              type: 'execute-config-policy-run',
              configPolicyAutomationId: cpAutomation.id,
              configPolicyId: cpAssignedPolicyId,
              runId: recorded.runId,
            },
            executeJobId,
          );
        } catch (err) {
          // Unlike a slot job, the event is delivered again (the event
          // dispatcher retries a failed handler), and that delivery queues
          // this recorded run (above); the run sweep queues it otherwise. So
          // the run is left open and its claim given back: the run row covers
          // its device for as long as the run can still start.
          await claim.release();
          throw err;
        }
      }
    }
  } catch (error: unknown) {
    if (isRelationNotFoundError(error)) {
      logMissingTableWarning('AutomationWorker', 'config policy event triggers');
    } else {
      console.error('[AutomationWorker] Failed to queue config policy event triggers:', error);
      throw error; // Propagate so failures are visible to BullMQ
    }
  }
}

/**
 * The skipped run a configuration policy's event automation records when the
 * alert that started it reached the device through a group the device does
 * not run in. Best effort, like the scheduled path's records: a failure to
 * record is logged and reported, and the device is skipped either way.
 */
async function recordAlertRuleGroupSkip(
  cpAutomation: Parameters<typeof recordConfigPolicyAutomationRunNotStarted>[0]['automation'] & { id: string },
  configPolicyId: string,
  event: BreezeEvent<Record<string, unknown>>,
  deviceId: string,
  reach: Extract<AlertRuleGroupReach, { acts: false }>,
  occurrence: string,
  trigger: ConfigPolicyRunTrigger,
): Promise<void> {
  const notAdmitted = reach.why === 'not_admitted';
  try {
    await recordConfigPolicyAutomationRunNotStarted({
      automation: cpAutomation,
      configPolicyId,
      triggeredBy: `config-policy-event:${event.type}`,
      status: 'skipped',
      skipReason: notAdmitted ? 'no_admitted_members' : 'no_target_devices',
      devicesNotAdmitted: notAdmitted ? 1 : null,
      reason: notAdmitted
        ? 'Skipped: the alert\'s rule reaches this device through a reviewed device group it is not admitted to; admit it from the group\'s review list'
        : 'Skipped: the alert\'s rule reaches this device through a device group it does not run in',
      occurrenceKey: occurrence,
      trigger,
      details: { deviceId, ruleId: reach.ruleId, groupId: reach.groupId, eventId: event.id },
    });
  } catch (error) {
    console.error(
      `[AutomationWorker] Could not record the skipped event ${event.id} of config-policy automation ${cpAutomation.id} (policy ${configPolicyId}):`,
      error,
    );
    captureException(error);
  }
}

/**
 * Dispatch one event to the automation trigger fan-out.
 *
 * Registered under subscriber id `automation-worker` (services/eventSubscribers.ts).
 * MUST throw on failure — queue-mode dispatch (#4085) retries on a thrown
 * rejection; local delivery's wrapper (eventBus.ts's invokeLocalHandlers)
 * provides the swallow-and-log semantics the old subscriber's try/catch used
 * to provide itself.
 */
export async function handleAutomationEvent(event: BreezeEvent): Promise<void> {
  if (!isRedisAvailable()) {
    // Retryable in queue mode; local delivery swallows this exactly as the
    // old silent `return` did.
    throw new Error('redis unavailable for automation trigger dispatch');
  }

  await runWithSystemDbAccess(async () => {
    await queueEventTriggers(event as BreezeEvent<Record<string, unknown>>);
  });
}

export async function initializeAutomationWorker(): Promise<void> {
  automationWorker = createAutomationWorker();
  attachWorkerObservability(automationWorker, 'automationWorker');

  automationWorker.on('error', (error) => {
    console.error('[AutomationWorker] Worker error:', error);
  });

  automationWorker.on('failed', (job, error) => {
    console.error(`[AutomationWorker] Job ${job?.id} failed:`, error);
  });

  await scheduleAutomationScans();

  console.log('[AutomationWorker] Automation worker initialized');
}

export async function shutdownAutomationWorker(): Promise<void> {
  if (automationWorker) {
    await automationWorker.close();
    automationWorker = null;
  }

  if (automationQueue) {
    await automationQueue.close();
    automationQueue = null;
  }

  console.log('[AutomationWorker] Automation worker shut down');
}

// Exported for unit/integration tests of config-policy assignment device
// resolution (#2286) and of the #3824 event-target binding. Internal helpers,
// not part of the worker's public surface.
export const __testOnly = {
  resolveDeviceIdsForAssignment,
  processScanSchedules,
  processScheduleTick,
  processTriggerConfigPolicySchedule,
  processTriggerEvent,
  processTriggerSchedule,
  processExecuteRun,
  processExecuteConfigPolicyRun,
};
