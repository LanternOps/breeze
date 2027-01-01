/**
 * Backup Worker
 *
 * BullMQ worker that orchestrates backup jobs:
 * - check-schedules: Polls config policy backup assignments, creates jobs when due
 * - dispatch-backup: Sends backup_run command to agent via WebSocket
 * - process-results: Updates job/snapshot rows from the stored result of a job, or
 *   from the queue entry when the row holds none (API of the previous version)
 * - record-backup-result: The same by id alone, for a result that does not fit the entry
 */

import { clearBackupWriterPhase } from '../services/backupWriterPhase';
import { randomUUID } from 'node:crypto';
import { Worker, Job } from 'bullmq';
import {
  hypervStagingDirSchema,
  mergeAppCacheExclusions,
  skipsAppCaches,
  isValidIanaTimezone,
  type BackupFullRunReason,
} from '@breeze/shared';
import * as dbModule from '../db';
import {
  backupJobs,
  backupSeedSeries,
  backupSnapshots,
  backupSnapshotRetirements,
  backupConfigs,
  devices,
  configurationPolicies,
  organizations,
  configPolicyEffectiveFeatureLinks,
  configPolicyBackupSettings,
  hypervVms,
  sqlInstances,
} from '../db/schema';
import { recoveryTokens } from '../db/schema/recoveryTokens';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { eq, ne, and, or, desc, gt, gte, sql, isNotNull, isNull, lt, inArray, type SQL } from 'drizzle-orm';
import { resolveAllBackupAssignedDevices, resolveBackupConfigForDevice } from '../services/featureConfigResolver';
import { loadOrgTimezones } from '../services/orgTimezones';
import { hypervMethodFromTargets, hypervMethodPayload } from '../services/hypervBackupMethod';
import { getBullMQConnection } from '../services/redis';
import { dispatchCommandToAgent, isAgentConnectedAnywhere } from '../services/agentCommandRelay';
import type { AgentCommand } from '../routes/agentWs';
import { backupPublishLeaseExpiresAt } from '../services/backupGcKnobs';
import { normalizeStorageIdentity } from './backupRetention';
import * as backupEnqueue from './backupEnqueue';
import { buildBackupWriteCommandDestination } from '../services/backupProviderConfig';
import { backupCommandResultSchema } from '../routes/backup/resultSchemas';
import { describeZodIssues } from '../lib/zodIssues';
import { getDueOccurrenceKey } from '../routes/backup/helpers';
import { applyBackupCommandResultToJob } from '../services/backupResultPersistence';
import { markBackupJobFailedIfInFlight } from '../services/backupResultPersistence';
import { clearReceivedResult, readReceivedResult, receivedResultWasRecorded, RECEIVED_RESULT_MAX_TRIES } from '../services/backupReceivedResult';
import { createScheduledBackupJobIfAbsent, deviceHelperQueues } from '../services/backupJobCreation';
import { recordDispatchedExpectation } from '../services/agentWorkExpectation';
import { attachWorkerObservability } from './workerObservability';
import { recordBackupWriteDispatch } from '../services/backupMetrics';
import { backupWriteRefusalMessage, brokerWorkerBackupPayload } from '../services/backupStorageWriteDelivery';
import { openSeriesParentSql, prepareSeedDispatch, stampSeedDispatch, supersedeSeed, type SeedBlock } from '../services/backupSeedBlock';
import { completeBackupSql, isCompleteBackup } from '../services/backupSeedProtection';
import { AUTO_SLICE_ENABLED, checkSeedDelivery, progressiveSeedingEnabledForOrg } from '../services/backupProgressiveSeedingFlag';
import { resolveMintKeyRoot } from '../services/backupStorageWriteSessions';
import { LEGACY_FLAT_ROOT, sameKeyRoot, snapshotKeyRootOf, type SnapshotKeyRoot } from '../services/backupKeyLayout';
import { isCommandDeliveryDeferral } from '../services/commandDeliveryRefusal';
import { BACKUP_HELPER_UNREPORTED_MESSAGE, backupHelperProtocolsUnreported, supportsBackupSeed } from '../services/backupHelperProtocols';
import {
  backupWriteHelperRefusal,
  hypervCheckpointHelperRefusal,
  hypervStagingHelperRefusal,
} from '../services/backupWriteHelperGate';
import { captureException } from '../services/sentry';
import { reportUnevaluableSchedule } from '../services/unevaluableScheduleReport';
import { insertQueuedCommandInTransaction } from '../services/commandQueueInsert';
import { CommandTypes } from '../services/commandTypes';
import { createAuditLogAsync } from '../services/auditService';
import { assertQueueJobName, parseQueueJobData } from '../services/bullmqValidation';
import {
  backupQueueJobDataSchema,
  type BackupQueueJobData,
  type QueueActorMeta,
  withQueueMeta,
} from './queueSchemas';
import { jobSchedule } from './scheduleRegistry';
import { offerLostBackupDispatches } from './backupDispatchSweep';
import { isParkedDevice, PARKED_DEVICE_CANCEL_REASON } from '../services/unassignedPool/deliveryEligibility';
import { notHoldingOrgCondition } from '../services/unassignedPool/selectorPredicate';
import {
  BACKUP_MISSED_ERROR,
  computeBackupCatchUpUntil,
  dispatchCatchUpsForConnectedDevices,
  expireSupersededBackupCatchUps,
  isBackupCatchUpEnabled,
} from './backupCatchUp';

// Re-export enqueue functions for backward compatibility
export const getBackupQueue = backupEnqueue.getBackupQueue;
export const enqueueBackupDispatch = backupEnqueue.enqueueBackupDispatch;
// The cleanup run moved to its own module and queue (#12061); re-exported so
// existing callers and tests keep importing it from here.
export { processCleanupExpiredSnapshots } from './backupSnapshotCleanup';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};
const BACKUP_QUEUE = 'backup';

// ── Job data types ────────────────────────────────────────────────────────────

type CheckSchedulesJobData = Extract<BackupQueueJobData, { type: 'check-schedules' }>;
type ExpireRecoveryTokensJobData = Extract<BackupQueueJobData, { type: 'expire-recovery-tokens' }>;
type DispatchBackupJobData = Extract<BackupQueueJobData, { type: 'dispatch-backup' }>;
type ProcessResultsJobData = Extract<BackupQueueJobData, { type: 'process-results' }>;

// ── Worker ────────────────────────────────────────────────────────────────────

async function processBackupQueueJob(job: Job<BackupQueueJobData>): Promise<unknown> {
  const data = parseQueueJobData(BACKUP_QUEUE, job, backupQueueJobDataSchema);
  // dispatch-backup is handled OUTSIDE the blanket context below (#1105):
  // it does Redis/WS I/O via the agentCommandRelay facade
  // (isAgentConnectedAnywhere, recordDispatchedExpectation,
  // dispatchCommandToAgent — the latter's ack wait is a poll loop up to
  // RELAY_DELIVERY_DEADLINE_MS), and processDispatchBackup manages its own
  // short-lived system DB contexts around just its reads/writes so no
  // pooled connection sits idle-in-transaction across that I/O.
  if (data.type === 'dispatch-backup') {
    assertQueueJobName(BACKUP_QUEUE, job, 'dispatch-backup');
    // #4137: BullMQ bumps `attemptsStarted` on EVERY move-to-active. With
    // `attempts: 1` (backupEnqueue.DISPATCH_JOB_OPTIONS) an ordinary retry
    // can no longer happen, but a STALLED job — worker process killed
    // mid-dispatch — is pushed back to `wait` and re-delivered regardless
    // of `attempts`, up to `maxStalledCount` below. `> 1` is therefore
    // exactly "some earlier execution already started this dispatch", and
    // Phase 3 must not run again. (`reprocessJob` clears the counter, so a
    // deliberate operator retry is NOT suppressed by this.)
    return await processDispatchBackup(data, { redelivered: job.attemptsStarted > 1 });
  }
  // cleanup-expired-snapshots no longer runs on this queue (#12061): a
  // run can outlast its 6-hour schedule, and on this 5-slot worker it
  // held the slots backup dispatch, result processing and schedule checks
  // need, for every org. It runs on its own single-slot queue
  // (backupSnapshotCleanupWorker.ts), which also removes the schedule a
  // previous version registered here. A job already queued here by that
  // schedule completes as a no-op — and, like every cleanup run, must
  // never execute inside the blanket context below (D18 §3.7).
  if (data.type === 'cleanup-expired-snapshots') {
    assertQueueJobName(BACKUP_QUEUE, job, 'cleanup-expired-snapshots');
    console.warn(
      `[BackupWorker] Ignoring cleanup-expired-snapshots job ${job.id} on the shared backup queue — ` +
      'cleanup runs on the backup-snapshot-cleanup queue',
    );
    return { skipped: 'moved-to-backup-snapshot-cleanup-queue' };
  }
  // check-schedules is ALSO handled outside the blanket context (#6597):
  // every job it creates is handed to the dispatch worker, which reads the
  // row on its own connection. Created inside one sweep-long transaction,
  // those rows were invisible until the whole sweep committed — the
  // dispatch resolved them as pathless file backups and they sat `pending`
  // until the stale reaper failed them. processCheckSchedules commits each
  // org's jobs in their own short context before enqueueing them.
  if (data.type === 'check-schedules') {
    assertQueueJobName(BACKUP_QUEUE, job, 'check-schedules');
    return await processCheckSchedules();
  }
  // Outside the blanket context as well: a try that fails is caught around its transaction.
  if (data.type === 'record-backup-result') {
    assertQueueJobName(BACKUP_QUEUE, job, 'record-backup-result');
    return await recordStoredResult(data.jobId, job);
  }
  // The job row is the authority. An API process of the previous version leaves
  // the result in the entry only.
  if (data.type === 'process-results') {
    assertQueueJobName(BACKUP_QUEUE, job, 'process-results');
    const held = await runWithSystemDbAccess(() => readReceivedResult(data.jobId));
    return held ? await recordStoredResult(data.jobId, job) : await runWithSystemDbAccess(() => processResults(data));
  }
  return runWithSystemDbAccess(async () => {
    switch (data.type) {
      case 'expire-recovery-tokens':
        assertQueueJobName(BACKUP_QUEUE, job, 'expire-recovery-tokens');
        return await processExpireRecoveryTokens();
      default:
        throw new Error(
          `Unknown job type: ${(data as { type: string }).type}`
        );
    }
  });
}

function createBackupWorker(): Worker<BackupQueueJobData> {
  return new Worker<BackupQueueJobData>(
    BACKUP_QUEUE,
    processBackupQueueJob,
    {
      connection: getBullMQConnection(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

// ── check-schedules ───────────────────────────────────────────────────────────

type PolicySchedule = {
  frequency?: 'daily' | 'weekly' | 'monthly';
  time?: string;
  timezone?: string;
  dayOfWeek?: number;
  dayOfMonth?: number;
  runMissedBackupsOnConnect?: boolean;
};

const SCHEDULE_LOOKBACK_MINUTES = 5;
const BACKUP_REPEATABLE_META: QueueActorMeta = {
  actorType: 'system',
  actorId: null,
  source: 'worker:backup:repeatable',
};

/**
 * Enumerate every org that has an active backup configuration policy, either
 * org-owned or inherited from a partner-wide one.
 */
async function loadScheduledBackupOrgIds(): Promise<Set<string>> {
  // 1. Find all org IDs with active backup config policies
  const orgRows = await db
    .selectDistinct({ orgId: configurationPolicies.orgId })
    .from(configurationPolicies)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'backup')
      )
    )
    .where(eq(configurationPolicies.status, 'active'));

  // 1b. Partner-wide backup policies (org_id NULL) cover every org under
  // their partner — enumerate those orgs too, or partner-linked backup
  // silently never schedules (the classic partner fan-out no-op).
  const partnerRows = await db
    .selectDistinct({ partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'backup')
      )
    )
    .where(and(eq(configurationPolicies.status, 'active'), isNull(configurationPolicies.orgId)));
  const partnerIds = partnerRows
    .map((row) => row.partnerId)
    .filter((id): id is string => !!id);
  // Quick Support exclusion: the hidden per-partner 'quick_support' org holds
  // ephemeral devices — a stranger's personal machine borrowed for one
  // ~20-minute session. It sits under the partner like any other org and stays
  // inside technicians' accessibleOrgIds for RLS reasons, so this partner->org
  // fan-out is NOT filtered for us. Backing up a stranger's home PC to the
  // MSP's storage is a data-protection incident, not a feature.
  const partnerOrgRows = partnerIds.length > 0
    ? await db
        .select({ orgId: organizations.id })
        .from(organizations)
        .where(and(
          inArray(organizations.partnerId, partnerIds),
          ne(organizations.type, 'quick_support'),
          // Nor the holding org: parked devices are never backed up.
          notHoldingOrgCondition()
        ))
    : [];

  const orgIds = new Set<string>();
  for (const { orgId } of orgRows) {
    if (orgId) orgIds.add(orgId);
  }
  for (const { orgId } of partnerOrgRows) {
    orgIds.add(orgId);
  }
  return orgIds;
}

/**
 * Whether any schedule that could reach an organization is due now, in any zone
 * its devices could resolve to. False only when that is certain: a schedule or
 * zone that cannot be evaluated answers true, and the full path decides.
 *
 * It answers for the whole organization, never for one policy: the resolver has
 * to see every policy to pick the closest one, due or not.
 */
