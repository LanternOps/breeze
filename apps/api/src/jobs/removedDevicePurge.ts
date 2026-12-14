/**
 * Daily purge of removed devices past their org's `device_lifecycle` retention
 * window (#2787 item 4) — "permanently delete removed devices N days after
 * removal", the thing the original reporter actually asked for.
 *
 * THIS JOB PERMANENTLY DELETES CUSTOMER DATA WITHOUT A HUMAN IN THE LOOP. Every
 * design choice below is downstream of that:
 *
 *  - FAIL CLOSED, TWICE. An org with no `device_lifecycle` policy is never even
 *    queried (`getOrgPurgeRemovedAfterDays` returns null → `continue`), and a
 *    policy lookup that THROWS skips that org entirely rather than falling back
 *    to a default window. There is no default. Retaining too much is a cost;
 *    deleting too much is unrecoverable.
 *
 *  - ONE TRANSACTION PER DEVICE. `deleteDeviceCascade` touches ~40 tables; a
 *    shared transaction would hold those locks across the whole sweep and let
 *    one bad row roll back every successful deletion before it. Same reasoning
 *    as `retentionBatch.ts`'s per-batch contexts and `deviceBulkPurge`'s
 *    per-device ones.
 *
 *  - THE SAME HARDENED PATH AS THE BUTTON. It calls `purgeRemovedDevice`, so it
 *    inherits the lock-first status re-check (a device restored between this
 *    job's SELECT and its lock is refused, not deleted under a stale read) and
 *    the `UNINSTALL_PENDING` refusal (purging while a `device_remove` uninstall
 *    is still collectable destroys the only thing that will ever clean the
 *    endpoint). Neither is re-implemented here; both are counted and skipped.
 *
 *  - NEVER FORCES PAST AN UNCONFIRMED UNINSTALL (#11153). A device whose agent
 *    never confirmed it came off (failed, expired or cancelled uninstall, or
 *    none queued) is left alone: deleting it would orphan a running agent with
 *    nobody to notice. Such devices are kept OUT of the candidate query by the
 *    shared gate (`devicePurgeUninstallGate.ts`) rather than refused one by
 *    one, because candidates are oldest-first and capped — an org with 200
 *    unconfirmed devices would otherwise re-pick them every night and never
 *    reach the ones behind them. They are counted per org instead
 *    (`skippedUninstallNotConfirmed`, in the summary and the run log) and stay
 *    until an operator deletes them by hand, or the agent confirms.
 *
 *  - THAT STATUS RE-CHECK IS NOT SUFFICIENT ON ITS OWN, so the ORG and the
 *    ELIGIBILITY WINDOW are re-read in the same statement that takes the lock
 *    (`purgeOneRemovedDevice`). The candidate SELECT is unlocked and its rows
 *    are purged sequentially, so a device can be moved to another tenant, or
 *    restored and re-removed, long after it was chosen and while `status`
 *    stays `decommissioned`. See that function's own note.
 *
 *  - ONE AUDIT ROW PER DELETION. The devices row is gone afterwards, so the
 *    audit entry is the ONLY durable record that this happened. It carries
 *    `retentionPolicy: true` and the window that authorised it, so an operator
 *    reading the trail can tell a policy-driven deletion from a human one.
 *
 * Structure mirrors `jobs/eventLogRetention.ts` (lazy Queue/Worker singletons,
 * short-lived system contexts, per-org loop, `recordRetentionRun`).
 */
import { Queue, Worker } from 'bullmq';
import { and, asc, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, organizations } from '../db/schema';
import { getBullMQConnection, getRedis } from '../services/redis';
import { createAuditLog } from '../services/auditService';
import { ANONYMOUS_ACTOR_ID } from '../services/auditEvents';
import { invalidateOrgDeviceCount } from '../services/agentOrgRateLimit';
import { captureException } from '../services/sentry';
import { recordRetentionRun } from '../services/retentionMetrics';
import { getOrgPurgeRemovedAfterDays } from '../services/deviceLifecyclePolicy';
import { DeviceLifecycleError, purgeRemovedDevice, type PurgeResult } from '../services/deviceLifecycle';
import { purgeUninstallAttemptableSql } from '../services/devicePurgeUninstallGate';
import { listDeviceScreenshotStorageKeys } from '../services/screenshotStorage';
import { removeScreenshotFiles } from '../services/screenshotFiles';
import { attachWorkerObservability } from './workerObservability';
import { jobSchedule } from './scheduleRegistry';
import { parsePositiveIntEnv } from './retentionBatch';

