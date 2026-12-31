import { Job, Queue, Worker } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import {
  discoveryJobs,
  discoveryProfiles,
  networkBaselines
} from '../db/schema';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { compareBaselineScan, normalizeBaselineScanSchedule } from '../services/networkBaseline';
import { enqueueDiscoveryScanAfterCommit } from './discoveryWorker';
import { createDiscoveryJobIfIdle } from '../services/discoveryJobCreation';
import { attachWorkerObservability } from './workerObservability';
import { enqueueOrReplaceStale } from '../services/bullmqUtils';
import { scanScheduleDue } from './scanScheduleDue';
import {
  resolveBaselineDispatchAuthority,
  type BaselineBlockedReason
} from '../services/networkBaselineAuthority';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    throw new Error('[NetworkBaselineWorker] withSystemDbAccessContext is not available — DB module may not have loaded correctly');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

const NETWORK_BASELINE_QUEUE = 'network-baseline';

interface ScheduleBaselineScansJobData {
  type: 'schedule-baseline-scans';
}

interface ExecuteBaselineScanJobData {
  type: 'execute-baseline-scan';
  baselineId: string;
  orgId: string;
  siteId: string;
  subnet: string;
  /**
   * `schedule` = the recurring planner issued this tick and it must match
   * `authorityGeneration` exactly. An absent trigger is a pre-upgrade payload
   * still sitting in Redis and is treated as `schedule` — fail closed.
   *
   * `manual` is no longer produced: an interactive "Scan Now" is dispatched by
   * the request that authorized it (`runManualBaselineScan`), which writes the
   * discovery job itself. A queued `manual` payload has no server-written
   * request behind it and is refused.
   */
  trigger?: 'schedule' | 'manual';
  authorityGeneration?: number;
}

/**
 * No longer produced: a scan is compared with its baseline in the transaction
 * that stores it (discoveryWorker `processResults`). Consumed only for a
 * comparison an earlier release queued and left in Redis.
 */
interface CompareBaselineJobData {
  type: 'compare-baseline';
  baselineId: string;
  orgId: string;
  siteId: string;
  /**
   * The completed discovery job to compare. The hosts are read from what that
   * job stored, never from the queue; a pre-upgrade payload's `hosts` field is
   * ignored.
   */
  jobId: string;
}

type NetworkBaselineJobData =
  | ScheduleBaselineScansJobData
  | ExecuteBaselineScanJobData
  | CompareBaselineJobData;

let networkBaselineQueue: Queue | null = null;
let networkBaselineWorkerInstance: Worker<NetworkBaselineJobData> | null = null;