async function loadOrgCouldBeDue(orgIds: Set<string>, now: Date): Promise<(orgId: string) => boolean> {
  const rows = await db
    .select({
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      schedule: configPolicyBackupSettings.schedule,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .innerJoin(
      configPolicyBackupSettings,
      eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'backup'));
  const timezonesByOrg = await loadOrgTimezones([...orgIds]);

  const schedulesByOwner = new Map<string, PolicySchedule[]>();
  for (const row of rows) {
    const schedule = row.schedule as PolicySchedule | null;
    const owner = row.orgId ?? row.partnerId;
    // The same two fields createDueScheduledBackupJobs needs.
    if (!owner || !schedule?.frequency || !schedule.time) continue;
    const owned = schedulesByOwner.get(owner);
    if (owned) owned.push(schedule);
    else schedulesByOwner.set(owner, [schedule]);
  }

  // Many policies share one schedule and most organizations share a few zones.
  const answers = new Map<string, boolean>();
  const couldBeDue = (schedule: PolicySchedule, zone: string): boolean => {
    const key = JSON.stringify([zone, schedule]);
    let answer = answers.get(key);
    if (answer === undefined) {
      try {
        const ownZone = schedule.timezone?.trim();
        answer = (!!ownZone && !isValidIanaTimezone(ownZone))
          || getDueOccurrenceKey(schedule as never, now, zone, SCHEDULE_LOOKBACK_MINUTES) !== null;
      } catch {
        answer = true;
      }
      answers.set(key, answer);
    }
    return answer;
  };

  return (orgId) => {
    const org = timezonesByOrg.get(orgId);
    if (!org) return true;
    const schedules = [
      ...(schedulesByOwner.get(orgId) ?? []),
      ...(org.partnerId ? schedulesByOwner.get(org.partnerId) ?? [] : []),
    ];
    return schedules.some((schedule) => [...org.zones].some((zone) => couldBeDue(schedule, zone)));
  };
}

interface ScheduledBackupJobToDispatch {
  jobId: string;
  configId: string;
  deviceId: string;
  /** #11013: how long the job may wait for an offline device; absent = it may not. */
  catchUpUntil?: string;
}

/**
 * Create every scheduled backup job that is due for one org. Runs inside the
 * caller's (short, per-org) DB context and only CREATES rows — enqueueing is
 * the caller's job, strictly after this context has committed (#6597).
 */
async function createDueScheduledBackupJobs(
  orgId: string,
  now: Date,
): Promise<ScheduledBackupJobToDispatch[]> {
  const due: ScheduledBackupJobToDispatch[] = [];
  const entries = await resolveAllBackupAssignedDevices(orgId);

  for (const entry of entries) {
    // Broken profile link (deleted/RLS-hidden/empty/malformed selections):
    // skip loudly. Falling through would dispatch the legacy settings row,
    // which on a profile link carries no paths — a backup that protects
    // nothing while reporting success.
    //
    // The resolver flags this in selectionError, but re-derive it here too:
    // this is the last checkpoint before a backup runs, so it must not
    // depend on an upstream flag being set. A link that names a profile and
    // has no specs NEVER falls back to legacy dispatch.
    const profileId = entry.settings?.backupProfileId ?? null;
    const brokenProfileLink =
      entry.selectionError ??
      (profileId && !entry.selectionSpecs
        ? `Backup profile ${profileId} could not be resolved into any data source`
        : null);
    if (brokenProfileLink) {
      console.error(
        `[BackupWorker] Device ${entry.deviceId} (org ${orgId}, link ${entry.featureLinkId}): ${brokenProfileLink} — no backup scheduled`
      );
      continue;
    }

    // Destination chain already resolved (explicit → legacy → org
    // default). Nothing resolved = loud skip, never silent: a partner
    // policy hit an org with no default destination.
    if (!entry.configId) {
      console.error(
        `[BackupWorker] Device ${entry.deviceId} (org ${orgId}, link ${entry.featureLinkId}) has no backup destination — set an org default destination or pin one on the policy`
      );
      continue;
    }

    const schedule = entry.settings?.schedule as PolicySchedule | null;
    if (!schedule?.frequency || !schedule.time) continue;
    let occurrenceKey: string | null;
    let catchUpUntil: string | undefined;
    try {
      // Pure date arithmetic, no query. A schedule with a stored value of another
      // type (a numeric `time`) cannot be evaluated: skipped, named once a day.
      occurrenceKey = getDueOccurrenceKey(
        schedule as never,
        now,
        entry.resolvedTimezone,
        SCHEDULE_LOOKBACK_MINUTES,
      );
      if (occurrenceKey && isBackupCatchUpEnabled(schedule)) {
        catchUpUntil = computeBackupCatchUpUntil(schedule, now, entry.resolvedTimezone);
      }
    } catch {
      reportUnevaluableSchedule({ kind: 'backup_policy_link', id: entry.featureLinkId }, 'malformed_schedule');
      continue;
    }
    if (!occurrenceKey) continue;

    // Profile fan-out: one job per enabled selection. Legacy custom links
    // (no profile) create a single job with NULL mode, exactly as before.
    const specs = entry.selectionSpecs ?? [undefined];
    const helperQueues = await deviceHelperQueues(entry.deviceId);
    // A created OR skipped occurrence supersedes catch-ups of earlier ones: a
    // waiting catch-up left alive beside a skip would queue behind the running
    // job when its device reconnects, the overlap the skip exists to stop.
    let decidedAny = false;
    for (const spec of specs) {
      const result = await createScheduledBackupJobIfAbsent({
        orgId,
        configId: entry.configId,
        featureLinkId: entry.featureLinkId,
        deviceId: entry.deviceId,
        helperQueues,
        occurrenceKey,
        createdAt: now,
        dedupeWindowMinutes: SCHEDULE_LOOKBACK_MINUTES,
        ...(spec
          ? { backupMode: spec.backupMode, modeTargets: spec.targets }
          : {}),
      });

      if (!result) {
        console.warn(
          `[BackupWorker] Scheduled backup for device ${entry.deviceId} (org ${orgId}, link ${entry.featureLinkId}, occurrence ${occurrenceKey}) not decided this tick; the next tick inside the lookback window tries again`
        );
        continue;
      }
      if (result.skippedFor) {
        // #13538: recorded on the skipped occurrence's row; logged here too.
        decidedAny = true;
        console.warn(
          `[BackupWorker] Scheduled backup for device ${entry.deviceId} (org ${orgId}, link ${entry.featureLinkId}) skipped: job ${result.skippedFor.id} of the same selection is still ${result.skippedFor.status}`
        );
      }
      if (result.created) {
        decidedAny = true;
        due.push({
          jobId: result.job.id,
          configId: result.job.configId,
          deviceId: entry.deviceId,
          ...(catchUpUntil ? { catchUpUntil } : {}),
        });
      }
    }
    if (decidedAny && entry.featureLinkId) {
      // Matches the dedupe window createScheduledBackupJobIfAbsent uses, floored
      // to the minute like it, so a job of this same occurrence is never counted
      // as an earlier one.
      const occurrenceStart = new Date(now.getTime() - SCHEDULE_LOOKBACK_MINUTES * 60_000);
      occurrenceStart.setSeconds(0, 0);
      await expireSupersededBackupCatchUps({
        deviceId: entry.deviceId,
        featureLinkId: entry.featureLinkId,
        occurrenceStart,
      });
    }
  }
  return due;
}

/**
 * Scheduled-backup sweep. Called with NO ambient DB context (see the worker
 * switch): each phase opens its own short system context.
 *
 * #6597 — the job rows for an org are created in one context that COMMITS
 * before any of their dispatches is enqueued. The dispatch worker reads a job
 * on its own connection within milliseconds of the enqueue; a row still
 * inside an open transaction is invisible to it, and it then resolved the job
 * as a pathless file backup, "failed" a row it could not see, and left the
 * committed row `pending` until the stale reaper failed it with "Backup
 * dispatch never completed".
 */
async function processCheckSchedules(): Promise<{ enqueued: number }> {
  try {
    return await processDueSchedules();
  } finally {
    // Also when no organization has a schedule, or the schedules could not be read: a backup by hand can be lost as well.
    try {
      await offerLostBackupDispatches();
    } catch (err) {
      console.error('[BackupWorker] Failed to look for lost backup dispatches:', err);
      captureException(err, undefined, { backup_dispatch_issue: 'lost-dispatch-sweep-failed' });
    }
  }
}

async function processDueSchedules(): Promise<{ enqueued: number }> {
  const now = new Date();

  const orgIds = await runWithSystemDbAccess(() => loadScheduledBackupOrgIds());
  if (orgIds.size === 0) return { enqueued: 0 };

  // Only saves work, so a failed read means every organization takes the full
  // path. It has a context of its own, and the catch is outside it.
  let couldBeDue: (orgId: string) => boolean = () => true;
  try {
    couldBeDue = await runWithSystemDbAccess(() => loadOrgCouldBeDue(orgIds, now));
  } catch (err) {
    console.error('[BackupWorker] Failed to check which organizations have a backup due; checking all of them:', err);
    captureException(err, undefined, { backup_dispatch_issue: 'due-check-failed' });
  }

  let enqueued = 0;

  // 2. For each org, resolve all backup-assigned devices via config policy
  // hierarchy and create the due jobs, then enqueue them once committed.
  for (const orgId of orgIds) {
    if (!couldBeDue(orgId)) continue;
    let due: ScheduledBackupJobToDispatch[];
    try {
      due = await runWithSystemDbAccess(() => createDueScheduledBackupJobs(orgId, now));
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[BackupWorker] Failed to process scheduled backups for org ${orgId}: ${errMsg}`);
      if (err instanceof Error && err.stack) {
        console.error(err.stack);
      }
      continue;
    }

    for (const job of due) {
      try {
        // enqueueBackupDispatch reads the config's approval generation in
        // its own context after creation has committed, then releases it.
        await (job.catchUpUntil
          ? enqueueBackupDispatch(job.jobId, job.configId, orgId, job.deviceId, undefined, { catchUpUntil: job.catchUpUntil })
          : enqueueBackupDispatch(job.jobId, job.configId, orgId, job.deviceId));
        enqueued++;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `[BackupWorker] Failed to enqueue scheduled backup dispatch for job ${job.jobId} (org ${orgId}, device ${job.deviceId}): ${errMsg}`
        );
        // Settle the row now instead of leaving it `pending` for the stale
        // reaper, unless a worker has taken it in the meantime.
        try {
          await runWithSystemDbAccess(() =>
            failUnqueuedJob(job.jobId, `Failed to enqueue backup dispatch: ${errMsg}`)
          );
        } catch (markErr) {
          console.error(`[BackupWorker] Failed to mark scheduled backup job ${job.jobId} failed:`, markErr);
        }
      }
    }
  }

  if (enqueued > 0) {
    console.log(
      `[BackupWorker] Scheduled ${enqueued} backup job(s) from config policies`
    );
  }

  try {
    await dispatchCatchUpsForConnectedDevices();
  } catch (err) {
    // Next tick retries; the schedules above already went out.
    console.error('[BackupWorker] Failed to sweep deferred backup catch-ups:', err);
    captureException(err, undefined, { backup_dispatch_issue: 'catch-up-sweep-failed' });
  }

  return { enqueued };
}

async function processExpireRecoveryTokens(): Promise<{ expired: number }> {
  const now = new Date();
  const expired = await db
    .update(recoveryTokens)
    .set({ status: 'expired' })
    .where(
      and(
        eq(recoveryTokens.status, 'active'),
        isNull(recoveryTokens.authenticatedAt),
        lt(recoveryTokens.expiresAt, now)
      )
    )
    .returning({ id: recoveryTokens.id });

  return { expired: expired.length };
}

// ── Backup target resolution ─────────────────────────────────────────────────

export interface BackupTarget {
  commandType: string;
  payload: Record<string, unknown>;
}

/**
 * A file-mode backup resolved to zero usable paths (#6001).
 *
 * Typed rather than a bare Error so the dispatch catch — and any future caller
 * — can tell "this configuration can never back anything up" apart from a
 * transient resolution failure. The message is what a tech reads in the job's
 * error log, so it names the remedy, not the internal invariant.
 */
export class EmptyBackupPathsError extends Error {
  readonly code = 'BACKUP_NO_PATHS' as const;
  constructor() {
    super(
      'File backup selected but no paths are configured for this device — ' +
      'add at least one folder to the Backup tab of the configuration policy that governs it, ' +
      'or attach a backup profile.'
    );
    this.name = 'EmptyBackupPathsError';
  }
}

/**
 * Whitespace-only and empty strings are not paths. Trimming here (rather than
 * at the dozen call sites that can write them) keeps the emptiness test and the
 * dispatched payload in agreement: a run must never be admitted on the strength
 * of a path the agent would then discard.
 */
function normalizeBackupPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  return paths
    .filter((p): p is string => typeof p === 'string')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * Resolves backup mode + targets into one or more typed commands.
 *
 * For file/system_image, returns a single backup_run command.
 * For hyperv, queries discovered VMs and returns one hyperv_backup per VM (minus excludes).
 * For mssql, queries discovered SQL instances and returns one mssql_backup per database (minus excludes).
 */
export async function resolveBackupTargets(
  backupMode: string,
  targets: Record<string, unknown>,
  deviceId: string,
  /**
   * The device's organization, for the Hyper-V checkpoint rollout flag
   * (#13125 W07a). Without one the checkpoint method is dispatched only when
   * the flag is `on` for every organization.
   */
  orgId: string | null = null
): Promise<BackupTarget[]> {
  switch (backupMode) {
    case 'file': {
      const t = targets as { paths?: string[]; excludes?: string[]; skipAppCaches?: unknown };
      // #6001: REFUSE rather than emit `{ paths: [] }`. The only thing an empty
      // list can ever produce is a command the agent bounces at 0s with
      // "backup_run payload has no paths"; failing here turns that late, opaque
      // agent error into a server-side job failure naming the remedy, for all
      // three entry points (manual, run-all, scheduled sweep) at once.
      //
      // This guard is LOAD-BEARING, not a redundant belt: `min(1)` on
      // `fileTargetsSchema` (packages/shared/src/validators/backupTargets.ts)
      // is not imported by the API's write path, which persists
      // `paths: Array.isArray(s.paths) ? s.paths : []` unchecked
      // (services/configurationPolicy.ts). So an empty selection IS reachable
      // in the settings row, and only the PROFILE resolver
      // (`backupSelectionSpecs`) drops an empty-path selection before job
      // creation. Legacy custom links have had no such check until now.
      const paths = normalizeBackupPaths(t.paths);
      if (paths.length === 0) {
        throw new EmptyBackupPathsError();
      }
      // A path list that lost entries to normalization is not the selection the
      // tech configured. Never silent: it is the only trail a support engineer
      // has when asked why one folder in a policy stopped being backed up
      // while the job still reports success.
      const droppedPaths = (Array.isArray(t.paths) ? t.paths.length : 0) - paths.length;
      if (droppedPaths > 0) {
        console.warn(
          `[BackupWorker] Dropped ${droppedPaths} unusable path entr${droppedPaths === 1 ? 'y' : 'ies'} ` +
          `(non-string or blank) from the file selection for device ${deviceId} — ` +
          'backing up the remaining ' + `${paths.length}`
        );
      }
      // #14580: "Skip application caches" (on unless the policy's Backup tab
      // turned it off; absent = on) appends the built-in cache list to the
      // policy's own patterns. This is the one place a settings row or a
      // profile spec becomes a file backup command, so scheduled, manual,
      // retried and seeded runs all get it. The list is built here, not
      // validated against the user-facing schema: the shared suite pins every
      // built-in pattern to the agent's dialect and length limit.
      //
      // With the setting off, preserve the omitted-vs-empty distinction: a
      // missing excludes field means "fall back to locally-configured
      // excludes", an explicit [] means "no exclusions for this run". The
      // helper sets no local excludes for a file backup (only a whole-machine
      // run does), so sending the built-in list where the policy has none
      // replaces nothing.
      const payload: Record<string, unknown> = { paths };
      const ownExcludes = Array.isArray(t.excludes) ? t.excludes : undefined;
      if (skipsAppCaches(t)) {
        payload.excludes = mergeAppCacheExclusions(ownExcludes);
      } else if (t.excludes !== undefined) {
        payload.excludes = t.excludes;
      }
      return [{ commandType: 'backup_run', payload }];
    }

    case 'system_image': {
      const t = targets as { wholeMachine?: boolean; excludes?: string[] };
      if (t.wholeMachine !== true) {
        // Byte-identical to the pre-#5493 payload: no paths, so the helper
        // builds a files-less system_image-only snapshot (layout + state).
        return [{ commandType: 'backup_run', payload: { systemImage: true } }];
      }
      // #5493: whole-machine profile — walk the device's OS root alongside
      // layout.json + system state so ONE snapshot carries everything the
      // rebuild engine needs. Root is chosen server-side from the device's
      // discovered osType, never trusted from the caller.
      const [device] = await db
        .select({ osType: devices.osType })
        .from(devices)
        .where(eq(devices.id, deviceId));
      let root: string;
      switch (device?.osType) {
        case 'windows':
          root = 'C:\\';
          break;
        case 'linux':
          root = '/';
          break;
        default:
          // osType is windows|macos|linux. macOS bare-metal recovery is out
          // of scope (spec §12), and a missing device row means osType
          // can't be resolved at all. Refuse loudly instead of defaulting
          // to '/' — that would silently walk a macOS filesystem with the
          // Linux exclude list, or dispatch a whole-machine job for a
          // device we couldn't even identify.
          throw new Error(
            `whole-machine backup is not supported on ${device?.osType ?? 'unknown'}`
          );
      }
      return [
        {
          commandType: 'backup_run',
          payload: {
            systemImage: true,
            wholeMachine: true,
            paths: [root],
            excludes: Array.isArray(t.excludes) ? t.excludes : [],
          },
        },
      ];
    }

    case 'hyperv': {
      const t = targets as {
        consistencyType?: string;
        excludeVms?: string[];
        stagingDir?: unknown;
      };
      const vms = await db
        .select({ vmName: hypervVms.vmName })
        .from(hypervVms)
        .where(eq(hypervVms.deviceId, deviceId));

      // Policy staging location (#13125 W03): legacy links carry it in the
      // settings row's targets, profile links on the hyperv spec. Re-checked
      // here; an invalid stored value is dropped and the agent falls back to
      // agent.yaml or its default.
      const staging = hypervStagingDirSchema.safeParse(t.stagingDir ?? '');
      const stagingDir = staging.success ? staging.data : undefined;

      // Backup method (#13125 W07a): `{}` (today's export payload) unless the
      // policy asks for checkpoint and the rollout flag allows the org. The
      // helper capability gate below then sees `backupMethod`.
      const methodPayload = hypervMethodPayload(hypervMethodFromTargets(targets), orgId);

      const excludeSet = new Set(t.excludeVms ?? []);
      return vms
        .filter((vm) => !excludeSet.has(vm.vmName))
        .map((vm) => ({
          commandType: 'hyperv_backup',
          payload: {
            vmName: vm.vmName,
            consistencyType: t.consistencyType ?? 'application',
            ...(stagingDir ? { stagingDir } : {}),
            ...methodPayload,
          },
        }));
    }

    case 'mssql': {
      const t = targets as {
        backupType?: string;
        excludeDatabases?: string[];
      };
      const instances = await db
        .select({
          instanceName: sqlInstances.instanceName,
          databases: sqlInstances.databases,
        })
        .from(sqlInstances)
        .where(eq(sqlInstances.deviceId, deviceId));

      const excludeSet = new Set(t.excludeDatabases ?? []);
      const results: BackupTarget[] = [];
      for (const inst of instances) {
        const dbs = Array.isArray(inst.databases) ? inst.databases : [];
        for (const databaseEntry of dbs) {
          const database =
            typeof databaseEntry === 'string'
              ? databaseEntry
              : databaseEntry &&
                  typeof databaseEntry === 'object' &&
                  'name' in databaseEntry &&
                  typeof databaseEntry.name === 'string'
                ? databaseEntry.name
                : null;
          if (!database) {
            continue;
          }
          if (!excludeSet.has(database)) {
            results.push({
              commandType: 'mssql_backup',
              payload: {
                instance: inst.instanceName,
                database,
                backupType: t.backupType ?? 'full',
              },
            });
          }
        }
      }
      return results;
    }

    default:
      console.error(`[BackupWorker] Unknown backup mode "${backupMode}" for device ${deviceId}`);
      return [];
  }
}

// ── dispatch-backup ───────────────────────────────────────────────────────────
//
// #1105 phase split (final-review fix, wave 3.5b #4084): processDispatchBackup
// used to run entirely inside the worker's blanket `runWithSystemDbAccess`
// wrap, so `isAgentConnectedAnywhere`, `recordDispatchedExpectation` and
// `dispatchCommandToAgent` — all Redis/WS I/O via the agentCommandRelay
// facade, the last with an ack-wait poll loop up to
// RELAY_DELIVERY_DEADLINE_MS — ran with a pooled Postgres connection pinned
// idle-in-transaction, multiplied by target count in the per-target loop.
//
// Fixed by splitting into short-lived contexts around just the DB work, with
// every facade call at depth 0:
//   Phase 1 (context)  loadBackupDispatchPrecheck    — cancellation, config, agent lookup
//   Phase 2 (no ctx)   isAgentConnectedAnywhere        — connectivity (facade)
//   Phase 3 (context)  prepareBackupDispatchTargets   — mode/targets, per-target
//                                                        command build + child job
//                                                        rows + recordDispatchedExpectation
//   Phase 4 (no ctx)   dispatchCommandToAgent per target — the actual sends (facade)
//   Phase 5 (context)  settle child-job failures + final job status
//
// recordDispatchedExpectation is a single Redis SET, not the unbounded ack
// poll — it stays in Phase 3's context deliberately (that's the at-most-once
// bookkeeping for a send that is about to happen, not the hazard this split
// exists to remove).
//
// Behavior note: cancellation is now checked at the start of each phase and at
// each Phase-3 loop iteration (as before), but NOT re-checked between
// individual Phase-4 sends — those all run after Phase 3's context has
// closed, so there is no DB read to interleave without reopening a context per
// target. A cancellation that lands mid-Phase-4 no longer aborts the
// remaining sends early; it still fails the job via the usual result handling
// once Phase 5 re-checks it.

type BackupDispatchPrecheck =
  | { status: 'done'; result: { dispatched: boolean } }
  | {
    status: 'ok';
    config: typeof backupConfigs.$inferSelect;
    agentId: string;
    /** The device has not reported its backup helper protocols yet. */
    helperProtocolsUnreported: boolean;
    /** The device's stored write protocol (gates a Hyper-V staging location, #13128). */
    backupWriteProtocolVersion: number | null;
    /** The device's stored Hyper-V checkpoint capability (gates the checkpoint method, #13125 W05a). */
    backupHypervCheckpointProtocolVersion: number | null;
  };

/**
 * Phase 1: cancellation guard, config load and the agent lookup, inside ONE
 * short system DB context. Deliberately stops short of the connectivity
 * check — `isAgentConnectedAnywhere` is Redis I/O via the agentCommandRelay
 * facade and must run with no context held (#1105).
 */
async function loadBackupDispatchPrecheck(
  data: DispatchBackupJobData
): Promise<BackupDispatchPrecheck> {
  if (await isBackupJobCancelled(data.jobId)) {
    return { status: 'done', result: { dispatched: false } };
  }

  // A later check of a dispatch that waited for the device's helper report
  // (see holdForHelperReport) proceeds only while its job is still exactly as
  // it left it: a job the reaper failed, or anything else settled meanwhile,
  // is never dispatched late.
  if (data.capabilityWaitAttempt !== undefined && !(await isBackupJobStillPending(data.jobId))) {
    return { status: 'done', result: { dispatched: false } };
  }

  // A job that waited for its device runs only if it is still waiting and the
  // reason it was scheduled still holds: the wait can outlast the policy.
  if (data.catchUpDispatch && !(await catchUpStillApplies(data))) {
    return { status: 'done', result: { dispatched: false } };
  }

  // Load config for command payload
  const [config] = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, data.configId))
    .limit(1);

  if (!config) {
    await failWaitingDispatch(data, 'Backup config not found');
    return { status: 'done', result: { dispatched: false } };
  }

  // The config is loaded by id alone under system scope, so its org is checked
  // here: a job only ever runs a config of its own org (backup_configs is
  // org-owned, never partner-wide). Fail before any destination credential is
  // read into a payload.
  if (config.orgId !== data.orgId) {
    await refuseBackupDispatch(data, 'backup_config_org_mismatch');
    return { status: 'done', result: { dispatched: false } };
  }

  // Site-ceiling gate contract §3: the job may carry a generation snapshot
  // from enqueue time. If the config was edited since (approval_generation
  // bumped on PATCH), this job's premise (dispatch against THAT config) no
  // longer holds — fail closed rather than dispatch against a superseded
  // destination/schedule. The scheduler's next check-schedules tick creates a
  // fresh job and re-enqueues against the current generation.
  if (data.configGeneration !== undefined && config.approvalGeneration !== data.configGeneration) {
    await failWaitingDispatch(data, 'backup_config_changed');
    return { status: 'done', result: { dispatched: false } };
  }

  if (await isBackupJobCancelled(data.jobId)) {
    return { status: 'done', result: { dispatched: false } };
  }

  // A device parked in its partner's holding org is never backed up: fail the
  // job before any destination credential is loaded into a payload.
  if (await isParkedDevice(db, data.deviceId)) {
    await failWaitingDispatch(data, PARKED_DEVICE_CANCEL_REASON);
    return { status: 'done', result: { dispatched: false } };
  }

  // Find the agent for this device, and whether it has reported its backup
  // helper yet.
  const [device] = await db
    .select({
      agentId: devices.agentId,
      backupWriteProtocolVersion: devices.backupWriteProtocolVersion,
      backupIntegrityProtocolVersion: devices.backupIntegrityProtocolVersion,
      backupHypervCheckpointProtocolVersion: devices.backupHypervCheckpointProtocolVersion,
    })
    .from(devices)
    .where(eq(devices.id, data.deviceId))
    .limit(1);

  const agentId = device?.agentId;
  if (!agentId) {
    await deferUntilAgentConnectsOrFail(data);
    return { status: 'done', result: { dispatched: false } };
  }

  // A backup to S3 storage is written only through a write-scoped storage
  // session. A device whose helper has REPORTED that it cannot use one is
  // refused before anything is built; one that has not reported yet is held
  // below until it does. Every target this worker builds (backup_run,
  // mssql_backup, hyperv_backup) writes to this same destination.
  const writeRefusal = backupWriteHelperRefusal(
    'backup_run',
    { provider: config.provider },
    device!.backupWriteProtocolVersion,
  );
  if (writeRefusal) {
    await failWaitingDispatch(data, writeRefusal);
    return { status: 'done', result: { dispatched: false } };
  }

  return {
    status: 'ok',
    config,
    agentId,
    helperProtocolsUnreported: backupHelperProtocolsUnreported(device!),
    backupWriteProtocolVersion: device!.backupWriteProtocolVersion,
    backupHypervCheckpointProtocolVersion: device!.backupHypervCheckpointProtocolVersion,
  };
}

/**
 * The agent is not connected. A scheduled job with a catch-up window stays
 * `pending` for the next connect; a job without one (manual, or the policy
 * turned runMissedBackupsOnConnect off) fails as it always has, and one whose
 * window has closed fails as missed. Returns whether the job is now waiting.
 */
async function deferUntilAgentConnectsOrFail(data: DispatchBackupJobData): Promise<boolean> {
  if (!data.catchUpUntil) {
    await failWaitingDispatch(data, 'Agent not connected');
    return false;
  }
  const catchUpUntil = new Date(data.catchUpUntil);
  if (catchUpUntil.getTime() <= Date.now()) {
    await failWaitingDispatch(data, BACKUP_MISSED_ERROR);
    return false;
  }
  const waiting = await db
    .update(backupJobs)
    .set({
      catchUpUntil,
      // Site-ceiling gate contract §3: the generation this job was queued
      // against travels with it, so an edit made while it waits still fails it
      // closed (`backup_config_changed`) instead of running the new config.
      catchUpConfigGeneration: data.configGeneration ?? null,
      updatedAt: new Date(),
    })
    .where(waitingDispatchRow(data))
    .returning({ id: backupJobs.id });
  return waiting.length > 0;
}

/**
 * A catch-up dispatch re-checks its row: cancelled, reaped or superseded jobs
 * have nothing to run, and a job whose policy link is gone or that turned the
 * toggle off fails here rather than back up a device nobody asked it to.
 */
async function catchUpStillApplies(
  data: Pick<DispatchBackupJobData, 'jobId' | 'orgId' | 'deviceId' | 'configId'>,
): Promise<boolean> {
  const [job] = await db
    .select({
      status: backupJobs.status,
      catchUpUntil: backupJobs.catchUpUntil,
      featureLinkId: backupJobs.featureLinkId,
      configId: backupJobs.configId,
      deviceId: backupJobs.deviceId,
    })
    .from(backupJobs)
    .where(dispatchJobRow(data))
    .limit(1);

  if (!job || job.status !== 'pending' || !job.catchUpUntil) return false;
  // The device's effective backup policy NOW: the policy may have been
  // deactivated, unassigned, outranked by another one or pointed at another
  // destination while the job waited. Only the same link and destination the
  // scheduler chose may still run.
  const current = job.featureLinkId ? await resolveBackupConfigForDevice(job.deviceId) : null;
  if (!current?.settings || current.featureLinkId !== job.featureLinkId || current.configId !== job.configId) {
    await failWaitingDispatch(data, 'Catch-up cancelled: the backup policy no longer applies to this device.');
    return false;
  }
  if (!isBackupCatchUpEnabled(current.settings.schedule)) {
    await failWaitingDispatch(data, 'Catch-up cancelled: running missed backups was turned off on the backup policy.');
    return false;
  }
  return true;
}

/**
 * How often, and for how long, a backup for a device that has not reported
 * its backup helper yet is checked again. The agent sends its first heartbeat
 * within one heartbeat interval (60 s by default) of starting, so ten minutes
 * leaves room for several missed beats. Both bounds apply: the wall clock
 * (delayed jobs can run late) and the number of checks.
 */
export const BACKUP_CAPABILITY_WAIT_POLL_MS = 15_000;
export const BACKUP_CAPABILITY_WAIT_MAX_MS = 10 * 60 * 1000;
// The attempt ceiling (backupEnqueue.BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS) lives
// with the queue ids a cancellation has to look up.

/**
 * The device has not reported its backup helper yet (a new or re-enrolled
 * install before its first heartbeat). Nothing is built or sent — how the
 * destination travels and which incremental base is pinned both depend on
 * that report — and the job stays `pending`. The same dispatch is queued
 * again shortly; once the window is exhausted the job fails with a reason the
 * operator can act on. Should the re-queue itself be lost, the stale reaper
 * still fails the pending job (BACKUP_PENDING_TIMEOUT_MS).
 */
async function holdForHelperReport(
  data: DispatchBackupJobData,
  onExhausted: { message: string; log: string } = {
    message: BACKUP_HELPER_UNREPORTED_MESSAGE,
    log: 'did not report its backup helper in time',
  },
): Promise<{ dispatched: boolean }> {
  const now = Date.now();
  const since = data.capabilityWaitSince ?? new Date(now).toISOString();
  const attempt = (data.capabilityWaitAttempt ?? 0) + 1;
  const sinceMs = Date.parse(since);
  const exhausted = attempt > backupEnqueue.BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS
    || !Number.isFinite(sinceMs)
    || now - sinceMs >= BACKUP_CAPABILITY_WAIT_MAX_MS;
  if (exhausted) {
    console.warn(`[BackupWorker] Device ${data.deviceId} ${onExhausted.log}; failing job ${data.jobId}`);
    await runWithSystemDbAccess(() => failWaitingDispatch(data, onExhausted.message));
    return { dispatched: false };
  }
  try {
    await backupEnqueue.enqueueBackupDispatchCapabilityWait(data, { attempt, since }, BACKUP_CAPABILITY_WAIT_POLL_MS);
  } catch (err) {
    // Rethrown so the worker's `failed` listener reports it; the job row is
    // settled now rather than left for the pending reaper.
    await runWithSystemDbAccess(() => failWaitingDispatch(
      data,
      'The backup was not started: it could not be queued again while waiting for the device to report its backup features. Run the backup again.',
    ));
    throw err;
  }
  if (attempt === 1) {
    console.log(`[BackupWorker] Job ${data.jobId} waits for device ${data.deviceId} to report its backup helper`);
  }
  return { dispatched: false };
}

/**
 * Issuing a write session failed for a transient reason (database or Redis)
 * while building the dispatch. Thrown out of Phase 3 so its whole system
 * transaction — child job rows, dispatch pins, sessions already issued for
 * earlier targets — rolls back; the dispatch is then tried again later, like
 * a device that has not reported its helper yet.
 */
class TransientWriteSessionError extends Error {
  constructor() {
    super('A write session could not be issued for a backup target');
    this.name = 'TransientWriteSessionError';
  }
}

interface PreparedBackupTarget {
  commandJobId: string;
  command: AgentCommand;
  commandType: string;
  /** How the storage destination travels with this target (write-dispatch telemetry). */
  writeDelivery: { mode: 'brokered' | 'local'; reason: string };
}

type BackupDispatchPrepare =
  | { status: 'done'; result: { dispatched: boolean } }
  | {
      status: 'ok';
      prepared: PreparedBackupTarget[];
      preFailedTargets: string[];
      /** Why the parent's own target was not prepared, when it was not. */
      parentFailureDetail: string | null;
      backupMode: string;
      targetCount: number;
    };

/**
 * #6351: why a dispatched file/system_image backup is about to upload a FULL
 * copy instead of deduping against a base. Emitted on every fallback so the
 * condition is visible in the API log rather than only by counting objects in
 * the bucket.
 */
export type FullBackupFallbackReason = BackupFullRunReason;

/**
 * The newest snapshot for this device+config ignoring EVERY eligibility
 * filter, used only to explain a fallback. `null` means there is none at all.
 */
export interface BaseCandidateProbe {
  expiresAt: Date | null;
  storageIdentity: string | null;
  /** The snapshot's recorded key root (#7081), verbatim. */
  keyLayout: string | null;
  keyPrefix: string | null;
  backupType: string | null;
  jobStatus: string | null;
  coverageKind?: string | null;
  seedPromotedAt?: Date | null;
  seedDroppedAt?: Date | null;
  retired: boolean;
}

/**
 * Pure classifier for the "no eligible base" fallback — mirrors the candidate
 * query's WHERE clause, in the same order, so the reason it reports is the
 * first filter the newest snapshot actually fails. `isCompleteBackup` is the
 * row form of the `completeBackupSql` that query uses.
 */
export function classifyMissingBaseReason(
  probe: BaseCandidateProbe | null,
  ctx: { storageIdentity: string; mode: 'file' | 'system_image'; now: Date; keyRoot: SnapshotKeyRoot },
): FullBackupFallbackReason {
  if (!probe) return 'no_prior_snapshot';
  if (probe.storageIdentity !== ctx.storageIdentity) return 'storage_identity_changed';
  const probeRoot = snapshotKeyRootOf({ keyLayout: probe.keyLayout, keyPrefix: probe.keyPrefix });
  if (!probeRoot) return 'base_key_root_unreadable';
  if (!sameKeyRoot(probeRoot, ctx.keyRoot)) return 'key_root_changed';
  const typeMatches =
    ctx.mode === 'system_image'
      ? probe.backupType === 'system_image'
      : probe.backupType === 'file' || probe.backupType === null;
  if (!typeMatches) return 'backup_type_mismatch';
  if (probe.expiresAt !== null && probe.expiresAt <= ctx.now) return 'base_expired';
  if (!isCompleteBackup(probe)) return 'base_job_not_completed';
  if (probe.retired) return 'base_retired';
  // Every mirrored filter passed, so the newest snapshot was not the blocker
  // (e.g. it belongs to a different device row than the one queried). Report
  // the generic case rather than inventing a cause.
  return 'no_prior_snapshot';
}

/**
 * #6351: the newest snapshot for this device+config with EVERY eligibility
 * filter dropped, so `classifyMissingBaseReason` can name the first filter it
 * fails. Read-only and diagnostic — run after the dispatch transaction has
 * committed, never inside it.
 *
 * Deliberately NOT scoped by storage identity: when the newest snapshot sits
 * under a different bucket/path than this dispatch, "the config was
 * re-pointed" is the answer an operator wants first. The cost is that an
 * older, same-identity row's own rejection reason stays unreported in that
 * case — acceptable for a log line, and never consulted by the fallback
 * decision itself.
 */
async function readBaseCandidateProbe(
  deviceId: string,
  configId: string,
): Promise<BaseCandidateProbe | null> {
  const [row] = await db
    .select({
      expiresAt: backupSnapshots.expiresAt,
      storageIdentity: backupSnapshots.storageIdentity,
      keyLayout: backupSnapshots.keyLayout,
      keyPrefix: backupSnapshots.keyPrefix,
      backupType: backupSnapshots.backupType,
      jobStatus: backupJobs.status,
      coverageKind: backupSnapshots.coverageKind,
      seedDroppedAt: backupSnapshots.seedDroppedAt,
      seedPromotedAt: backupSnapshots.seedPromotedAt,
      retirementId: backupSnapshotRetirements.id,
    })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .leftJoin(
      backupSnapshotRetirements,
      and(
        eq(backupSnapshotRetirements.storageIdentity, backupSnapshots.storageIdentity),
        eq(backupSnapshotRetirements.snapshotId, backupSnapshots.snapshotId),
      ),
    )
    .where(and(eq(backupSnapshots.deviceId, deviceId), eq(backupSnapshots.configId, configId)))
    .orderBy(desc(backupSnapshots.timestamp))
    .limit(1);

  if (!row) return null;
  return {
    expiresAt: row.expiresAt ?? null,
    storageIdentity: row.storageIdentity ?? null,
    keyLayout: row.keyLayout ?? null,
    keyPrefix: row.keyPrefix ?? null,
    backupType: row.backupType ?? null,
    jobStatus: row.jobStatus ?? null,
    coverageKind: row.coverageKind,
    seedDroppedAt: row.seedDroppedAt,
    seedPromotedAt: row.seedPromotedAt,
    retired: row.retirementId != null,
  };
}

function logFullBackupFallback(
  reason: FullBackupFallbackReason,
  params: { jobId: string; deviceId: string; configId: string; storageIdentity: string },
): void {
  console.warn(
    `[BackupWorker] Job ${params.jobId} (device ${params.deviceId}, config ${params.configId}) ` +
      `has no incremental base and will upload a FULL copy — reason=${reason}, ` +
      `storage_identity=${params.storageIdentity}`,
  );
}

/**
 * D18 §3.1/§3.6: stamps this job's storage_identity (from the providerConfig
 * actually placed in the dispatch payload) on EVERY dispatched target —
 * including `hyperv_backup`/`mssql_backup` (review fix: GC must be able to
 * group those rows by identity too, even though they never carry a base pin)
 * — and, only when `mode` is `'file'`/`'system_image'`, a FIXED publish-lease
 * deadline plus, when an eligible incremental-dedupe base exists, a pin on it.
 * `mode: null` (hyperv/mssql) stamps identity only and returns immediately.
 *
 * Lock order is JOB then SNAPSHOT (mirrors the parent-rows-first pattern at
 * routes/devices/moveOrg.ts:248-253): the UPDATE on backup_jobs below takes
 * the job row's lock first. The snapshot-row re-check is then done as TWO
 * separate statements, not one outer-joined `FOR SHARE` — Postgres rejects
 * `FOR UPDATE`/`FOR SHARE` on the nullable side of an outer join. First,
 * `FOR SHARE` locks `backup_snapshots` ALONE; only once that lock is held is
 * `backup_snapshot_retirements` checked with a second, plain (unlocked)
 * SELECT — safe because by the time the FOR SHARE lock is granted, any
 * concurrent retention transaction that already inserted a retirement row for
 * this snapshot has either fully committed (so its retirement row is visible
 * here) or is blocked behind this same lock (so no retirement can appear
 * between the two selects). Retention's per-row delete (backupRetention.ts)
 * takes `FOR UPDATE` on the same snapshot row — whichever side gets there
 * first wins: the other either sees the live pin (and skips) or finds the row
 * already gone (and this function falls back to a full run). No FK-column
 * write happens while a lock from the other table is held (cf. #3911's
 * key-share deadlock).
 */
/** The attested base manifest a capable helper checks its downloaded base against. */
export type BaseAttestation = { manifestKey: string; manifestSha256: string; manifestSize: number };

class SeedGateChanged extends Error {
  constructor(readonly seriesId: string, readonly reason: 'seeding_disabled' | 'helper_downgraded') {
    super(reason);
  }
}

type DispatchedBackupType = 'file' | 'system_image' | 'database' | 'application';

function dispatchedBackupType(target: BackupTarget): DispatchedBackupType {
  switch (target.commandType) {
    case 'mssql_backup': return 'database';
    case 'hyperv_backup': return 'application';
    default: return (target.payload as Record<string, unknown>).systemImage === true ? 'system_image' : 'file';
  }
}

async function stampDispatchPinAndIdentity(params: {
  dispatch?: { orgId: string; payload: Record<string, unknown> };
  deviceId: string;
  configId: string;
  jobId: string;
  mode: DispatchedBackupType;
  provider: string;
  providerConfig: Record<string, unknown>;
}, autoSliceEnabled = AUTO_SLICE_ENABLED): Promise<{ baseSnapshotId: string; publishLeaseExpiresAt: Date | null; baseAttestation: BaseAttestation | null; seed?: SeedBlock }> {
  const storageIdentity = normalizeStorageIdentity(params.provider, params.providerConfig);

  if (params.mode === 'database' || params.mode === 'application') {
    // SQL Server / Hyper-V: no incremental base, so no pin, and without one the
    // lease holds back no cleanup. The lease lets a success that arrives after
    // the job was given up as stalled still be recorded; the backup type tells
    // the reaper that this helper reports no counters.
    const publishLeaseExpiresAt = backupPublishLeaseExpiresAt(new Date());
    await db.update(backupJobs)
      .set({ storageIdentity, publishLeaseExpiresAt, backupType: params.mode })
      .where(eq(backupJobs.id, params.jobId));
    return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
  }
  const mode = params.mode;

  const dispatchedAt = new Date();
  const publishLeaseExpiresAt = backupPublishLeaseExpiresAt(dispatchedAt);
  // #7081 (I4): the key root this run's new snapshot id will be reserved
  // under. A dedupe base must be recorded under the same root, so a chain
  // never spans roots; after a prefix change the first run is a full backup.
  const mintRoot = resolveMintKeyRoot(params.provider, params.providerConfig);

  // #6351 review fix: the fallback-reason diagnosis runs AFTER the
  // transaction commits, never inside it. A failure in a purely explanatory
  // query must not roll back the job-row stamp and turn an accepted
  // full-copy dispatch into a failed backup (and in Postgres a statement
  // error aborts the surrounding transaction outright, so catching it inside
  // would not help).
  // 'diagnose' explains a missing base from the probe below. 'diagnose_attested'
  // does the same for a helper that verifies its base: the transaction already
  // stamped 'no_verified_base', which the probe replaces with the first mirrored
  // filter a snapshot fails, or 'no_prior_snapshot' when there is none at all
  // (#11027: otherwise every new device's first backup reads as a verification
  // failure).
  let pendingFallback: FullBackupFallbackReason | 'diagnose' | 'diagnose_attested' | null = null;

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const pin = async (tx: Tx, ordinary = false): ReturnType<typeof stampDispatchPinAndIdentity> => {
    // Review fix (spec §3.1 selection criteria): "no retirement row" is part
    // of the SELECTION itself, not a post-hoc check on whatever sorted first
    // — a LEFT JOIN + IS NULL here means a retired newest snapshot simply
    // isn't a candidate, so the next-newest eligible base (if any) still
    // wins instead of dispatch falling back to a full run unnecessarily. The
    // lock-time re-check below still exists to catch the narrow race where a
    // retirement lands AFTER this select but before the FOR SHARE lock.
    // A helper that verifies its incremental base (snapshot integrity
    // protocol >= 1) is only ever handed a base whose attestation the server
    // verified (or, on a device-local destination, the same device's own
    // producer_only attestation), plus that base manifest's attested digest
    // to check the downloaded bytes against. No such candidate means a full
    // run. Older helpers keep the unrestricted selection.
    const rollout = !ordinary && params.dispatch && mode === 'file' && params.provider === 's3' && mintRoot.ok
      && progressiveSeedingEnabledForOrg(params.dispatch.orgId);
    const [deviceRow] = await tx
      .select({
        integrityVersion: devices.backupIntegrityProtocolVersion,
        manifestVersion: devices.backupManifestProtocolVersion,
        ...(rollout ? { seedVersion: devices.backupSeedProtocolVersion } : {}),
        incarnationStartedAt: devices.incarnationStartedAt,
      })
      .from(devices)
      .where(eq(devices.id, params.deviceId))
      .limit(1);
    const [job] = await tx.select({
      seedSeriesId: backupJobs.seedSeriesId, ...(rollout ? {seedOrdinal: backupJobs.seedOrdinal} : {}),
    })
      .from(backupJobs).where(eq(backupJobs.id, params.jobId)).limit(1);
    if (job?.seedSeriesId === undefined) throw new Error('base_unavailable');
    // A job queued before rollback can still own an epoch-zero retry.
    // Let the planner check that exact series under its selection lock.
    const canSeed = !!rollout && supportsBackupSeed(deviceRow?.seedVersion);
    const joinedFile = job.seedSeriesId && mode === 'file' && params.provider === 's3';
    const plan = !ordinary && params.dispatch && mintRoot.ok && deviceRow && (canSeed || joinedFile)
      ? await prepareSeedDispatch(tx, {
          jobId: params.jobId, deviceId: params.deviceId, configId: params.configId,
          orgId: params.dispatch.orgId, storageIdentity, root: mintRoot.root,
          autoSlice: canSeed && autoSliceEnabled && deviceRow.seedVersion === 2,
          ordinaryOnly: !canSeed,
          incarnationStartedAt: deviceRow.incarnationStartedAt, payload: params.dispatch.payload,
        })
      : undefined;
    // A job bound to a series must never silently become an ordinary backup.
    if (params.dispatch && job.seedSeriesId && !plan) {
      if (!progressiveSeedingEnabledForOrg(params.dispatch.orgId)) {
        throw new SeedGateChanged(job.seedSeriesId, 'seeding_disabled');
      }
      if (rollout && !supportsBackupSeed(deviceRow?.seedVersion)) {
        throw new SeedGateChanged(job.seedSeriesId, 'helper_downgraded');
      }
      throw new Error('base_unavailable');
    }
    const seriesId = plan ? plan.seriesId : job.seedSeriesId;
    const [series] = seriesId ? await tx.select({
      base: backupSeedSeries.baseSnapshotDbId,
      ordinal: backupSeedSeries.nextOrdinal,
    }).from(backupSeedSeries).where(and(
      eq(backupSeedSeries.id, seriesId),
      eq(backupSeedSeries.deviceId, params.deviceId),
      eq(backupSeedSeries.configId, params.configId),
      eq(backupSeedSeries.storageIdentity, storageIdentity),
      isNull(backupSeedSeries.closedAt),
    )).for('share') : [];
    // A selection can outlive its pinned snapshot. Never substitute another
    // base for a slice. Close the locked series, then choose an ordinary
    // base in this transaction, including on a retention race below.
    const lostBase = async () => {
      // A redispatch must not change the parent of an already stamped run.
      if (!seriesId || !plan || ordinary || plan.previousTrial) throw new Error('base_unavailable');
      await supersedeSeed(tx, seriesId, plan.orgId, params.deviceId, new Date(), 'base_lost');
      if (job.seedSeriesId || job.seedOrdinal != null) {
        await tx.update(backupJobs).set({
          seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
        }).where(eq(backupJobs.id, params.jobId));
      }
      return pin(tx, true);
    };
    if (seriesId && (!series || (!series.base && series.ordinal !== 1))) return lostBase();
    // Not reported yet (NULL) is not "older helper": the dispatch waits for
    // the report, and should this read still see NULL (a re-enrollment in
    // between), only an attested base is pinned — safe for either helper.
    const requireAttestedBase = !!plan || !!seriesId || deviceRow !== undefined
      && (deviceRow.integrityVersion === null || deviceRow.integrityVersion >= 1);
    const baseStatusIsLocal = storageIdentity.startsWith('local::');

    if (!mintRoot.ok) {
      if (seriesId) throw new Error('base_unavailable');
      // No root to match: no base. Mint refuses the write itself.
      await tx
        .update(backupJobs)
        .set({ storageIdentity, publishLeaseExpiresAt, baseSnapshotId: null, fullBackupReason: 'invalid_destination_prefix' })
        .where(eq(backupJobs.id, params.jobId));
      pendingFallback = 'invalid_destination_prefix';
      return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
    }
    const runRoot = mintRoot.root;

    const eligible = and(
      // Exclude unreadable bases before ordering so an older eligible snapshot can still win.
      deviceRow?.manifestVersion === 1
        ? undefined
        : sql`(${backupSnapshots.metadata}->>'manifestFormatVersion') IS DISTINCT FROM '4'`,
      eq(backupSnapshots.deviceId, params.deviceId),
      eq(backupSnapshots.configId, params.configId),
      // Review fix: scope by THIS dispatch's storage identity too. Without
      // this, a config edit (§3.6) can leave the newest snapshot carrying
      // the OLD identity while this job is stamped with the NEW one —
      // dispatch would then pin a base whose row retention's pin check
      // (scoped by storageIdentity) can never see, so retention would
      // retire and delete it out from under an in-flight run.
      eq(backupSnapshots.storageIdentity, storageIdentity),
      // #7081 (I4): recorded under this run's key root.
      eq(backupSnapshots.keyLayout, runRoot.layout),
      runRoot.prefix === null ? isNull(backupSnapshots.keyPrefix) : eq(backupSnapshots.keyPrefix, runRoot.prefix),
      mode === 'system_image'
        ? eq(backupSnapshots.backupType, 'system_image')
        : or(eq(backupSnapshots.backupType, 'file'), isNull(backupSnapshots.backupType)),
      // #6351: the candidate must merely be UNEXPIRED RIGHT NOW — not
      // survive the whole publish lease. Requiring
      // `expiresAt > publishLeaseExpiresAt` was unsatisfiable for the
      // default configuration: an ordinary daily snapshot expires at
      // `taken + keepDaily` (7 days) while the lease runs to `now + 7
      // days`, so the newest snapshot always fell short by exactly the
      // gap between the two runs and EVERY backup fell back to a full
      // copy. Survival across the lease is what the PIN is for:
      // backupRetention.ts's `deleteSnapshotRow` returns 'pinned' for any
      // snapshot named by an in-flight job's base_snapshot_id or by a
      // still-live publish lease, regardless of expires_at (proved by
      // backupRetentionPins.integration.test.ts's "skips an expired
      // snapshot pinned as a running job's base"). Once the child
      // publishes, the parent's objects stay reachable through the
      // child's own manifest in the mark-and-sweep root set, so letting
      // the parent ROW expire on schedule is safe.
      // An automatic epoch-zero retry still owns the exact complete base below.
      plan?.ownsExpiredBase ? undefined : or(
        isNull(backupSnapshots.expiresAt), gt(backupSnapshots.expiresAt, dispatchedAt),
        params.dispatch && mode === 'file' && params.provider === 's3' && !seriesId && (!plan || plan.ordinaryRetry)
          ? openSeriesParentSql(params.dispatch.orgId, params.jobId) : undefined,
        // A layout edit can reuse the old series' protected complete origin.
        // Never extend the exception to other expired snapshots.
        plan?.restart ? or(
          plan.restart.epoch === 0 && plan.restart.baseSnapshotDbId
            ? eq(backupSnapshots.id, plan.restart.baseSnapshotDbId) : undefined,
          sql`exists (select 1 from backup_jobs pin
            where pin.org_id = ${backupSnapshots.orgId} and pin.device_id = ${backupSnapshots.deviceId}
              and pin.config_id = ${backupSnapshots.configId} and pin.storage_identity = ${backupSnapshots.storageIdentity}
              and pin.base_snapshot_id = ${backupSnapshots.snapshotId}
              and pin.status = 'checkpointed' and pin.seed_ordinal = 1
              and coalesce(pin.seed_result->>'protectedSeriesId', pin.seed_series_id::text) = ${plan.restart.id})`,
        ) : undefined,
      ),
      seriesId && !plan?.priorCompleteBase
        ? and(
            series?.base ? eq(backupSnapshots.id, series.base) : sql`false`,
            eq(backupSnapshots.seedSeriesId, seriesId),
            eq(backupSnapshots.coverageKind, 'seed_checkpoint'),
            eq(backupJobs.status, 'checkpointed'),
            isNotNull(backupSnapshots.seedPromotedAt),
            isNull(backupSnapshots.seedDroppedAt),
          )
        : and(
            // An ordinary run that is not `partial`, or the promoted closing
            // backup of a series, `partial` or not.
            completeBackupSql(),
            // A later run's first checkpoint was dropped before promotion.
            // Retry from the same verified ordinary base at epoch zero.
            plan?.priorCompleteBase ? eq(backupSnapshots.id, plan.priorCompleteBase) : undefined,
            plan ? sql`${backupJobs.featureLinkId} IS NOT DISTINCT FROM ${plan.featureLinkId}` : undefined,
            plan ? sql`${backupJobs.backupMode} IS NOT DISTINCT FROM ${plan.backupMode}` : undefined,
          ),
      isNull(backupSnapshotRetirements.id),
      // #8318 §5.4: a snapshot taken before the device's current install
      // incarnation began was produced by an earlier install, so the chain
      // stops there and the first backup of the new install is a full one.
      // NULL (never reattached) adds no filter.
      deviceRow?.incarnationStartedAt
        ? gte(backupSnapshots.timestamp, deviceRow.incarnationStartedAt)
        : undefined,
    );
    const retirementJoin = and(
      eq(backupSnapshotRetirements.storageIdentity, storageIdentity),
      eq(backupSnapshotRetirements.snapshotId, backupSnapshots.snapshotId),
    );

    let candidate: { id: string; snapshotId: string; baseAttestation: BaseAttestation | null } | undefined;
    if (requireAttestedBase) {
      const [row] = await tx
        .select({
          id: backupSnapshots.id,
          snapshotId: backupSnapshots.snapshotId,
          manifestKey: backupSnapshotAttestations.manifestKey,
          manifestSha256: backupSnapshotAttestations.manifestSha256,
          manifestSize: backupSnapshotAttestations.manifestSize,
        })
        .from(backupSnapshots)
        .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
        .innerJoin(
          backupSnapshotAttestations,
          and(
            eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id),
            // Server-verified, or — on a device-local destination the server
            // cannot read — the same device's own producer_only statement
            // (the device, config and identity filters below bind it to this
            // device and destination).
            baseStatusIsLocal && !seriesId
              ? inArray(backupSnapshotAttestations.status, ['verified', 'producer_only'])
              : eq(backupSnapshotAttestations.status, 'verified'),
            // The attestation describes the run the snapshot row names.
            eq(backupSnapshotAttestations.jobId, backupSnapshots.jobId),
            eq(backupSnapshotAttestations.deviceId, params.deviceId),
            eq(backupSnapshotAttestations.storageIdentity, storageIdentity),
            eq(backupSnapshotAttestations.providerSnapshotId, backupSnapshots.snapshotId),
          ),
        )
        .leftJoin(backupSnapshotRetirements, retirementJoin)
        .where(eligible)
        .orderBy(desc(backupSnapshots.timestamp))
        .limit(1);
      candidate = row
        ? {
            id: row.id,
            snapshotId: row.snapshotId,
            baseAttestation: { manifestKey: row.manifestKey, manifestSha256: row.manifestSha256, manifestSize: row.manifestSize },
          }
        : undefined;
    } else {
      const [row] = await tx
        .select({ id: backupSnapshots.id, snapshotId: backupSnapshots.snapshotId })
        .from(backupSnapshots)
        .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
        .leftJoin(backupSnapshotRetirements, retirementJoin)
        .where(eligible)
        .orderBy(desc(backupSnapshots.timestamp))
        .limit(1);
      candidate = row ? { ...row, baseAttestation: null } : undefined;
    }

    if (series?.base && (candidate?.id !== series.base || !candidate.baseAttestation?.manifestSha256)) {
      return lostBase();
    }

    // Lock order: JOB row first (this UPDATE stamps identity/lease/tentative
    // pin unconditionally — every dispatched backup_run job gets these).
    await tx
      .update(backupJobs)
      .set({
        storageIdentity,
        publishLeaseExpiresAt,
        baseSnapshotId: candidate?.snapshotId ?? null,
        // #11027: NULL when a base was found. A diagnosed fallback fills this
        // in after commit, and a redispatch must not keep an earlier reason.
        fullBackupReason: !seriesId && !candidate && requireAttestedBase ? 'no_verified_base' : null,
      })
      .where(eq(backupJobs.id, params.jobId));

    if (!candidate) {
      if (plan) {
        const seed = await stampSeedDispatch(tx, plan, null);
        if (seed) return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null, seed };
      }
      if (seriesId) return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
      pendingFallback = requireAttestedBase ? 'diagnose_attested' : 'diagnose';
      return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
    }

    // SNAPSHOT row second, locked ALONE (see docstring for why the retirement
    // check cannot share this statement).
    const [locked] = await tx
      .select({ id: backupSnapshots.id })
      .from(backupSnapshots)
      .where(eq(backupSnapshots.id, candidate.id))
      .for('share');

    if (!locked) {
      if (seriesId) return lostBase();
      // Row already gone — a concurrent retention delete won the race.
      await tx.update(backupJobs).set({ baseSnapshotId: null, fullBackupReason: 'base_deleted_race' }).where(eq(backupJobs.id, params.jobId));
      pendingFallback = 'base_deleted_race';
      return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
    }

    const [retirement] = await tx
      .select({ id: backupSnapshotRetirements.id })
      .from(backupSnapshotRetirements)
      .where(
        and(
          eq(backupSnapshotRetirements.storageIdentity, storageIdentity),
          eq(backupSnapshotRetirements.snapshotId, candidate.snapshotId),
        ),
      )
      .limit(1);

    if (retirement) {
      if (seriesId) return lostBase();
      await tx.update(backupJobs).set({ baseSnapshotId: null, fullBackupReason: 'base_retired_race' }).where(eq(backupJobs.id, params.jobId));
      pendingFallback = 'base_retired_race';
      return { baseSnapshotId: '', publishLeaseExpiresAt, baseAttestation: null };
    }

    const seed = plan ? await stampSeedDispatch(tx, plan, candidate) : undefined;
    return {
      baseSnapshotId: candidate.snapshotId, publishLeaseExpiresAt, baseAttestation: candidate.baseAttestation,
      ...(seed ? { seed } : {}),
    };
  };
  const outcome = await db.transaction(tx => pin(tx));

  if (pendingFallback !== null) {
    const logParams = {
      jobId: params.jobId,
      deviceId: params.deviceId,
      configId: params.configId,
      storageIdentity,
    };
    if (pendingFallback !== 'diagnose' && pendingFallback !== 'diagnose_attested') {
      logFullBackupFallback(pendingFallback, logParams);
    } else {
      try {
        const probe = await readBaseCandidateProbe(params.deviceId, params.configId);
        const attested = pendingFallback === 'diagnose_attested';
        const classified = classifyMissingBaseReason(probe, {
          storageIdentity,
          mode,
          now: dispatchedAt,
          keyRoot: mintRoot.ok ? mintRoot.root : LEGACY_FLAT_ROOT,
        });
        // A snapshot that passes every mirrored filter was refused for its
        // attestation, which the probe does not see.
        const reason = attested && probe !== null && classified === 'no_prior_snapshot'
          ? 'no_verified_base'
          : classified;
        logFullBackupFallback(reason, logParams);
        // #11027: stored for the job's detail view. Same rule as the probe: a
        // failure here never fails a dispatch that already committed, and only
        // the value this dispatch stamped is replaced.
        await db
          .update(backupJobs)
          .set({ fullBackupReason: reason })
          .where(and(
            eq(backupJobs.id, params.jobId),
            attested ? eq(backupJobs.fullBackupReason, 'no_verified_base') : isNull(backupJobs.fullBackupReason),
          ));
      } catch (err) {
        // Diagnosis only — the dispatch itself already committed.
        console.warn(
          `[BackupWorker] Job ${params.jobId} (device ${params.deviceId}, config ${params.configId}) has no ` +
            `incremental base and will upload a FULL copy; diagnosing or recording the reason failed: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return outcome;
}

/**
 * The per-target helper refusal for a Hyper-V target, with its metric reason,
 * or null. A stored NULL (not reported yet) is never refused here: delivery
 * decides from the beat that carries the command.
 */
function hypervTargetHelperRefusal(
  commandType: string,
  payload: unknown,
  protocols: { backupWriteProtocolVersion: number | null; backupHypervCheckpointProtocolVersion: number | null },
): { message: string; reason: 'helper_staging_unsupported' | 'helper_checkpoint_unsupported' } | null {
  const staging = hypervStagingHelperRefusal(commandType, payload, protocols.backupWriteProtocolVersion);
  if (staging) return { message: staging, reason: 'helper_staging_unsupported' };
  const checkpoint = hypervCheckpointHelperRefusal(commandType, payload, protocols.backupHypervCheckpointProtocolVersion);
  if (checkpoint) return { message: checkpoint, reason: 'helper_checkpoint_unsupported' };
  return null;
}

/**
 * Phase 3: resolve the backup mode/targets, build every target's command
 * payload and record its dispatch expectation — all inside ONE short system
 * DB context (#1105). Nothing here calls `dispatchCommandToAgent`; that send
 * happens in Phase 4, after this context has closed.
 */
async function prepareBackupDispatchTargets(
  data: DispatchBackupJobData,
  config: typeof backupConfigs.$inferSelect,
  backupWriteProtocolVersion: number | null = null,
  backupHypervCheckpointProtocolVersion: number | null = null,
  autoSliceEnabled = AUTO_SLICE_ENABLED,
): Promise<BackupDispatchPrepare> {
  if (await isBackupJobCancelled(data.jobId)) {
    return { status: 'done', result: { dispatched: false } };
  }

  // Hold the selection lock of a first backup through the claim and the pin.
  // Also covers an agent that reconnected while its waiting row was being stamped.
  if (data.catchUpDispatch && progressiveSeedingEnabledForOrg(data.orgId)) {
    const {seedCatchUpDue} = await import('../services/backupJobCreation');
    if (!(await seedCatchUpDue(data))) return { status: 'done', result: { dispatched: false } };
  }

  // One worker takes the dispatch of a job, once, and in the transaction that
  // builds the command. A dispatch that is delivered again finds the claim and
  // stops here: building it a second time would issue a new write session,
  // which revokes the one the running backup uses, and would create a second
  // set of rows for the targets after the first. A rollback of the build
  // releases the claim with it. Nothing else takes it over, because whether the
  // command went out cannot be known then: the reaper ends such a job.
  const claimedAt = new Date();
  const [claimed] = await db
    .update(backupJobs)
    .set({
      dispatchClaimedAt: claimedAt,
      updatedAt: claimedAt,
      // #11013: a job that waited for its device. Clearing the window takes it
      // out of the reconnect sweep, and stamping started_at restarts the
      // reaper's pending clock, which would otherwise read the time since the
      // schedule.
      ...(data.catchUpDispatch ? { catchUpUntil: null, startedAt: claimedAt } : {}),
    })
    .where(and(
      dispatchJobRow(data),
      eq(backupJobs.status, 'pending'),
      isNull(backupJobs.dispatchClaimedAt),
      // Past the window the row is the reaper's to settle; a claim then could
      // send a backup the reaper is failing at the same moment.
      ...(data.catchUpDispatch ? [isNotNull(backupJobs.catchUpUntil), gt(backupJobs.catchUpUntil, claimedAt)] : []),
    ))
    .returning({ id: backupJobs.id });

  // Resolve backup mode: fan-out jobs carry their own selection (profile
  // model); legacy jobs fall back to the feature link's settings row.
  const [job] = await db
    .select({
      featureLinkId: backupJobs.featureLinkId,
      backupMode: backupJobs.backupMode,
      modeTargets: backupJobs.modeTargets,
      ...(data.capabilityWaitAttempt ? {seedOrdinal: backupJobs.seedOrdinal} : {}),
    })
    .from(backupJobs)
    .where(dispatchJobRow(data))
    .limit(1);

  // #6597: the row is invisible — almost certainly because its dispatch was
  // enqueued before the transaction that created it committed. Every creator
  // now commits first, so this is a tripwire, not a path. Refuse loudly: the
  // fallthrough below would resolve an unread job as a pathless FILE backup
  // whatever its real mode, "fail" it with a 0-row UPDATE, and leave the row
  // that commits a moment later `pending` for the stale reaper with a message
  // that points nowhere near the cause.
  if (!job) {
    const message =
      `[BackupWorker] Backup job ${data.jobId} (device ${data.deviceId}) is not visible to the dispatch worker — ` +
      'refusing to dispatch it. Its dispatch was most likely enqueued before the transaction that created ' +
      'the row committed (#6597); if the row does commit, the stale-job reaper will fail it.';
    console.error(message);
    captureException(new Error(message), undefined, {
      backup_dispatch_issue: 'job-row-not-visible',
    });
    return { status: 'done', result: { dispatched: false } };
  }
  if (!claimed) {
    console.warn(`[BackupWorker] Not dispatching backup job ${data.jobId} (device ${data.deviceId}): it was dispatched already or is no longer waiting`);
    return { status: 'done', result: { dispatched: false } };
  }

  // A retry after the pre-relay check still owns its stamp, even when a
  // later run has no series yet. Don't rebuild it as an ordinary command.
  if (job.seedOrdinal != null) {
    const decision = await checkSeedDelivery(data.jobId, data.deviceId);
    if (decision && decision !== 'ordinary') return { status: 'done', result: { dispatched: false } };
  }

  let backupMode = 'file';
  let modeTargets: Record<string, unknown> = {};

  if (job.backupMode) {
    backupMode = job.backupMode;
    modeTargets = (job.modeTargets as Record<string, unknown>) ?? {};
  } else if (job.featureLinkId) {
    const [settings] = await db
      .select({
        backupMode: configPolicyBackupSettings.backupMode,
        targets: configPolicyBackupSettings.targets,
        // #6001: the legacy top-level column. The Backup tab writes the custom
        // selection's folder list to BOTH `paths` and `targets.paths`, but only
        // `targets` was ever read at dispatch — so a settings row written by an
        // older UI/API build, or by an API caller that sends only the
        // documented top-level `paths` field, dispatched an empty list.
        legacyPaths: configPolicyBackupSettings.paths,
      })
      .from(configPolicyBackupSettings)
      .where(eq(configPolicyBackupSettings.featureLinkId, job.featureLinkId))
      .limit(1);

    if (settings) {
      backupMode = settings.backupMode;
      modeTargets = (settings.targets as Record<string, unknown>) ?? {};
      // Fall back ONLY when `targets` carries no usable file paths, and only
      // for file mode — `targets` stays authoritative wherever it is populated,
      // so this can never override a deliberate narrowing of the selection.
      if (backupMode === 'file' && normalizeBackupPaths(modeTargets.paths).length === 0) {
        const legacyPaths = normalizeBackupPaths(settings.legacyPaths);
        if (legacyPaths.length > 0) {
          modeTargets = { ...modeTargets, paths: legacyPaths };
        }
      }
    }
  }

  // Resolve targets into typed commands based on backup mode. A thrown error
  // (e.g. an unsupported whole-machine device OS) means resolution refused
  // outright rather than yielding zero targets — mark the job failed with
  // that specific reason instead of falling through to the generic
  // "no targets resolved" message below.
  let targets: BackupTarget[];
  try {
    targets = await resolveBackupTargets(backupMode, modeTargets, data.deviceId, data.orgId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[BackupWorker] Backup target resolution refused for job ${data.jobId} (mode=${backupMode}, device=${data.deviceId}): ${message}`);
    await markDispatchJobFailed(data, message);
    return { status: 'done', result: { dispatched: false } };
  }

  if (await isBackupJobCancelled(data.jobId)) {
    return { status: 'done', result: { dispatched: false } };
  }

  if (targets.length === 0) {
    console.warn(`[BackupWorker] No backup targets resolved for job ${data.jobId} (mode=${backupMode}, device=${data.deviceId}) — marking job failed`);
    await db
      .update(backupJobs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        updatedAt: new Date(),
        errorLog: `No backup targets resolved (mode=${backupMode}). Ensure discovery has been run for this device.`,
      })
      .where(and(dispatchJobRow(data), inArray(backupJobs.status, ['pending', 'running'])));
    return { status: 'done', result: { dispatched: false } };
  }

  // D20b item A: this destination-payload shape (provider + providerConfig +
  // storageEncryption, with the encryption-plan logic applied) is the
  // reference builder the on-demand mssql/hyperv backup routes now reuse via
  // resolveBackupWriteCommandDestination (apps/api/src/services/
  // backupProviderConfig.ts) so a manual mssql_backup/hyperv_backup carries
  // the same fields a profile-scheduled one does.
  const destinationResult = buildBackupWriteCommandDestination(config);
  if (!destinationResult.ok) {
    await markDispatchJobFailed(data, destinationResult.message);
    return { status: 'done', result: { dispatched: false } };
  }
  const { destination } = destinationResult;

  const prepared: PreparedBackupTarget[] = [];
  const preFailedTargets: string[] = [];
  let parentFailureDetail: string | null = null;
  // #4137: every child row this loop has already committed. A cancellation
  // detected at ANY later point must settle all of them — before this, a
  // cancel landing at the top of iteration `i` cancelled nothing and left
  // every child from iterations 1..i-1 stranded at status='running' (the
  // cancel route only ever touches the parent id, and nothing else sweeps
  // children — there is no parent linkage column to sweep by).
  const createdChildJobIds: string[] = [];
  const cancelCreatedChildren = async (): Promise<void> => {
    for (const childJobId of createdChildJobIds) {
      await markBackupJobCancelled(childJobId, 'Cancelled before dispatch');
    }
  };

  for (let i = 0; i < targets.length; i++) {
    if (await isBackupJobCancelled(data.jobId)) {
      await cancelCreatedChildren();
      return { status: 'done', result: { dispatched: false } };
    }

    const target = targets[i]!;

    // First target reuses the original jobId; additional targets get their own DB row
    let commandJobId = data.jobId;
    if (i > 0) {
      const [newJob] = await db
        .insert(backupJobs)
        .values({
          orgId: data.orgId,
          configId: data.configId,
          featureLinkId: job.featureLinkId ?? null,
          deviceId: data.deviceId,
          dispatchClaimedAt: claimedAt,
          status: 'running',
          type: 'scheduled',
          startedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      if (!newJob?.id) {
        console.error(`[BackupWorker] Failed to create child job for target ${i} (${target.commandType}), skipping`);
        preFailedTargets.push(`${target.commandType} (job creation failed)`);
        continue;
      }
      commandJobId = newJob.id;
      createdChildJobIds.push(commandJobId);

      if (await isBackupJobCancelled(data.jobId)) {
        await cancelCreatedChildren();
        return { status: 'done', result: { dispatched: false } };
      }
    }

    // A policy Hyper-V staging location needs a helper that honours it
    // (#13125 W03): otherwise it would stage on the system drive. The
    // checkpoint method needs a helper reporting the checkpoint capability
    // (#13125 W05a). Refused like a target that cannot be brokered: its row
    // fails, nothing is sent.
    const helperRefusal = hypervTargetHelperRefusal(target.commandType, target.payload, {
      backupWriteProtocolVersion,
      backupHypervCheckpointProtocolVersion,
    });
    if (helperRefusal) {
      if (commandJobId === data.jobId) {
        parentFailureDetail = helperRefusal.message;
      } else {
        await db
          .update(backupJobs)
          .set({ status: 'failed', completedAt: new Date(), updatedAt: new Date(), errorLog: helperRefusal.message })
          .where(eq(backupJobs.id, commandJobId));
      }
      recordBackupWriteDispatch(target.commandType, 'refused', helperRefusal.reason);
      preFailedTargets.push(`${target.commandType} (${helperRefusal.reason})`);
      continue;
    }

    const pin = () => stampDispatchPinAndIdentity({
      dispatch: { orgId: data.orgId, payload: target.payload },
      deviceId: data.deviceId,
      configId: data.configId,
      jobId: commandJobId,
      mode: dispatchedBackupType(target),
      provider: destination.provider,
      providerConfig: destination.providerConfig,
    }, autoSliceEnabled);

    let dispatchPin: Awaited<ReturnType<typeof pin>>;
    try {
      dispatchPin = target.commandType === 'backup_run' ? await dbModule.withDbTransactionIfHeld(pin) : await pin();
    } catch (error) {
      // The selection may have been paused, backed off or passed its
      // window while the job waited in the queue. Let the monitor retry.
      if (error instanceof SeedGateChanged ||
          (error instanceof Error && ['seed_not_due', 'seed_window_closed'].includes(error.message))) {
        if (error instanceof SeedGateChanged) {
          await db.update(backupSeedSeries).set({
            hold: error.reason === 'seeding_disabled' ? 'paused' : 'helper_downgraded',
            holdReason: error.reason, updatedAt: new Date(),
          }).where(and(eq(backupSeedSeries.id, error.seriesId), eq(backupSeedSeries.deviceId, data.deviceId),
            eq(backupSeedSeries.orgId, data.orgId), isNull(backupSeedSeries.closedAt), isNull(backupSeedSeries.hold)));
        }
        await db.update(backupJobs).set({
          status: 'cancelled', errorLog: error.message, completedAt: new Date(), updatedAt: new Date(),
        }).where(and(dispatchJobRow({...data, jobId: commandJobId}), inArray(backupJobs.status, ['pending', 'running'])));
        return { status: 'done', result: { dispatched: false } };
      }
      if (!(error instanceof Error) || error.message !== 'base_unavailable') throw error;
      // The savepoint has rolled back any tentative base. Settle this job
      // before moving on so a later target's failure cannot strand it.
      await db.update(backupJobs)
        .set({ status: 'failed', errorLog: 'base_unavailable', errorCount: 1, completedAt: new Date(), updatedAt: new Date() })
        .where(and(dispatchJobRow({ ...data, jobId: commandJobId }), inArray(backupJobs.status, ['pending', 'running'])));
      if (commandJobId === data.jobId) parentFailureDetail = 'base_unavailable';
      preFailedTargets.push(`${target.commandType} (base_unavailable)`);
      continue;
    }

    // The storage destination itself goes into a payload only when it is a
    // local path. For S3 it is used here, in memory, for identity stamping
    // and for issuing the write session — never sent.
    const targetPayload: Record<string, unknown> = {
      jobId: commandJobId,
      configId: data.configId,
      provider: destination.provider,
      ...(destination.provider === 'local' ? { providerConfig: destination.providerConfig } : {}),
      storageEncryption: destination.storageEncryption,
      ...target.payload,
      // Payload fields stay file/system_image-only (spec §3.1) even though
      // storage_identity and the lease are stamped for every target above. Spread
      // LAST (review fix) so the server-owned dedupe-base pin/lease can
      // never be silently shadowed by a same-named key in target.payload
      // (resolveBackupTargets's file/system_image branches don't produce
      // one today, but nothing enforces that going forward).
      ...(target.commandType === 'backup_run'
        ? {
            baseSnapshotId: dispatchPin.baseSnapshotId,
            ...(dispatchPin.seed ? { seed: dispatchPin.seed } : {}),
            publishLeaseExpiresAt: dispatchPin.publishLeaseExpiresAt!.toISOString(),
            // Only for a verified base pinned for a capable helper, which
            // checks the downloaded base manifest against it.
            ...(dispatchPin.baseAttestation ? { baseAttestation: dispatchPin.baseAttestation } : {}),
          }
        : {}),
    };
    // A backup to S3 storage carries a write-scoped storage session
    // (server-issued snapshot id, base manifest from the dispatch pin only);
    // a target for which none can be issued is refused, never sent the
    // destination instead.
    const delivery = await brokerWorkerBackupPayload({
      orgId: data.orgId,
      jobId: commandJobId,
      deviceId: data.deviceId,
      configId: data.configId,
      commandType: target.commandType,
      provider: destination.provider,
      providerConfig: destination.providerConfig,
      payload: targetPayload,
      baseSnapshotId: target.commandType === 'backup_run' ? dispatchPin.baseSnapshotId : null,
    });
    if (delivery.mode === 'retry') throw new TransientWriteSessionError();
    if (delivery.mode === 'held' || delivery.mode === 'refused') {
      // Nothing is sent for this target, and its row is failed rather than
      // left in flight: either the device's helper report was withdrawn (a
      // re-enrollment) after the Phase 1 check, or a write session could not
      // be issued — the storage destination is never sent instead.
      const detail = delivery.mode === 'held' ? BACKUP_HELPER_UNREPORTED_MESSAGE : delivery.message;
      if (commandJobId === data.jobId) {
        parentFailureDetail = detail;
      } else {
        await db
          .update(backupJobs)
          .set({ status: 'failed', completedAt: new Date(), updatedAt: new Date(), errorLog: detail })
          .where(eq(backupJobs.id, commandJobId));
      }
      recordBackupWriteDispatch(target.commandType, 'refused', delivery.reason);
      preFailedTargets.push(delivery.mode === 'held'
        ? `${target.commandType} (device has not reported its backup helper)`
        : `${target.commandType} (${delivery.reason})`);
      continue;
    }

    const command: AgentCommand = {
      id: commandJobId,
      type: target.commandType,
      payload: delivery.payload,
    };

    // Only for an API process of the version before backup_jobs.received_result,
    // which takes a result only with this key: such a process can hold the
    // device's socket while this one dispatches. Nothing reads it since; the
    // job row itself says that the job was sent (services/backupReceivedResult.ts).
    await recordDispatchedExpectation('backup', data.deviceId, commandJobId);

    prepared.push({
      commandJobId,
      command,
      commandType: target.commandType,
      writeDelivery: { mode: delivery.mode, reason: delivery.reason },
    });
  }

  return { status: 'ok', prepared, preFailedTargets, parentFailureDetail, backupMode, targetCount: targets.length };
}

/** Only for a dispatch that provably sent nothing. */
async function releaseDispatchClaim(data: DispatchBackupJobData): Promise<void> {
  await db
    .update(backupJobs)
    .set({ dispatchClaimedAt: null })
    .where(and(dispatchJobRow(data), eq(backupJobs.status, 'pending')));
}

/**
 * Per-target delivery state across Phase 4 (#4137).
 *
 * The distinction that matters is `attempting` vs `not-attempted`: a target
 * whose `dispatchCommandToAgent` call THREW may or may not have reached the
 * agent, so its row must be left in-flight for a genuine result to land on
 * (`applyBackupCommandResultToJob` only accepts a pending/running row). Only
 * rows we know were never delivered may be settled to a terminal status.
 */
type TargetSendState = 'not-attempted' | 'attempting' | 'sent' | 'failed';

/**
 * Settle the rows for targets that provably never reached the agent, after an
 * exception aborted Phase 4/5 (#4137).
 *
 * With `attempts: 1` there is no retry to clean these up on a second pass, so
 * without this they would sit at status='running' (children) or 'pending'
 * (parent) until the stale reaper's timeout. Deliberately does NOT touch:
 *  - `sent` targets — a real agent result is still coming;
 *  - `attempting` targets — delivery is ambiguous, same reason;
 *  - rows already cancelled/terminal — the status guard excludes them.
 *
 * Best-effort: a failure here must not mask the original error, which the
 * caller rethrows so the worker's `failed` listener reports it to Sentry.
 */
async function settleUndeliveredDispatchTargets(
  data: DispatchBackupJobData,
  prepared: PreparedBackupTarget[],
  sendState: Map<string, TargetSendState>,
  cause: unknown,
): Promise<void> {
  const undelivered = prepared.filter((target) => {
    const state = sendState.get(target.commandJobId);
    return state === 'not-attempted' || state === 'failed';
  });
  if (undelivered.length === 0) return;

  console.error(`[BackupWorker] Dispatch stopped before all targets were sent for backup ${data.jobId}.`, cause);
  const reason = backupEnqueue.backupDispatchErrorCode(cause);
  try {
    await runWithSystemDbAccess(async () => {
      for (const target of undelivered) {
        await db
          .update(backupJobs)
          .set({
            status: 'failed',
            completedAt: new Date(),
            updatedAt: new Date(),
            errorLog: `Breeze stopped before sending this backup to the agent (${reason}). Retry this backup.`,
          })
          .where(and(
            eq(backupJobs.id, target.commandJobId),
            inArray(backupJobs.status, ['pending', 'running'])
          ));
      }
    });
  } catch (settleError) {
    console.error(
      `[BackupWorker] Failed to settle ${undelivered.length} undelivered dispatch row(s) for job ${data.jobId}:`,
      settleError,
    );
    // With `attempts: 1` this IS the only proactive cleanup for provably-unsent
    // rows; if it fails they silently wait on the stale reaper instead, so the
    // failure needs to be visible rather than log-only.
    captureException(settleError, undefined, {
      backup_dispatch_issue: 'undelivered-settle-failed',
    });
  }
}

async function processDispatchBackup(
  initialData: DispatchBackupJobData,
  opts: { redelivered?: boolean } = {},
): Promise<{ dispatched: boolean }> {
  let data = initialData;
  // #4137 — refuse a re-delivery outright. Phase 3 below INSERTs a fresh
  // `backup_jobs` child row per extra target and commits it before the Phase-4
  // sends, so re-running it duplicates the child set (stranding the previous
  // one at 'running' forever) and re-sends commands the agent may already be
  // executing. At-most-once is the right trade for a backup: the scheduler
  // creates a fresh job next tick and the stale reaper settles this one, which
  // is strictly better than a corrupted job ledger.
  if (opts.redelivered) {
    const message =
      `[BackupWorker] Refusing to re-dispatch backup job ${data.jobId} (device ${data.deviceId}): ` +
      'this execution is a BullMQ re-delivery and the dispatch is not idempotent (#4137). ' +
      'Leaving the existing job row(s) for the stale-job reaper.';
    console.warn(message);
    // `backup_dispatch_issue` is the only field that survives the Sentry
    // scrubber — it deletes message/logentry/extra, rewrites the exception
    // value to '[redacted]' and drops every tag outside ALLOWED_TAG_NAMES
    // (services/sentry.ts). The ids stay in the console line above.
    captureException(new Error(message), undefined, {
      backup_dispatch_issue: 'redelivery-refused',
    });
    return { dispatched: false };
  }

  // Phase 1 — cancellation guard, config load, agent lookup: ONE short system
  // DB context, then it CLOSES.
  const precheck = await runWithSystemDbAccess(() => loadBackupDispatchPrecheck(data));
  if (precheck.status === 'done') return precheck.result;
  const { config, agentId } = precheck;

  // Phase 2 — connectivity check with NO DB context open (#1105).
  if (!(await isAgentConnectedAnywhere(agentId))) {
    const waiting = await runWithSystemDbAccess(() => deferUntilAgentConnectsOrFail(data));
    if (!waiting) return { dispatched: false };
    // #11013: an agent that connected before the row was stamped had a sweep
    // that found nothing to run, and no later connect is coming. Checking again
    // AFTER the stamp means every connect is seen by this check or by the sweep.
    if (!(await isAgentConnectedAnywhere(agentId))) return { dispatched: false };
    data = { ...data, catchUpDispatch: true };
  }

  // Unknown is not "older helper": wait for the device's first report
  // instead of building a payload for a helper it may not have. Redis I/O,
  // so also with no DB context open. A job that waited for its device is
  // retried by the check-schedules sweep instead: a queued wait alongside that
  // sweep could dispatch it twice.
  if (precheck.helperProtocolsUnreported) {
    if (data.catchUpDispatch) {
      console.log(`[BackupWorker] Job ${data.jobId} waits for device ${data.deviceId} to report its backup helper; the catch-up sweep tries again`);
      return { dispatched: false };
    }
    return holdForHelperReport(data);
  }

  // Phase 3 — resolve targets, build every command payload and record its
  // dispatch expectation: another short system DB context, then it CLOSES
  // before any target is actually sent.
  let prepare: BackupDispatchPrepare;
  try {
    prepare = await runWithSystemDbAccess(() =>
      prepareBackupDispatchTargets(
        data,
        config,
        precheck.backupWriteProtocolVersion,
        precheck.backupHypervCheckpointProtocolVersion,
      ));
  } catch (err) {
    if (isCommandDeliveryDeferral(err)) return holdForHelperReport(data);
    if (!(err instanceof TransientWriteSessionError)) throw err;
    // Nothing was committed and nothing was sent: try the dispatch again.
    if (data.catchUpDispatch) return { dispatched: false }; // the rollback left it waiting
    return holdForHelperReport(data, {
      message: backupWriteRefusalMessage('mint_failed'),
      log: 'could not be issued a write session in time',
    });
  }
  if (prepare.status === 'done') return prepare.result;
  const { prepared, preFailedTargets, backupMode, targetCount, parentFailureDetail: preparedParentFailure } = prepare;

  // Phase 4 — the actual WS/relay sends, NO DB context open. Each
  // dispatchCommandToAgent call may poll for a relay ack for up to
  // RELAY_DELIVERY_DEADLINE_MS; holding a transaction across `targetCount` of
  // these is exactly the #1105 hold this split removes.
  let sentCount = 0;
  const failedTargets: string[] = [...preFailedTargets];
  let lastNonOfflineOutcomeStatus: string | null = null;
  const failedChildJobs: Array<{ commandJobId: string; detail: string }> = [];
  // #4137: per-target delivery state, so an exception mid-Phase-4 can settle
  // exactly the rows that provably never went out (see
  // settleUndeliveredDispatchTargets) and Phase 5 can settle the PARENT row on
  // its own target's outcome rather than the aggregate send count.
  const sendState = new Map<string, TargetSendState>(
    prepared.map((target) => [target.commandJobId, 'not-attempted' as TargetSendState])
  );
  let parentFailureDetail: string | null = preparedParentFailure;
  let dispatchRefusal: string | null = null;
  // Set when ownership changed AFTER at least one target was sent: the sent
  // targets are stopped on the helper and every row settles as failed.
  let sentWorkRevoked = false;

  const failUnattemptedTargets = (refusal: string): void => {
    for (const pending of prepared) {
      if (sendState.get(pending.commandJobId) !== 'not-attempted') continue;
      sendState.set(pending.commandJobId, 'failed');
      failedTargets.push(`${pending.commandType} (${refusal})`);
      if (pending.commandJobId === data.jobId) {
        parentFailureDetail = refusal;
      } else {
        failedChildJobs.push({ commandJobId: pending.commandJobId, detail: refusal });
      }
    }
  };

  try {
    for (const target of prepared) {
      // Re-read after payload preparation and between sends: enqueue-time
      // ownership cannot authorize a backup on a device moved to another org,
      // and a config edited since the job was enqueued no longer describes
      // what this send would run. Keep the relay acknowledgement wait outside
      // the short DB context. A device parked in a holding org is refused here
      // as well.
      const refusal = await runWithSystemDbAccess(
        () => readBackupDispatchRefusal(data, { checkConfigGeneration: true }),
      );
      if (refusal !== null) {
        dispatchRefusal = refusal;
        failUnattemptedTargets(refusal);
        break;
      }

      // Worker backup_run goes straight to the relay, bypassing the queued
      // command refresher. Recheck the capability after preparation here too.
      if (target.commandType === 'backup_run' && target.command.payload.seed) {
        let reason;
        try {
          reason = await checkSeedDelivery(target.commandJobId, data.deviceId);
        } catch (error) {
          // File backups have a single target and nothing has been sent.
          if (!isCommandDeliveryDeferral(error)) throw error;
          // So the claim of Phase 3 is given back before the dispatch is queued again.
          await runWithSystemDbAccess(() => releaseDispatchClaim(data));
          // Phase 3 already claimed any catch-up window.
          return holdForHelperReport({...data, catchUpDispatch: undefined});
        }
        if (reason === 'ordinary') {
          delete target.command.payload.seed;
        } else if (reason) {
          sendState.set(target.commandJobId, 'failed');
          dispatchRefusal = reason;
          failedTargets.push(`${target.commandType} (${reason})`);
          if (target.commandJobId === data.jobId) parentFailureDetail = reason;
          continue;
        }
      }

      // Set BEFORE the await: if the send throws, delivery is ambiguous and
      // this row must be left in-flight rather than settled as never-sent.
      sendState.set(target.commandJobId, 'attempting');
      const outcome = await dispatchCommandToAgent(agentId, target.command);
      if (outcome.status === 'sent') {
        sendState.set(target.commandJobId, 'sent');
        sentCount++;
        // A target carries either a write session or a local path (not a
        // credential); nothing else is ever prepared.
        recordBackupWriteDispatch(
          target.commandType,
          target.writeDelivery.mode,
          target.writeDelivery.mode === 'brokered' ? 'ok' : 'no_credential',
        );

        // The pre-send re-read cannot hold a lock across the send (the relay
        // acknowledgement wait must not pin a pooled connection), so a move
        // can land between that read and the send itself. Read ownership
        // again now that the command is out: if the device left the job's
        // organization meanwhile, the sent work is stopped on the helper and
        // the job fails instead of running under the old organization.
        const movedDuringSend = await runWithSystemDbAccess(
          () => readBackupDispatchRefusal(data, { checkConfigGeneration: false }),
        );
        if (movedDuringSend !== null) {
          dispatchRefusal = movedDuringSend;
          sentWorkRevoked = true;
          failUnattemptedTargets(movedDuringSend);
          break;
        }
        continue;
      }

      sendState.set(target.commandJobId, 'failed');
      const detail = outcome.status === 'offline'
        ? `Failed to send ${target.commandType} command to agent`
        : `Failed to send ${target.commandType} command to agent (dispatch outcome ${outcome.status})`;
      console.warn(`[BackupWorker] ${detail} for job ${target.commandJobId}`);
      failedTargets.push(target.commandType);
      if (outcome.status !== 'offline') {
        lastNonOfflineOutcomeStatus = outcome.status;
      }
      if (target.commandJobId !== data.jobId) {
        failedChildJobs.push({ commandJobId: target.commandJobId, detail });
      } else {
        parentFailureDetail = detail;
      }
    }

    // Work that went out before the device left the job's organization is
    // stopped on the helper, each target by its own job id. The stop is a
    // durable device_commands row the device picks up on its next claim: this
    // worker may run on an instance that holds no agent sockets, so it never
    // goes through the socket-local queue (commandQueue.ts).
    if (sentWorkRevoked) {
      const revokeDetail = dispatchRefusal ?? 'device_org_changed';
      for (const target of prepared) {
        if (sendState.get(target.commandJobId) !== 'sent') continue;
        try {
          await runWithSystemDbAccess(() => db.transaction((tx) => insertQueuedCommandInTransaction(tx, {
            id: randomUUID(),
            deviceId: data.deviceId,
            type: CommandTypes.BACKUP_STOP,
            // jobId targets one workload on a queue-capable helper; older
            // helpers ignore it and stop every backup on the device.
            payload: { reason: 'cancelled', jobId: target.commandJobId },
            createdBy: null,
          })));
        } catch (err) {
          console.warn(`[BackupWorker] Failed to queue backup_stop for job ${target.commandJobId}:`, err);
        }
        if (target.commandJobId !== data.jobId) {
          failedChildJobs.push({ commandJobId: target.commandJobId, detail: revokeDetail });
        }
      }
    }

    // Phase 5 — settle per-target failure rows and the final job status: one
    // more short system DB context.
    return await runWithSystemDbAccess(async () => {
      // Failed-send child rows settle UNCONDITIONALLY, before the cancel check —
      // a cancel racing the sends must not strand them at status 'running' (the
      // cancel route only touches the parent id, nothing else sweeps children).
      for (const failure of failedChildJobs) {
        await db
          .update(backupJobs)
          .set({ status: 'failed', completedAt: new Date(), updatedAt: new Date(), errorLog: failure.detail, seedResult: clearBackupWriterPhase() })
          .where(eq(backupJobs.id, failure.commandJobId));
      }

      if (await isBackupJobCancelled(data.jobId)) {
        return { dispatched: false };
      }

      if (sentCount === 0 || sentWorkRevoked) {
        await markDispatchJobFailed(
          data,
          dispatchRefusal
            ?? preparedParentFailure
            ?? (lastNonOfflineOutcomeStatus
              ? `Failed to send command to agent (dispatch outcome ${lastNonOfflineOutcomeStatus})`
              : 'Failed to send command to agent'),
        );
        return { dispatched: false };
      }

      // #4137: the parent row carries the FIRST target's command, so its status
      // must follow that target's own outcome — not the aggregate `sentCount`.
      // A multi-target run whose first target failed while a child succeeded
      // used to flip the parent to 'running' anyway, leaving it in-flight until
      // the stale reaper's 24h running timeout for a command no agent ever got.
      if (sendState.get(data.jobId) !== 'sent') {
        console.warn(
          `[BackupWorker] Parent target of job ${data.jobId} was not sent (${sentCount}/${targetCount} other target(s) dispatched) — failing the parent row`
        );
        await markDispatchJobFailed(
          data,
          parentFailureDetail ?? 'Failed to send command to agent',
        );
        return { dispatched: true };
      }

      if (failedTargets.length > 0) {
        console.warn(
          `[BackupWorker] Partial dispatch for job ${data.jobId}: ${sentCount}/${targetCount} sent, failed targets: ${failedTargets.join(', ')}`
        );
        await db
          .update(backupJobs)
          .set({ errorLog: `Partial dispatch: ${failedTargets.length} target(s) failed to send (${failedTargets.join(', ')})`, updatedAt: new Date() })
          .where(dispatchJobRow(data));
      }

      await db
        .update(backupJobs)
        .set({
          status: 'running',
          startedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          dispatchJobRow(data),
          inArray(backupJobs.status, ['pending', 'running']),
          // Helper admission/start can race this post-send write. Its lifecycle
          // signal wins; never promote queued work or reset execution start.
          // Every helper lifecycle signal stamps last_keepalive_at (#2798).
          isNull(backupJobs.lastKeepaliveAt)
        ));

      console.log(
        `[BackupWorker] Dispatched ${sentCount}/${targetCount} ${backupMode} command(s) to agent ${agentId} for job ${data.jobId}`
      );
      return { dispatched: true };
    });
  } catch (error) {
    // #4137: with `attempts: 1` there is no second pass to tidy up, so settle
    // the rows this run provably never delivered before the error propagates.
    // Rethrown so the worker's `failed` listener still reports it to Sentry —
    // swallowing it would record the job as a BullMQ success.
    await settleUndeliveredDispatchTargets(data, prepared, sendState, error);
    throw error;
  }
}

// ── process-results ───────────────────────────────────────────────────────────

/**
 * Records the result that a job row holds. A try that fails is logged and left
 * to the next one (jobs/backupResultSweep.ts). The last one throws, so that a
 * result that cannot be recorded is reported once, with its error: the tries of
 * the queue entry itself are for a worker of the previous version.
 */
async function recordStoredResult(jobId: string, entry?: Pick<Job, 'discard'>): Promise<{ processed: boolean }> {
  const stored = await runWithSystemDbAccess(() => readReceivedResult(jobId));
  if (!stored) return { processed: false };
  try {
    const data = backupQueueJobDataSchema.parse({
      type: 'process-results', jobId, orgId: stored.orgId, deviceId: stored.deviceId, result: JSON.parse(stored.result),
      // Only the first result of a job that was sent is ever stored.
      dispatchExpectationVerified: true,
    }) as ProcessResultsJobData;
    return await runWithSystemDbAccess(() => processResults(data));
  } catch (error) {
    if (stored.tries >= RECEIVED_RESULT_MAX_TRIES) {
      entry?.discard();
      throw error;
    }
    console.error(`[BackupWorker] The result of job ${jobId} could not be recorded (try ${stored.tries} of ${RECEIVED_RESULT_MAX_TRIES}); it stays stored:`, error);
    return { processed: false };
  }
}

async function processResults(
  data: ProcessResultsJobData
): Promise<{ processed: boolean }> {
  // The queue can hold the same result twice, and the sweep offers it again.
  if (await receivedResultWasRecorded(data.jobId)) return { processed: false };
  const resultStatus = data.result.status;
  const parsed = backupCommandResultSchema.safeParse(data.result);
  if (!parsed.success) {
    await markBackupJobFailedIfInFlight(
      data.jobId,
      `Malformed backup result payload: ${describeZodIssues(parsed.error)}`,
    );
    await clearReceivedResult(data.jobId);
    return { processed: false };
  }

  const result = parsed.data;
  await applyBackupCommandResultToJob({
    jobId: data.jobId,
    orgId: data.orgId,
    deviceId: data.deviceId,
    resultStatus,
    // NB: NOT `result.status` — backupCommandResultSchema parsed `data.result`,
    // whose `status` is the OUTER command status. The agent's own terminal
    // status rides the distinct `agentStatus` key (see backupProcessResultSchema).
    agentStatus: data.result.agentStatus,
    result: {
      ...result,
      error: data.result.error,
    },
    // Carried from the WS handler, which took the first result of a job that
    // was sent; a queue item without it never records a snapshot attestation.
    dispatchExpectationVerified: data.dispatchExpectationVerified === true,
  });
  // In this transaction: a result that could not be recorded stays stored.
  await clearReceivedResult(data.jobId);

  console.log(
    // Include the agent's own status: `resultStatus` is only ever
    // completed/failed, so without this a `partial` run is invisible in the
    // API logs even though the DB row records it (#3000).
    `[BackupWorker] Job ${data.jobId} result processed: ${resultStatus}` +
    (data.result.agentStatus ? ` (agent: ${data.result.agentStatus})` : '')
  );
  return { processed: true };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Why a prepared backup must not be (or must no longer be) dispatched: the
 * device left the job's organization, was parked in a holding org, or — when
 * asked — its config was edited since the job was enqueued. Null when it may
 * proceed. A refusal is logged and audited here. The caller opens the short
 * system DB context this runs in.
 */
async function readBackupDispatchRefusal(
  data: DispatchBackupJobData,
  options: { checkConfigGeneration: boolean },
): Promise<string | null> {
  const [device] = await db.select({ orgId: devices.orgId }).from(devices)
    .where(eq(devices.id, data.deviceId)).limit(1);
  let reason: string | null = device?.orgId !== data.orgId
    ? 'device_org_changed'
    : (await isParkedDevice(db, data.deviceId)) ? PARKED_DEVICE_CANCEL_REASON : null;

  if (reason === null && options.checkConfigGeneration && data.configGeneration !== undefined) {
    const [config] = await db.select({ approvalGeneration: backupConfigs.approvalGeneration })
      .from(backupConfigs)
      .where(eq(backupConfigs.id, data.configId))
      .limit(1);
    if (config?.approvalGeneration !== data.configGeneration) reason = 'backup_config_changed';
  }
  if (reason === null) return null;

  logBackupDispatchRefusal(data, reason);
  return reason;
}

/** Fail the job and record why its dispatch was refused. */
async function refuseBackupDispatch(data: DispatchBackupJobData, reason: string): Promise<void> {
  logBackupDispatchRefusal(data, reason);
  await failWaitingDispatch(data, reason);
}

function logBackupDispatchRefusal(data: DispatchBackupJobData, reason: string): void {
  console.warn(`[BackupWorker] Refusing backup dispatch: ${reason}`, {
    jobId: data.jobId, deviceId: data.deviceId, orgId: data.orgId,
  });
  createAuditLogAsync({
    orgId: data.orgId,
    actorType: 'system',
    actorId: '00000000-0000-0000-0000-000000000000',
    action: 'backup.dispatch.denied',
    resourceType: 'backup_job',
    resourceId: data.jobId,
    result: 'failure',
    details: { deviceId: data.deviceId, reason },
  });
}

/** For a job that this process could not queue: only while it still waits and no worker has taken it. */
async function failUnqueuedJob(jobId: string, error: string): Promise<void> {
  await db
    .update(backupJobs)
    .set({ status: 'failed', completedAt: new Date(), errorLog: error, updatedAt: new Date() })
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.status, 'pending'), isNull(backupJobs.dispatchClaimedAt)));
}