const LOG_PREFIX = '[RemovedDevicePurge]';
const QUEUE_NAME = 'removed-device-purge';

/**
 * How many devices one org may lose in a single run.
 *
 * A cap rather than an unbounded drain because each device is a ~40-table
 * cascade: an org that switches the feature on with 10,000 removed devices
 * would otherwise spend hours holding pooled connections on the first night.
 * The remainder is picked up by the next run, and a capped run reports
 * `incomplete` so the backlog is visible rather than silently indefinite.
 */
export const REMOVED_DEVICE_PURGE_MAX_PER_ORG_PER_RUN = parsePositiveIntEnv(
  LOG_PREFIX,
  'REMOVED_DEVICE_PURGE_MAX_PER_ORG_PER_RUN',
  200,
);

export interface RemovedDevicePurgeSummary {
  orgsChecked: number;
  orgsWithPolicy: number;
  /** Orgs skipped because their policy could not be resolved. Nothing deleted. */
  orgsFailed: number;
  /** Orgs that filled the per-run cap, i.e. probably have more waiting. */
  orgsCapped: number;
  purged: number;
  /** Refused because a `device_remove` agent uninstall is still collectable. */
  skippedUninstallPending: number;
  /**
   * #11153 — past the window but left alone because the agent never confirmed
   * it was uninstalled. Not an incomplete drain: nothing here will purge them
   * on its own, so counting them as backlog would alarm every night forever.
   */
  skippedUninstallNotConfirmed: number;
  /**
   * Refused under the lock because backups of the device are under legal hold
   * or inside an immutability window (a configuration-policy hold, which the
   * candidate query cannot see). Not a backlog: the purge cannot take them
   * until the hold is released.
   */
  skippedBackupProtected: number;
  /**
   * Past the window but kept out of the candidates because a snapshot of the
   * device is under legal hold or inside its immutability window. Not a
   * backlog either: they wait for the hold to end.
   */
  skippedBackupHeld: number;
  /** Restored or already gone between the SELECT and the lock — not an error. */
  skippedRaced: number;
  failed: number;
  durationMs: number;
}

/**
 * Short-lived system context for ONE statement.
 *
 * Deliberately not wrapped around the whole sweep: `withDbAccessContext` opens
 * a transaction, so one outer context would hold a single connection across
 * every org and every cascade — the failure `eventLogRetention.ts` was fixed
 * for. `runOutsideDbContext` first because a worker handler may already be
 * inside a context on some paths and this must open its own.
 */
