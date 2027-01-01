import { Job, Queue, Worker } from 'bullmq';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { db } from '../db';
import {
  deploymentResults,
  maintenanceWindows,
  softwareCatalog,
  softwareDeployments,
  softwareInstallMethods,
  softwareVersions,
} from '../db/schema';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { featureWorkerName } from '../services/serverFeatureNames';
import { noteFeatureSupport } from '../services/serverFeatures';
import {
  buildAndDispatchSoftwareInstalls,
  type SoftwareInstallFanoutResult,
} from '../services/softwareDeployment';
import {
  dependencyFingerprintError,
  fingerprintSoftwareInstallMethodDependency,
  fingerprintSoftwareVersionDependency,
} from '../services/softwareDependencyIdentity';
import { MAINTENANCE_SCHEDULE_TYPES, isMaintenanceScheduleType } from '../services/softwareDeploymentScheduleTypes';
import { runPolicyWindowStep } from './policyWindowStarts';
import { attachWorkerObservability } from './workerObservability';

const QUEUE_NAME = 'software-deployment-scheduler';
const JOB_NAME = 'dispatch-due-software-deployments';

// §1.3 of the 2026-07-28 software-deployment-visibility plan: scheduled and
// maintenance-window software deployments used to insert rows and sit
// `pending` forever — nothing consumed `scheduledAt`. This repeatable job
// claims due deployments (via the `dispatched_at IS NULL` conditional update,
// so multiple API instances never double-dispatch) and runs the same
// payload-building fan-out the immediate path uses.
export const SCHEDULER_INTERVAL_MS = 60 * 1000; // every 60s
export const MAX_DEPLOYMENTS_PER_TICK = 200;

type SchedulerJobData = { type: typeof JOB_NAME; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error(
      '[SoftwareDeploymentScheduler] withSystemDbAccessContext not available — scheduler cannot run without system DB access',
    );
  }
  return withSystem(fn);
};

let schedulerQueue: Queue<SchedulerJobData> | null = null;
let schedulerWorker: Worker<SchedulerJobData> | null = null;