/**
 * The backup_jobs row a dispatch job describes: its id AND the organization,
 * device and configuration the queued job names. Writes made on behalf of a
 * dispatch job address the row this way, so a job naming another tenant's or
 * another device's row by id changes nothing.
 */
function dispatchJobRow(data: Pick<DispatchBackupJobData, 'jobId' | 'orgId' | 'deviceId' | 'configId'>) {
  return and(
    eq(backupJobs.id, data.jobId),
    eq(backupJobs.orgId, data.orgId),
    eq(backupJobs.deviceId, data.deviceId),
    eq(backupJobs.configId, data.configId),
  )!;
}

/** That row, while no worker has taken its dispatch (prepareBackupDispatchTargets). */
const waitingDispatchRow = (data: Parameters<typeof dispatchJobRow>[0]) =>
  and(dispatchJobRow(data), eq(backupJobs.status, 'pending'), isNull(backupJobs.dispatchClaimedAt))!;

/**
 * Fails the job of a dispatch that has not taken it yet. A job that
 * another dispatch took in the meantime keeps its state.
 */
async function failWaitingDispatch(data: Parameters<typeof dispatchJobRow>[0], error: string): Promise<void> {
  await failDispatchRow(waitingDispatchRow(data), error);
}

/** Fails the job for the dispatch that took it: only the row the job describes, only while pending or running. */
async function markDispatchJobFailed(data: Parameters<typeof dispatchJobRow>[0], error: string): Promise<void> {
  await failDispatchRow(and(dispatchJobRow(data), inArray(backupJobs.status, ['pending', 'running']))!, error);
}