export function getNetworkBaselineQueue(): Queue {
  if (!networkBaselineQueue) {
    networkBaselineQueue = new Queue(NETWORK_BASELINE_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return networkBaselineQueue;
}

function createNetworkBaselineWorker(): Worker<NetworkBaselineJobData> {
  return new Worker<NetworkBaselineJobData>(
    NETWORK_BASELINE_QUEUE,
    async (job: Job<NetworkBaselineJobData>) => {
      return runWithSystemDbAccess(async () => {
        switch (job.data.type) {
          case 'schedule-baseline-scans':
            return processScheduleScans();
          case 'execute-baseline-scan':
            return processExecuteScan(job.data);
          case 'compare-baseline':
            return processCompareBaseline(job.data);
          default:
            throw new Error(`Unknown network baseline job type: ${(job.data as { type: string }).type}`);
        }
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

/** Exported for tests and for the BullMQ processor switch. */
export async function processScheduleScans(): Promise<{ enqueued: number; blocked: number }> {
  const now = new Date();

  const dueBaselines = await db
    .select({
      id: networkBaselines.id,
      orgId: networkBaselines.orgId,
      siteId: networkBaselines.siteId,
      subnet: networkBaselines.subnet,
      scanSchedule: networkBaselines.scanSchedule,
      authorityUserId: networkBaselines.authorityUserId,
      authoritySiteIds: networkBaselines.authoritySiteIds,
      authorityPermissionsEpoch: networkBaselines.authorityPermissionsEpoch,
      authorityMfaEpoch: networkBaselines.authorityMfaEpoch,
      authorityFingerprint: networkBaselines.authorityFingerprint,
      authorityGeneration: networkBaselines.authorityGeneration
    })
    .from(networkBaselines)
    .where(scanScheduleDue(networkBaselines.scanSchedule, { enabledByDefault: false, now }));

  if (dueBaselines.length === 0) {
    return { enqueued: 0, blocked: 0 };
  }

  const queue = getNetworkBaselineQueue();

  let enqueued = 0;
  let blocked = 0;
  for (const baseline of dueBaselines) {
    try {
      const schedule = normalizeBaselineScanSchedule(baseline.scanSchedule);

      // An enabled schedule is only a REQUEST to scan. The authority
      // that armed it must still resolve before anything is enqueued, so a
      // revoked schedule produces no Redis effect at all — not merely a job
      // that later declines to run.
      const decision = await resolveBaselineDispatchAuthority(baseline, {
        expectedGeneration: baseline.authorityGeneration
      });
      if (!decision.allowed) {
        blocked++;
        await recordScheduleBlocked(baseline.id, decision.reason);
        // Still advance nextScanAt: a blocked baseline must not be re-evaluated
        // every 15 minutes forever, and must not starve the rest of the tick.
        await advanceNextScanAt(baseline.id, schedule);
        continue;
      }

      // The queue keeps ended jobs, and a kept one would swallow this scan.
      await enqueueOrReplaceStale(
        queue,
        'execute-baseline-scan',
        `baseline-scan-${baseline.id}`,
        {
          type: 'execute-baseline-scan',
          baselineId: baseline.id,
          orgId: baseline.orgId,
          siteId: baseline.siteId,
          subnet: baseline.subnet,
          trigger: 'schedule',
          authorityGeneration: baseline.authorityGeneration
        },
        { removeOnComplete: { count: 50 }, removeOnFail: { count: 100 } },
        '[NetworkBaselineWorker]',
      );

      enqueued++;

      await advanceNextScanAt(baseline.id, schedule);
    } catch (error) {
      console.error(
        `[NetworkBaselineWorker] Failed to schedule scan for baseline ${baseline.id} (${baseline.subnet}):`,
        error instanceof Error ? error.message : error
      );
      captureException(error);
    }
  }

  if (enqueued > 0) {
    console.log(`[NetworkBaselineWorker] Scheduled ${enqueued} baseline scan job(s)`);
  }
  if (blocked > 0) {
    console.warn(
      `[NetworkBaselineWorker] Skipped ${blocked} due baseline scan(s) whose arming authority no longer resolves`
    );
  }

  return { enqueued, blocked };
}

/**
 * Record why a recurring schedule was not dispatched. Surfaced to operators on
 * the network baseline page; the existing enable/save control re-arms it.
 */
async function recordScheduleBlocked(baselineId: string, reason: BaselineBlockedReason): Promise<void> {
  console.warn(`[NetworkBaselineWorker] Baseline ${baselineId} recurring scan blocked: ${reason}`);
  await db
    .update(networkBaselines)
    .set({ scheduleBlockedReason: reason, updatedAt: new Date() })
    .where(eq(networkBaselines.id, baselineId));
}

async function advanceNextScanAt(
  baselineId: string,
  schedule: ReturnType<typeof normalizeBaselineScanSchedule>
): Promise<void> {
  const nextScanAt = new Date(Date.now() + schedule.intervalHours * 60 * 60 * 1000).toISOString();
  await db
    .update(networkBaselines)
    .set({
      scanSchedule: { ...schedule, nextScanAt },
      updatedAt: new Date()
    })
    .where(eq(networkBaselines.id, baselineId));
}

export async function processExecuteScan(data: ExecuteBaselineScanJobData): Promise<{
  queued: boolean;
  discoveryJobId: string | null;
  blockedReason?: BaselineBlockedReason;
}> {
  // Only the recurring planner enqueues this job. An interactive scan is
  // dispatched by the request that authorized it (POST
  // /network/baselines/:id/scan -> runManualBaselineScan), so a payload that
  // claims `manual` names no server-written request and must not skip the
  // recurring gate below. Refuse it before touching any row: no lock, no
  // profile, no discovery job, and no scheduleBlockedReason write (a refused
  // payload says nothing about the schedule's authority).
  if (data.trigger === 'manual') {
    console.warn(
      `[NetworkBaselineWorker] Refusing queued manual scan for baseline ${data.baselineId}: interactive scans are dispatched by their request`
    );
    return { queued: false, discoveryJobId: null };
  }

  // Lock the baseline row for the remainder of this job's transaction
  // (the worker's withSystemDbAccessContext IS the transaction) before deciding
  // anything. A concurrent re-arm or disable then serialises against this read
  // instead of racing it, and the authority resolution below observes state that
  // cannot change underneath the dispatch.
  const baseline = await lockBaselineForDispatch(data.baselineId);

  if (!baseline) {
    console.warn(`[NetworkBaselineWorker] Baseline ${data.baselineId} not found — may have been deleted. Skipping scan.`);
    return { queued: false, discoveryJobId: null };
  }

  // An absent trigger is a pre-upgrade queue payload: treat it as scheduled
  // with no generation, so a legacy row (no envelope) fails closed.
  const decision = await resolveBaselineDispatchAuthority(baseline, {
    expectedGeneration:
      typeof data.authorityGeneration === 'number' ? data.authorityGeneration : null
  });

  if (!decision.allowed) {
    // No discovery job, no auto-created profile, no Redis effect — and no
    // throw, so one revoked baseline never takes down the tick.
    console.warn(
      `[NetworkBaselineWorker] Baseline ${baseline.id} dispatch denied: ${decision.reason}`
    );
    await db
      .update(networkBaselines)
      .set({ scheduleBlockedReason: decision.reason, updatedAt: new Date() })
      .where(eq(networkBaselines.id, baseline.id));
    return { queued: false, discoveryJobId: null, blockedReason: decision.reason };
  }

  return dispatchBaselineDiscoveryScan(baseline, { isScheduled: true });
}

/**
 * An interactive "Scan Now", run by the request that authorized it (POST
 * /network/baselines/:id/scan: org reach + site ceiling + devices:write) in
 * that request's DB context. The request writes the discovery job row itself,
 * so nothing a worker would have to trust travels through the queue.
 *
 * The recurring-authority envelope answers "may this schedule keep firing with
 * nobody watching" and is NOT consulted here: running it on an interactive scan
 * broke manual scans for exactly the baselines an operator most needs to reach —
 * paused ones and every legacy row awaiting re-approval. A manual run also never
 * writes scheduleBlockedReason, in either direction: it must neither block a
 * schedule nor silently clear a block the recurring path recorded.
 */
export async function runManualBaselineScan(baselineId: string): Promise<{
  queued: boolean;
  discoveryJobId: string | null;
}> {
  // Same row lock as the recurring path, so a concurrent re-arm, disable or
  // scheduled dispatch serialises against this one.
  const baseline = await lockBaselineForDispatch(baselineId);
  if (!baseline) {
    return { queued: false, discoveryJobId: null };
  }
  return dispatchBaselineDiscoveryScan(baseline, { isScheduled: false });
}

async function lockBaselineForDispatch(baselineId: string) {
  const [baseline] = await db
    .select()
    .from(networkBaselines)
    .where(eq(networkBaselines.id, baselineId))
    .limit(1)
    .for('update');
  return baseline;
}

/**
 * Resolve (or auto-create) the baseline's discovery profile, create the
 * discovery job unless one is already active, enqueue its dispatch after the
 * surrounding transaction commits, and record it as the baseline's last scan.
 * Runs in the caller's DB context: the worker's system transaction for a
 * recurring dispatch, the request's transaction for an interactive one.
 */
async function dispatchBaselineDiscoveryScan(
  baseline: typeof networkBaselines.$inferSelect,
  options: { isScheduled: boolean }
): Promise<{ queued: boolean; discoveryJobId: string | null }> {
  let [profile] = await db
    .select()
    .from(discoveryProfiles)
    .where(
      and(
        eq(discoveryProfiles.orgId, baseline.orgId),
        eq(discoveryProfiles.siteId, baseline.siteId),
        sql`${discoveryProfiles.subnets} @> ARRAY[${baseline.subnet}]::text[]`
      )
    )
    .limit(1);

  if (!profile) {
    const [createdProfile] = await db
      .insert(discoveryProfiles)
      .values({
        orgId: baseline.orgId,
        siteId: baseline.siteId,
        name: `Baseline Scan ${baseline.subnet}`,
        description: `Auto-created profile for network baseline ${baseline.subnet}`,
        enabled: true,
        subnets: [baseline.subnet],
        excludeIps: [],
        methods: ['arp', 'ping'] as typeof discoveryProfiles.$inferInsert.methods,
        portRanges: null,
        snmpCommunities: [],
        snmpCredentials: null,
        schedule: { type: 'manual' },
        deepScan: false,
        identifyOS: false,
        resolveHostnames: true,
        timeout: 2,
        concurrency: 128,
        createdBy: null
      })
      .returning();

    profile = createdProfile;
  }

  if (!profile) {
    throw new Error(`Unable to resolve discovery profile for baseline ${baseline.id}`);
  }

  const created = await createDiscoveryJobIfIdle({
    profileId: profile.id,
    orgId: baseline.orgId,
    siteId: baseline.siteId,
  });

  const discoveryJob = created?.job;
  if (!discoveryJob) {
    throw new Error(`Failed to create discovery job for baseline ${baseline.id}`);
  }

  if (created.created) {
    // Enqueue only after the job row commits (#7187 hazard). A failed enqueue
    // leaves the row 'scheduled' for the discovery scheduler's re-dispatch
    // sweep.
    enqueueDiscoveryScanAfterCommit({
      jobId: discoveryJob.id,
      profileId: profile.id,
      orgId: baseline.orgId,
      siteId: baseline.siteId,
      agentId: null,
    });
  }

  await db
    .update(networkBaselines)
    .set({
      lastScanJobId: discoveryJob.id,
      // Only a recurring dispatch that passed the gate may clear the block — a
      // manual scan proves nothing about the schedule's authority.
      ...(options.isScheduled ? { scheduleBlockedReason: null } : {}),
      updatedAt: new Date()
    })
    .where(eq(networkBaselines.id, baseline.id));

  return {
    queued: true,
    discoveryJobId: discoveryJob.id
  };
}

async function processCompareBaseline(data: CompareBaselineJobData) {
  return compareBaselineScan({
    baselineId: data.baselineId,
    orgId: data.orgId,
    siteId: data.siteId,
    jobId: data.jobId,
    // Runs after the scan committed: a later scan may have re-stamped the rows
    // read as this scan's hosts, so no known device is reported disappeared.
    reportDisappeared: false
  });
}

async function scheduleRecurringScanPlanner(): Promise<void> {
  const queue = getNetworkBaselineQueue();

  // Add the new repeatable job first, so a scheduler always exists
  const newJob = await queue.add(
    'schedule-baseline-scans',
    { type: 'schedule-baseline-scans' as const },
    {
      repeat: {
        every: 15 * 60 * 1000
      },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 }
    }
  );

  // Then remove stale repeatable entries (any that aren't the one we just created)
  const repeatable = await queue.getRepeatableJobs();
  for (const job of repeatable) {
    if (job.name === 'schedule-baseline-scans' && job.key !== newJob.repeatJobKey) {
      await queue.removeRepeatableByKey(job.key);
    }
  }
}

export async function initializeNetworkBaselineWorker(): Promise<void> {
  networkBaselineWorkerInstance = createNetworkBaselineWorker();
  attachWorkerObservability(networkBaselineWorkerInstance, 'networkBaselineWorker');

  networkBaselineWorkerInstance.on('error', (error) => {
    console.error('[NetworkBaselineWorker] Worker error:', error);
    captureException(error);
  });

  networkBaselineWorkerInstance.on('failed', (job, error) => {
    console.error(`[NetworkBaselineWorker] Job ${job?.id} failed:`, error);
    captureException(error);
  });

  await scheduleRecurringScanPlanner();

  console.log('[NetworkBaselineWorker] Network baseline worker initialized');
}

export async function shutdownNetworkBaselineWorker(): Promise<void> {
  if (networkBaselineWorkerInstance) {
    await networkBaselineWorkerInstance.close();
    networkBaselineWorkerInstance = null;
  }

  if (networkBaselineQueue) {
    await networkBaselineQueue.close();
    networkBaselineQueue = null;
  }

  console.log('[NetworkBaselineWorker] Network baseline worker shut down');
}