function getQueue(): Queue<SchedulerJobData> {
  if (!schedulerQueue) {
    schedulerQueue = new Queue<SchedulerJobData>(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return schedulerQueue;
}

export interface DueDeploymentCandidate {
  id: string;
  orgId: string;
  softwareVersionId: string | null;
  /** Set instead of softwareVersionId for package-manager deployments. */
  installMethodId?: string | null;
  scheduleType: string;
  scheduledAt: Date | null;
  options: unknown;
  dependencyFingerprint: string | null;
  createdBy: string | null;
  windowStatus: string | null;
  windowStartTime: Date | null;
  windowEndTime: Date | null;
}

/**
 * Whether the deployment's linked maintenance window is currently OPEN.
 * Mirrors `services/deploymentEngine.ts`'s `isDeviceInMaintenanceWindow`: a
 * window counts as open while `status = 'scheduled'` and
 * `startTime <= now <= endTime` — start/end are absolute timestamps, so
 * recurrence/timezone need no extra evaluation here, exactly as in that gate.
 * (`jobs/deploymentWorker.ts`, the other consumer this used to be compared
 * against, was removed as a dead script-dispatch path in #3409 PR0 — this
 * scheduler is now standalone: it owns its own BullMQ queue/worker and calls
 * `services/softwareDeployment.ts`'s `buildAndDispatchSoftwareInstalls`
 * directly rather than handing off to another job.)
 */
export function isMaintenanceWindowOpen(
  candidate: Pick<DueDeploymentCandidate, 'windowStatus' | 'windowStartTime' | 'windowEndTime'>,
  now: Date,
): boolean {
  return (
    candidate.windowStatus === 'scheduled' &&
    candidate.windowStartTime !== null &&
    candidate.windowStartTime.getTime() <= now.getTime() &&
    candidate.windowEndTime !== null &&
    candidate.windowEndTime.getTime() >= now.getTime()
  );
}

/** Dueness rule for an undispatched install deployment. Exported for tests. */
export function isDeploymentDue(candidate: DueDeploymentCandidate, now: Date): boolean {
  if (candidate.scheduleType === 'scheduled') {
    return candidate.scheduledAt !== null && candidate.scheduledAt.getTime() <= now.getTime();
  }
  if (isMaintenanceScheduleType(candidate.scheduleType)) {
    return isMaintenanceWindowOpen(candidate, now);
  }
  return false;
}

/** When a row became due: its scheduled time, or the start of its window. */
const dueAt = sql`CASE WHEN ${softwareDeployments.scheduleType} = 'scheduled' THEN ${softwareDeployments.scheduledAt} ELSE ${maintenanceWindows.startTime} END`;

/** A deployment's position in the order the due ones are read in. */
interface DueCursor {
  dueAt: string;
  id: string;
}

/**
 * Where the next read starts: null for the oldest due deployment. It is set only
 * after a full page in which a claim failed. A failed claim rolls back, so its
 * deployment is still due and still first in the order; the next read then starts
 * behind that page, and the failed claim is repeated once a read starts from the
 * oldest again. In memory: a restart starts from the oldest.
 */
let dueCursor: DueCursor | null = null;

export function resetDueCursorForTests(): void {
  dueCursor = null;
}

/**
 * Applies the full due rule and returns the oldest due deployments first, from
 * `after` on when it is set. `pageEnd` is the last row's position when the page
 * is full, else null.
 */
async function findDueCandidates(
  now: Date,
  after: DueCursor | null,
): Promise<{ candidates: DueDeploymentCandidate[]; pageEnd: DueCursor | null }> {
  const rows = await db
    .select({
      id: softwareDeployments.id,
      orgId: softwareDeployments.orgId,
      softwareVersionId: softwareDeployments.softwareVersionId,
      installMethodId: softwareDeployments.installMethodId,
      scheduleType: softwareDeployments.scheduleType,
      scheduledAt: softwareDeployments.scheduledAt,
      options: softwareDeployments.options,
      dependencyFingerprint: softwareDeployments.dependencyFingerprint,
      createdBy: softwareDeployments.createdBy,
      windowStatus: maintenanceWindows.status,
      windowStartTime: maintenanceWindows.startTime,
      windowEndTime: maintenanceWindows.endTime,
      // As text: a JS Date would drop the microseconds the order compares.
      dueAt: sql<string>`(${dueAt})::text`,
    })
    .from(softwareDeployments)
    // Only a window of the deployment's own org counts; a window id that names
    // another org's window joins nothing and the deployment never comes due.
    .leftJoin(
      maintenanceWindows,
      and(
        eq(maintenanceWindows.id, softwareDeployments.maintenanceWindowId),
        eq(maintenanceWindows.orgId, softwareDeployments.orgId),
      ),
    )
    .where(
      and(
        // Undispatched only — a set dispatched_at (immediate path, or a prior
        // scheduler claim) permanently excludes the row.
        isNull(softwareDeployments.dispatchedAt),
        // Only 'install' ever dispatches; 'uninstall'/'update' are rejected at
        // create (§1.4) and legacy rows must not start firing now.
        eq(softwareDeployments.deploymentType, 'install'),
        // A deployment cancelled before its dispatch keeps dispatched_at NULL;
        // what says so is that none of its result rows is pending any more.
        sql`EXISTS (SELECT 1 FROM ${deploymentResults} WHERE ${deploymentResults.deploymentId} = ${softwareDeployments.id} AND ${deploymentResults.status} = 'pending')`,
        or(
          and(
            eq(softwareDeployments.scheduleType, 'scheduled'),
            isNotNull(softwareDeployments.scheduledAt),
            // Due ones only, BEFORE the per-tick limit: otherwise 200 future
            // scheduled rows hide a due one indefinitely (#13183). The JS
            // isDeploymentDue check below still runs.
            lte(softwareDeployments.scheduledAt, now),
          ),
          // The same rule as isMaintenanceWindowOpen, on the joined window.
          and(
            inArray(softwareDeployments.scheduleType, [...MAINTENANCE_SCHEDULE_TYPES]),
            eq(maintenanceWindows.status, 'scheduled'),
            lte(maintenanceWindows.startTime, now),
            gte(maintenanceWindows.endTime, now),
          ),
        ),
        after
          ? sql`(${dueAt}, ${softwareDeployments.id}) > (${after.dueAt}::timestamp, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(dueAt), asc(softwareDeployments.id))
    .limit(MAX_DEPLOYMENTS_PER_TICK);

  // Second guard: the same dueness rule again in JS, on the rows as read.
  const candidates = (rows as DueDeploymentCandidate[]).filter((row) => isDeploymentDue(row, now));
  const last = rows.length >= MAX_DEPLOYMENTS_PER_TICK ? rows[rows.length - 1]! : null;
  return { candidates, pageEnd: last ? { dueAt: last.dueAt, id: last.id } : null };
}

/** Fail every still-pending result row of a deployment with one message. */
async function failAllPendingResults(deploymentId: string, errorMessage: string): Promise<void> {
  await db
    .update(deploymentResults)
    .set({ status: 'failed', errorMessage, completedAt: new Date() })
    .where(
      and(
        eq(deploymentResults.deploymentId, deploymentId),
        eq(deploymentResults.status, 'pending'),
      ),
    );
}

/**
 * #7347 — what the claim transaction decided. `deliver` is the fan-out's
 * deferred push (`deferDelivery`): the `device_commands` rows are INSERTed in
 * the claim transaction and the agent result path reads them on its own
 * connection, so nothing is pushed until that transaction has committed.
 */
type DueDeploymentAdmission = { won: boolean } & Pick<SoftwareInstallFanoutResult, 'deliver'>;

/** Dispatch a due package-manager deployment (winget / Homebrew). */
async function dispatchDueManagerDeployment(
  candidate: DueDeploymentCandidate,
  installMethodId: string,
  deviceIds: string[],
): Promise<DueDeploymentAdmission> {
  const [method] = await db
    .select()
    .from(softwareInstallMethods)
    .where(eq(softwareInstallMethods.id, installMethodId));
  if (!method) {
    await failAllPendingResults(candidate.id, 'Install method no longer exists');
    return { won: true };
  }

  const [catalogItem] = await db
    .select({
      id: softwareCatalog.id,
      name: softwareCatalog.name,
      integrationProvider: softwareCatalog.integrationProvider,
    })
    .from(softwareCatalog)
    .where(eq(softwareCatalog.id, method.catalogId));
  if (!catalogItem) {
    await failAllPendingResults(candidate.id, 'Software catalog item no longer exists');
    return { won: true };
  }

  const dependencyError = dependencyFingerprintError(
    candidate.dependencyFingerprint,
    fingerprintSoftwareInstallMethodDependency(method, catalogItem),
  );
  if (dependencyError) {
    await failAllPendingResults(candidate.id, dependencyError);
    return { won: true };
  }

  const options = (candidate.options as Record<string, unknown> | null) ?? null;
  const fanout = await buildAndDispatchSoftwareInstalls({
    deploymentId: candidate.id,
    orgId: candidate.orgId,
    installMethod: method,
    versionMode: options?.versionMode === 'exact' ? 'exact' : 'latest',
    requestedVersion: typeof options?.requestedVersion === 'string' ? options.requestedVersion : null,
    catalogItem,
    deviceIds,
    options,
    createdBy: candidate.createdBy,
    markDispatched: false,
    deferDelivery: true,
  });

  console.log(
    `[SoftwareDeploymentScheduler] Dispatched package-manager deployment ${candidate.id} (${candidate.scheduleType}): status=${fanout.status}, devices=${fanout.dispatchedDeviceIds.length}/${deviceIds.length}`,
  );
  return { won: true, deliver: fanout.deliver };
}

/**
 * Claim + dispatch one due deployment. Returns true when this instance won
 * the claim (regardless of dispatch outcome), false when another instance
 * already claimed it.
 *
 * #7347 — owns its system transaction: the claim, the result rows' reads and
 * the fan-out's `device_commands` rows commit together, and only then are the
 * live agents' commands pushed (`deliver()`, which never rejects). A push made
 * inside the transaction let a fast agent answer a row it could not see yet,
 * and its result was dropped as an orphan. A transaction that throws —
 * including a failed commit — propagates before anything is pushed. Call it
 * with NO ambient context (the tick does): nested inside another transaction it
 * would join that one and push before it commits.
 */
export async function processDueDeployment(candidate: DueDeploymentCandidate): Promise<boolean> {
  const { won, deliver } = await runWithSystemDbAccess(() => admitDueDeployment(candidate));
  if (deliver) await deliver();
  return won;
}

async function admitDueDeployment(candidate: DueDeploymentCandidate): Promise<DueDeploymentAdmission> {
  // Conditional claim: only one API instance flips dispatched_at from NULL.
  const claimedRows = await db
    .update(softwareDeployments)
    .set({ dispatchedAt: new Date() })
    .where(
      and(
        eq(softwareDeployments.id, candidate.id),
        isNull(softwareDeployments.dispatchedAt),
      ),
    )
    .returning({ id: softwareDeployments.id });

  if (claimedRows.length === 0) {
    return { won: false }; // lost the claim race — another instance dispatches
  }

  // Only still-pending result rows are dispatched (cancelled rows stay cancelled).
  // They are read without a row lock, because the fan-out also writes on a second
  // connection, which must never wait for this transaction. A cancel takes the
  // deployment row first, which the claim above holds until this transaction
  // ends, so the two run one after the other.
  const pendingRows = await db
    .select({ deviceId: deploymentResults.deviceId })
    .from(deploymentResults)
    .where(
      and(
        eq(deploymentResults.deploymentId, candidate.id),
        eq(deploymentResults.status, 'pending'),
      ),
    );

  const deviceIds = pendingRows.map((r) => r.deviceId);
  if (deviceIds.length === 0) {
    console.log(
      `[SoftwareDeploymentScheduler] Deployment ${candidate.id} claimed but has no pending result rows — nothing to dispatch`,
    );
    return { won: true };
  }

  // Package-manager deployment: dispatch against the install method instead
  // of a version record. Version intent rides in `options` (written at create
  // by createSoftwareDeployment).
  if (candidate.installMethodId) {
    return dispatchDueManagerDeployment(candidate, candidate.installMethodId, deviceIds);
  }

  const [versionRecord] = await db
    .select()
    .from(softwareVersions)
    .where(eq(softwareVersions.id, candidate.softwareVersionId!));
  if (!versionRecord) {
    await failAllPendingResults(candidate.id, 'Software version no longer exists');
    return { won: true };
  }

  const [catalogItem] = await db
    .select({
      id: softwareCatalog.id,
      name: softwareCatalog.name,
      integrationProvider: softwareCatalog.integrationProvider,
    })
    .from(softwareCatalog)
    .where(eq(softwareCatalog.id, versionRecord.catalogId));
  if (!catalogItem) {
    await failAllPendingResults(candidate.id, 'Software catalog item no longer exists');
    return { won: true };
  }

  const dependencyError = dependencyFingerprintError(
    candidate.dependencyFingerprint,
    fingerprintSoftwareVersionDependency(versionRecord, catalogItem),
  );
  if (dependencyError) {
    await failAllPendingResults(candidate.id, dependencyError);
    return { won: true };
  }

  // Shared payload-building + dispatch fan-out (presign, EDR resolution,
  // {{...}} variables, detection rules, failure pre-writes, WS-vs-queue).
  // markDispatched=false: the conditional claim above already stamped it.
  const fanout = await buildAndDispatchSoftwareInstalls({
    deploymentId: candidate.id,
    orgId: candidate.orgId,
    versionRecord,
    catalogItem,
    deviceIds,
    options: (candidate.options as Record<string, unknown> | null) ?? null,
    createdBy: candidate.createdBy,
    markDispatched: false,
    deferDelivery: true,
  });

  console.log(
    `[SoftwareDeploymentScheduler] Dispatched deployment ${candidate.id} (${candidate.scheduleType}): status=${fanout.status}, devices=${fanout.dispatchedDeviceIds.length}/${deviceIds.length}`,
  );
  return { won: true, deliver: fanout.deliver };
}

/**
 * Notes that every running server knows this version's features (#15431), at most
 * once a minute: first in a tick and between its deployments, because a note that
 * is older than 180 s starts again and a tick can take longer. Never throws.
 */
function featureNoter(): () => Promise<void> {
  let notedAt: number | null = null;
  return async () => {
    // A monotonic clock, compared only with itself.
    const now = performance.now();
    if (notedAt !== null && now - notedAt < SCHEDULER_INTERVAL_MS) return;
    notedAt = now;
    try {
      await noteFeatureSupport();
    } catch (err) {
      console.error('[SoftwareDeploymentScheduler] Noting the server features failed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  };
}

/**
 * One scheduler tick: first the due deployments, then the devices that wait for
 * a window of their own (`policy_window`). An error of one part never stops the
 * other. The counts are those of the first part.
 */
export async function runSoftwareDeploymentSchedulerTick(): Promise<{
  claimed: number;
  skipped: number;
  errors: number;
}> {
  const noteFeatures = featureNoter();
  await noteFeatures();
  try {
    return await dispatchDueDeployments(noteFeatures);
  } finally {
    try {
      await runPolicyWindowStep({ between: noteFeatures });
    } catch (err) {
      console.error('[SoftwareDeploymentScheduler] The step for policy windows failed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

/**
 * Find due undispatched install deployments, claim each, dispatch its pending
 * result rows. One deployment failing never aborts the tick — each is processed
 * in its own system DB context (opened by processDueDeployment) with its own
 * try/catch (mirrors staleCommandReaper's per-domain isolation).
 */
async function dispatchDueDeployments(between: () => Promise<void>): Promise<{
  claimed: number;
  skipped: number;
  errors: number;
}> {
  const now = new Date();
  const { candidates, pageEnd } = await runWithSystemDbAccess(() => findDueCandidates(now, dueCursor));

  let claimed = 0;
  let skipped = 0;
  let errors = 0;

  for (const candidate of candidates) {
    try {
      // #7347 — owns its transaction and pushes after it commits, so it runs
      // with no ambient context here.
      const won = await processDueDeployment(candidate);
      if (won) claimed++;
      else skipped++;
    } catch (err) {
      errors++;
      console.error(
        `[SoftwareDeploymentScheduler] Error dispatching deployment ${candidate.id}:`,
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    await between();
  }

  dueCursor = errors > 0 ? pageEnd : null;

  if (claimed > 0 || errors > 0) {
    console.log(
      `[SoftwareDeploymentScheduler] Tick complete: claimed=${claimed}, skipped=${skipped}, errors=${errors}`,
    );
  }

  return { claimed, skipped, errors };
}

// ── Worker & queue management ─────────────────────────────────────

function createWorker(): Worker<SchedulerJobData> {
  return new Worker<SchedulerJobData>(
    QUEUE_NAME,
    async (_job: Job<SchedulerJobData>) => runSoftwareDeploymentSchedulerTick(),
    {
      connection: getBullMQConnection(),
      name: featureWorkerName(),
      concurrency: 1,
    },
  );
}

async function scheduleRepeatableJob(): Promise<void> {
  const queue = getQueue();

  // Remove any existing repeatable jobs (in case interval changed)
  const repeatables = await queue.getRepeatableJobs();
  for (const job of repeatables) {
    if (job.name === JOB_NAME) {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    JOB_NAME,
    { type: JOB_NAME, queuedAt: new Date().toISOString() },
    {
      jobId: 'software-deployment-scheduler',
      repeat: { every: SCHEDULER_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializeSoftwareDeploymentScheduler(): Promise<void> {
  if (schedulerWorker) return;

  schedulerWorker = createWorker();
  attachWorkerObservability(schedulerWorker, 'softwareDeploymentScheduler');
  schedulerWorker.on('error', (error) => {
    console.error('[SoftwareDeploymentScheduler] Worker error:', error);
    captureException(error);
  });
  schedulerWorker.on('failed', (job, error) => {
    console.error(`[SoftwareDeploymentScheduler] Job ${job?.id} failed:`, error);
    captureException(error);
  });

  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await schedulerWorker.close();
    schedulerWorker = null;
    throw err;
  }

  console.log('[SoftwareDeploymentScheduler] Initialized');
}

export async function shutdownSoftwareDeploymentScheduler(): Promise<void> {
  const worker = schedulerWorker;
  const queue = schedulerQueue;
  schedulerWorker = null;
  schedulerQueue = null;

  if (worker) {
    try { await worker.close(); } catch (err) {
      console.error('[SoftwareDeploymentScheduler] Error closing worker:', err);
    }
  }
  if (queue) {
    try { await queue.close(); } catch (err) {
      console.error('[SoftwareDeploymentScheduler] Error closing queue:', err);
    }
  }
}