async function failDispatchRow(row: SQL, error: string): Promise<void> {
  await db
    .update(backupJobs)
    .set({ status: 'failed', completedAt: new Date(), errorLog: error, updatedAt: new Date(), seedResult: clearBackupWriterPhase() })
    .where(row);
}

async function markBackupJobCancelled(jobId: string, error: string): Promise<void> {
  await db
    .update(backupJobs)
    .set({
      status: 'cancelled',
      completedAt: new Date(),
      updatedAt: new Date(),
      errorLog: error,
    })
    .where(and(
      eq(backupJobs.id, jobId),
      inArray(backupJobs.status, ['pending', 'running'])
    ));
}

async function isBackupJobStillPending(jobId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: backupJobs.status })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);

  return row?.status === 'pending';
}

async function isBackupJobCancelled(jobId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: backupJobs.status })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);

  return row?.status === 'cancelled';
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

let backupWorkerInstance: Worker<BackupQueueJobData> | null = null;

export async function initializeBackupWorker(): Promise<void> {
  try {
    backupWorkerInstance = createBackupWorker();
    attachWorkerObservability(backupWorkerInstance, 'backupWorker');

    backupWorkerInstance.on('error', (error) => {
      console.error('[BackupWorker] Worker error:', error);
    });

    backupWorkerInstance.on('failed', (job, error) => {
      console.error(`[BackupWorker] Job ${job?.id} failed:`, error);
    });

    // Schedule recurring check-schedules job (every 60s)
    const queue = getBackupQueue();
    const newJob = await queue.add(
      'check-schedules',
      backupQueueJobDataSchema.parse(
        withQueueMeta({ type: 'check-schedules' as const }, BACKUP_REPEATABLE_META)
      ),
      {
        repeat: { every: 60_000 },
        attempts: 1,
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 20 },
      }
    );

    const expireJob = await queue.add(
      'expire-recovery-tokens',
      backupQueueJobDataSchema.parse(
        withQueueMeta({ type: 'expire-recovery-tokens' as const }, BACKUP_REPEATABLE_META)
      ),
      {
        // Hourly at a registry-allocated minute (jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('backup-recovery-token-expiry') },
        attempts: 1,
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 20 },
      }
    );

    // cleanup-expired-snapshots is scheduled on its own queue by
    // backupSnapshotCleanupWorker.ts (#12061), which also removes the
    // schedule earlier versions registered on this queue.

    // Clean up stale repeatable jobs
    const repeatable = await queue.getRepeatableJobs();
    for (const job of repeatable) {
      if (
        (job.name === 'check-schedules' && job.key !== newJob.repeatJobKey) ||
        (job.name === 'expire-recovery-tokens' && job.key !== expireJob.repeatJobKey)
      ) {
        await queue.removeRepeatableByKey(job.key);
      }
    }

    console.log('[BackupWorker] Backup worker initialized');
  } catch (error) {
    console.error('[BackupWorker] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownBackupWorker(): Promise<void> {
  if (backupWorkerInstance) {
    await backupWorkerInstance.close();
    backupWorkerInstance = null;
  }

  await backupEnqueue.closeBackupQueue();

  console.log('[BackupWorker] Backup worker shut down');
}

// Exported for unit tests of the schedule fan-out (profile expansion + loud
// skips). Internal helper, not part of the worker's public surface.
export const __testOnly = {
  hypervTargetHelperRefusal,
  // #12061: the shared backup queue's processor, so tests can prove which job
  // types it still runs.
  processBackupQueueJob,
  processCheckSchedules,
  // Exposed so the agentStatus hop can be tested: this function is the only
  // thing carrying a `partial` run from the queue payload into persistence, and
  // dropping that one argument silently reverts #3000 with nothing going red.
  processResults,
  recordStoredResult,
  // Exposed for the wave 3.5b (#4084) dispatch-facade migration tests.
  processDispatchBackup,
  // D18 W01 (#5429): exposed so integration tests can race this real
  // function against cleanupExpiredSnapshots without hand-rolling its SQL.
  stampDispatchPinAndIdentity,
  // #6001: exposed so the backup-parity integration suite can assert on the
  // ACTUAL backup_run payload a scheduled job produces (and on the job row a
  // pathless link leaves behind) without standing up a queue + agent socket.
  // This is the only place the settings row is turned into a command.
  prepareBackupDispatchTargets,
};