const inSystemContext = <T>(label: string, fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

let purgeQueue: Queue | null = null;
let purgeWorker: Worker | null = null;

export function getRemovedDevicePurgeQueue(): Queue {
  if (!purgeQueue) {
    purgeQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return purgeQueue;
}

interface EligibleDevice {
  id: string;
  hostname: string | null;
  decommissionedAt: Date | null;
}

/** Why one device was not purged. `null` means it was. */
export type RemovedDevicePurgeSkip =
  | DeviceLifecycleError['code']
  | 'ORG_CHANGED'
  | 'NO_LONGER_ELIGIBLE';

/** `skip: null` means the device was purged, with the uninstall state that allowed it. */
export type RemovedDevicePurgeOutcome =
  | { skip: RemovedDevicePurgeSkip }
  | { skip: null; uninstallState: PurgeResult['uninstallState'] };

export interface RemovedDevicePurgeCandidate {
  deviceId: string;
  /** The org the device was in when the candidate SELECT chose it. */
  orgId: string;
  /** The cutoff that SELECT applied — re-applied here, under the lock. */
  cutoff: Date;
}

/**
 * One device, in its own system-scoped transaction, with the eligibility facts
 * RE-CHECKED under the row lock.
 *
 * `purgeRemovedDevice` re-checks `status` under its own `FOR UPDATE`, and that
 * alone is not enough. The candidate SELECT is unlocked and its results are
 * purged sequentially, up to 200 per org, so minutes can pass between "this
 * device is eligible" and "this device is being deleted". Two things can change
 * in that window while `status` stays `decommissioned`:
 *
 *   - MOVE-ORG. The device now belongs to a different tenant, whose policy may
 *     say nothing about purging at all. Deleting it here destroys a device
 *     under a window its current owner never agreed to, and writes the audit
 *     row — the only surviving record — against the OLD org.
 *   - RESTORE THEN RE-REMOVE. `decommissioned_at` is refreshed to now, so the
 *     device is freshly removed and nowhere near the window; `status` is
 *     `decommissioned` again, so the status re-check waves it through.
 *
 * So both facts are re-read in the same statement that takes the lock, exactly
 * as `jobs/deviceBulkPurge.ts` re-derives ownership before its own purge. The
 * second `FOR UPDATE` the service then takes on this row in this transaction is
 * a no-op on a lock we already hold.
 *
 * Returns the skip reason, or `skip: null` plus the uninstall state when the
 * device was purged. Only
 * `DeviceLifecycleError` is translated; anything else propagates so the caller
 * can count it as a failure and report it — a deadlock or a constraint
 * violation is not a "skip".
 *
 * Exported so a test can prove the re-check directly, with a deliberately stale
 * cutoff, rather than trying to win a race against a whole sweep.
 */
export async function purgeOneRemovedDevice(
  candidate: RemovedDevicePurgeCandidate,
): Promise<RemovedDevicePurgeOutcome> {
  try {
    const outcome = await inSystemContext('removedDevicePurge.purgeOne', () =>
      db.transaction(async (tx): Promise<
        | { skip: RemovedDevicePurgeSkip }
        | { skip: null; screenshotStorageKeys: string[]; uninstallState: PurgeResult['uninstallState'] }
      > => {
        const rows = (await tx.execute(
          sql`SELECT org_id, decommissioned_at FROM devices WHERE id = ${candidate.deviceId} FOR UPDATE`,
        )) as unknown as Array<{ org_id: string; decommissioned_at: Date | string | null }>;
        const row = Array.isArray(rows) ? rows[0] : undefined;

        // Gone already (a concurrent purge, or a cascading org delete). Not an
        // error — the outcome this run wanted is the outcome that happened.
        if (!row) return { skip: 'NOT_FOUND' };
        if (row.org_id !== candidate.orgId) return { skip: 'ORG_CHANGED' };

        const stamp = row.decommissioned_at === null ? null : new Date(row.decommissioned_at);
        // `null` here means the removal time became unknown under the lock,
        // which is the same fail-closed answer the candidate query gives it.
        if (stamp === null || Number.isNaN(stamp.getTime())) return { skip: 'NO_LONGER_ELIGIBLE' };
        if (stamp.getTime() >= candidate.cutoff.getTime()) return { skip: 'NO_LONGER_ELIGIBLE' };

        // #8117 — under the devices row lock, so the key list is complete.
        const screenshotStorageKeys = await listDeviceScreenshotStorageKeys(tx, candidate.deviceId);
        // No `force`, ever: an unattended job does not get to decide that an
        // unconfirmed agent is fine to orphan (#11153).
        const purged = await purgeRemovedDevice(tx, candidate.deviceId);
        return { skip: null, screenshotStorageKeys, uninstallState: purged.uninstallState };
      }));
    if (outcome.skip !== null) return { skip: outcome.skip };
    // Committed (the system context is a top-level transaction). Never throws;
    // leftovers are retried by the screenshot orphan sweep.
    if (outcome.screenshotStorageKeys.length > 0) {
      await removeScreenshotFiles(outcome.screenshotStorageKeys, `removed-device purge device=${candidate.deviceId}`);
    }
    return { skip: null, uninstallState: outcome.uninstallState };
  } catch (err) {
    // Deliberately caught OUTSIDE the transaction so a DeviceLifecycleError
    // still rolls it back, exactly as before.
    if (err instanceof DeviceLifecycleError) return { skip: err.code };
    throw err;
  }
}

/**
 * Run the sweep once. Exported so the integration suite can drive it against
 * real Postgres without a Redis round trip.
 *
 * `now` is injectable so a test can assert the cutoff arithmetic rather than
 * the fact that some date was computed.
 */
export async function runRemovedDevicePurgeOnce(now: Date = new Date()): Promise<RemovedDevicePurgeSummary> {
  const startedAt = Date.now();

  // The org list comes from `organizations`, not a DISTINCT scan over
  // `devices` — same reasoning as eventLogRetention (#4343). Orgs are NOT
  // filtered by status: an archived org's removed devices still fall under its
  // retention policy.
  const orgRows = await inSystemContext('removedDevicePurge.orgList', () =>
    db.select({ orgId: organizations.id }).from(organizations));

  const summary: RemovedDevicePurgeSummary = {
    orgsChecked: orgRows.length,
    orgsWithPolicy: 0,
    orgsFailed: 0,
    orgsCapped: 0,
    purged: 0,
    skippedUninstallPending: 0,
    skippedUninstallNotConfirmed: 0,
    skippedBackupProtected: 0,
    skippedBackupHeld: 0,
    skippedRaced: 0,
    failed: 0,
    durationMs: 0,
  };

  for (const { orgId } of orgRows) {
    let days: number | null;
    try {
      days = await inSystemContext('removedDevicePurge.resolvePolicy', () =>
        getOrgPurgeRemovedAfterDays(orgId));
    } catch (err) {
      // Skip the org outright. Falling back to a default window here would
      // delete devices under a policy nobody could read — the one outcome this
      // job must never produce.
      console.error(
        `${LOG_PREFIX} Failed to resolve the device_lifecycle policy for org ${orgId}; SKIPPING the org — no devices will be purged for it this run:`,
        err,
      );
      captureException(err);
      summary.orgsFailed += 1;
      continue;
    }

    if (days === null) continue; // No policy, or explicitly off. Never purge.
    summary.orgsWithPolicy += 1;

    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    // Removed, past the window, with a known removal time. The gate is applied
    // on top of this for candidates and negated for the unconfirmed count, so
    // the two partition the same set.
    const pastWindow = and(
      eq(devices.orgId, orgId),
      eq(devices.status, 'decommissioned'),
      // Explicit even though `NULL < cutoff` is already NULL: a device
      // whose removal time is unknown must never be purged, and that has
      // to survive a future rewrite of the comparison.
      isNotNull(devices.decommissionedAt),
      lt(devices.decommissionedAt, cutoff),
    );

    // A snapshot of the device is under legal hold or inside its immutability
    // window: kept out of the candidates below, and counted after them.
    const snapshotHeld = sql`EXISTS (
            SELECT 1 FROM backup_snapshots bs
             WHERE bs.device_id = ${devices.id}
               AND (bs.legal_hold = true
                 OR (bs.is_immutable = true AND bs.immutable_until IS NOT NULL AND bs.immutable_until > now()))
          )`;

    let candidates: EligibleDevice[];
    try {
      candidates = await inSystemContext('removedDevicePurge.selectEligible', () =>
        db
          .select({
            id: devices.id,
            hostname: devices.hostname,
            decommissionedAt: devices.decommissionedAt,
          })
          .from(devices)
          // #11153 — only devices the purge could actually take: confirmed, or
          // still pending (refused below as UNINSTALL_PENDING, and back on a
          // later run). See the module doc for why this is not a per-row skip.
          // A device whose snapshots are under legal hold or inside their
          // immutability window is refused under the lock (BACKUP_PROTECTED);
          // left in the oldest-first, capped set it would be re-picked every
          // night ahead of devices that could go. Policy-level holds are only
          // visible to the locked check and are counted there.
          .where(and(pastWindow, purgeUninstallAttemptableSql(), sql`NOT ${snapshotHeld}`))
          // Oldest first: a capped org drains deterministically instead of
          // re-picking an arbitrary slice every night.
          .orderBy(asc(devices.decommissionedAt))
          .limit(REMOVED_DEVICE_PURGE_MAX_PER_ORG_PER_RUN));
    } catch (err) {
      console.error(`${LOG_PREFIX} Failed to select eligible devices for org ${orgId}:`, err);
      captureException(err);
      summary.orgsFailed += 1;
      continue;
    }

    // #11153 — the devices this run will NOT touch because their agent never
    // confirmed it was uninstalled. Reporting only: a failure here is logged
    // and the org is still purged, since the count changes nothing it does.
    try {
      const [row] = await inSystemContext('removedDevicePurge.countUnconfirmed', () =>
        db
          .select({ unconfirmedCount: sql<number>`count(*)::int` })
          .from(devices)
          .where(and(pastWindow, sql`NOT (${purgeUninstallAttemptableSql()})`)));
      const unconfirmed = Number(row?.unconfirmedCount ?? 0);
      if (unconfirmed > 0) {
        summary.skippedUninstallNotConfirmed += unconfirmed;
        console.warn(
          `${LOG_PREFIX} org ${orgId}: ${unconfirmed} removed device(s) past the ${days}-day window were NOT purged because their agent never confirmed it was uninstalled; delete them from the device page to override.`,
        );
      }
    } catch (err) {
      console.error(`${LOG_PREFIX} Failed to count unconfirmed-uninstall devices for org ${orgId}:`, err);
      captureException(err);
    }

    // The devices kept out of the candidates for a held snapshot. Reporting
    // only, like the count above.
    try {
      const [row] = await inSystemContext('removedDevicePurge.countHeld', () =>
        db
          .select({ heldCount: sql<number>`count(*)::int` })
          .from(devices)
          .where(and(pastWindow, purgeUninstallAttemptableSql(), snapshotHeld)));
      const held = Number(row?.heldCount ?? 0);
      if (held > 0) {
        summary.skippedBackupHeld += held;
        console.warn(
          `${LOG_PREFIX} org ${orgId}: ${held} removed device(s) past the ${days}-day window were NOT purged because a backup snapshot of the device is under legal hold or still immutable.`,
        );
      }
    } catch (err) {
      console.error(`${LOG_PREFIX} Failed to count held-backup devices for org ${orgId}:`, err);
      captureException(err);
    }

    if (candidates.length === REMOVED_DEVICE_PURGE_MAX_PER_ORG_PER_RUN) {
      summary.orgsCapped += 1;
      console.warn(
        `${LOG_PREFIX} org ${orgId} filled the per-run cap of ${REMOVED_DEVICE_PURGE_MAX_PER_ORG_PER_RUN}; more removed devices remain past its ${days}-day window and will be purged on subsequent runs.`,
      );
    }

    let purgedThisOrg = 0;

    for (const candidate of candidates) {
      let outcome: RemovedDevicePurgeOutcome;
      try {
        outcome = await purgeOneRemovedDevice({
          deviceId: candidate.id,
          orgId,
          // The SAME cutoff the candidate query used, re-applied under the
          // lock. Recomputing it from a fresh `now()` would let a long run
          // widen its own window as it goes.
          cutoff,
        });
      } catch (err) {
        // One device's failure must not abort the org, let alone the run.
        console.error(`${LOG_PREFIX} Unexpected error purging device ${candidate.id} (org ${orgId}):`, err);
        captureException(err);
        summary.failed += 1;
        continue;
      }

      const code = outcome.skip;
      if (code === 'UNINSTALL_PENDING') {
        // Expected and self-healing: the agent uninstall is still collectable,
        // so the device comes back around on a later run once it completes.
        summary.skippedUninstallPending += 1;
        continue;
      }
      if (code === 'UNINSTALL_NOT_CONFIRMED') {
        // Its state changed between the candidate query and the lock (for
        // example a pending uninstall expired). Same skip as the count above.
        summary.skippedUninstallNotConfirmed += 1;
        continue;
      }
      if (code === 'BACKUP_PROTECTED') {
        summary.skippedBackupProtected += 1;
        console.warn(
          `${LOG_PREFIX} org ${orgId}: removed device ${candidate.id} was not purged because its backups are under legal hold or inside an immutability window`,
        );
        continue;
      }
      if (code !== null) {
        // NOT_REMOVED / NOT_FOUND / ORG_CHANGED / NO_LONGER_ELIGIBLE — restored,
        // moved, re-removed or already deleted between the SELECT and the lock.
        // Something else beat the job to the row; none of it is an error.
        summary.skippedRaced += 1;
        continue;
      }

      summary.purged += 1;
      purgedThisOrg += 1;

      try {
        await createAuditLog({
          orgId,
          actorType: 'system',
          // `audit_logs.actor_id` is `uuid NOT NULL`, so the job name cannot go
          // here (the plan's `'removed-device-purge'` would fail
          // string_to_uuid). Same convention as every other scheduled writer:
          // the anonymous system actor, with the job named in `details.job`.
          actorId: ANONYMOUS_ACTOR_ID,
          action: 'device.permanent_delete',
          resourceType: 'device',
          resourceId: candidate.id,
          resourceName: candidate.hostname ?? candidate.id,
          details: {
            job: 'removed-device-purge',
            // What distinguishes this row from a human's Permanently Delete.
            retentionPolicy: true,
            purgeRemovedAfterDays: days,
            decommissionedAt: candidate.decommissionedAt?.toISOString() ?? null,
            // #11153 — the job never forces; this is the state that allowed it.
            force: false,
            uninstallState: outcome.uninstallState,
          },
          result: 'success',
          initiatedBy: 'schedule',
        });
      } catch (err) {
        // The deletion has already committed. Nothing here may turn a completed
        // destructive operation into a failed one — but it must be loud, since
        // this row was the only record of it.
        console.error(`${LOG_PREFIX} audit write failed for purged device ${candidate.id}:`, err);
        captureException(err);
      }
    }

    if (purgedThisOrg > 0) {
      // #2728 — the per-org agent rate limit is sized from a cached enrolled
      // device count. Once per org, not per device: the cache key is the org's.
      try {
        await invalidateOrgDeviceCount(getRedis(), orgId);
      } catch (err) {
        console.error(`${LOG_PREFIX} device-count cache invalidation failed for org ${orgId}:`, err);
      }
    }
  }

  summary.durationMs = Date.now() - startedAt;

  console.log(
    `${LOG_PREFIX} Purged ${summary.purged} removed devices across ${summary.orgsWithPolicy}/${summary.orgsChecked} orgs ` +
    `(uninstall-pending=${summary.skippedUninstallPending}, uninstall-not-confirmed=${summary.skippedUninstallNotConfirmed}, backup-protected=${summary.skippedBackupProtected}, backup-held=${summary.skippedBackupHeld}, raced=${summary.skippedRaced}, ` +
    `failed=${summary.failed}, orgs-skipped=${summary.orgsFailed}, orgs-capped=${summary.orgsCapped}) in ${summary.durationMs}ms`,
  );

  // A capped, failed or skipped org certainly still has eligible devices, so
  // all three count as an incomplete drain — otherwise a run in which every
  // policy lookup threw publishes a fresh last-run stamp and a clean 0.
  const incomplete =
    summary.orgsCapped > 0 || summary.orgsFailed > 0 || summary.failed > 0;
  recordRetentionRun('removed_device_purge', { rowsDeleted: summary.purged, incomplete });

  return summary;
}

export function createRemovedDevicePurgeWorker(): Worker {
  return new Worker(
    QUEUE_NAME,
    // The job carries no payload: the sweep reads every org's policy itself.
    () => runRemovedDevicePurgeOnce(),
    {
      connection: getBullMQConnection(),
      // The cascade takes wide row locks across ~40 tables; two of these racing
      // is contention for no throughput win.
      concurrency: 1,
    },
  );
}

export async function initializeRemovedDevicePurge(): Promise<void> {
  try {
    purgeWorker = createRemovedDevicePurgeWorker();
    attachWorkerObservability(purgeWorker, 'removedDevicePurge');

    purgeWorker.on('error', (error) => {
      console.error(`${LOG_PREFIX} Worker error:`, error);
      captureException(error);
    });

    const queue = getRemovedDevicePurgeQueue();

    // Drop stale repeatable entries first: a changed cadence would otherwise
    // leave BOTH registrations live and run the sweep twice a day.
    const existingJobs = await queue.getRepeatableJobs();
    for (const job of existingJobs) {
      await queue.removeRepeatableByKey(job.key);
    }

    await queue.add(
      'purge',
      {},
      {
        // Daily at a registry-allocated slot. NOT `every: 24h` — BullMQ anchors
        // `every` to the Unix epoch, so every 24h job fires at 00:00:00.000 UTC
        // together (see jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('removed-device-purge') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 },
      },
    );

    console.log(`${LOG_PREFIX} Retention worker initialized`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to initialize:`, error);
    throw error;
  }
}

export async function shutdownRemovedDevicePurge(): Promise<void> {
  if (purgeWorker) {
    await purgeWorker.close();
    purgeWorker = null;
  }
  if (purgeQueue) {
    await purgeQueue.close();
    purgeQueue = null;
  }
}

export const __testOnly = { QUEUE_NAME };
