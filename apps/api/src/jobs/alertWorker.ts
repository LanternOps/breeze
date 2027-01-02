/**
 * Alert Evaluation Worker
 *
 * BullMQ worker that evaluates device metrics against alert rules.
 * Runs on a schedule and processes devices in batches.
 */

import { Queue, Worker, Job } from 'bullmq';
import * as dbModule from '../db';
import { devices, organizations } from '../db/schema';
import { eq, and, gt, desc, asc, inArray } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import {
  evaluateDeviceAlerts,
  evaluateOfflineBackupAlertsForDevice,
  checkAllAutoResolve,
} from '../services/alertService';
import { bullmqJobId, isReusableState } from '../services/bullmqUtils';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { attachWorkerObservability } from './workerObservability';
import { envInt } from '../utils/envInt';
import { getDbPoolMax } from '../db/poolSize';
import { breezeRole } from '../config/env';
import { captureException } from '../services/sentry';
import {
  evaluateNetworkCheckAlertsForOrg,
  selectNetworkCheckOrgIds,
} from '../services/monitors/networkCheckAlertSweep';
import { evaluateDiskRunwayAlertsForOrg } from '../services/monitors/diskRunway/orgSweep';
import { recoverAlertNotices } from '../services/alertNotices/recovery';
import { drainSubjectAlertOutbox } from '../services/subjectAlertOutbox';
import { alertEligibleDeviceCondition, alertEligibleOrgCondition } from '../services/alertSweepEligibility';
import { selectDevicesWithAlertWork, selectOfflineDevicesWithBackupMonitor, sweptOnlineDeviceCondition } from '../services/alertSweepScope';
import { clearEndedBackupCoverage } from '../services/backupCoverage';
import { trackAlertOutboxStaging } from '../services/alertOutboxStaging';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>, label?: string): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn, label) : fn();
};

// Queue name
const ALERT_QUEUE = 'alert-evaluation';
const ON_DEMAND_ALERT_DEDUPE_WINDOW_MS = 30 * 1000;

/**
 * #10859 — worker concurrency, sized against the request pool.
 *
 * An evaluate-device job opens its contexts one after another, never nested:
 * the evaluator's prelude (rule lookup and open-episode read), the re-arm
 * cursor read when an evidence rule applies, one per rule, one per monitor it
 * detaches, then the outbox drain when the evaluation staged something
 * (#13610, #13616). It holds one pooled connection at a time, so this number
 * bounds the alert worker's peak pool occupancy. The default depends on the
 * process role (`breezeRole()`):
 *   - `all` (or `api`): the worker shares the pool with heartbeats and
 *     requests, so it gets a quarter of DB_POOL_MAX (min 1) and can never
 *     starve them. The old hardcoded 10 was half of a 20-connection pool.
 *   - `worker`: a dedicated worker process has its own pool and no request
 *     traffic to protect, so it gets half of DB_POOL_MAX (min 1). A quarter
 *     would only cut its throughput.
 * `ALERT_WORKER_CONCURRENCY` overrides either default; zero, negative or
 * unparseable values fall back to the default.
 */
export function resolveAlertWorkerConcurrency(): number {
  const divisor = breezeRole() === 'worker' ? 2 : 4;
  const fallback = Math.max(1, Math.floor(getDbPoolMax() / divisor));
  const configured = envInt('ALERT_WORKER_CONCURRENCY', fallback);
  return configured > 0 ? configured : fallback;
}

const EVALUATE_ALL_INTERVAL_MS = 60 * 1000;
const DEFAULT_STAGGER_WINDOW_MS = 50 * 1000;
// Keep every staggered job due before the next evaluate-all tick.
const MAX_STAGGER_WINDOW_MS = EVALUATE_ALL_INTERVAL_MS - 1000;

/**
 * #10859 — how far across the 60 s tick evaluate-all spreads the fleet's
 * evaluate-device jobs. `ALERT_WORKER_STAGGER_WINDOW_MS` overrides the 50 s
 * default; it is clamped to [0, 59 s], and 0 restores the old enqueue-all-now
 * behaviour.
 */
export function resolveAlertStaggerWindowMs(): number {
  const configured = envInt('ALERT_WORKER_STAGGER_WINDOW_MS', DEFAULT_STAGGER_WINDOW_MS);
  return Math.min(Math.max(0, configured), MAX_STAGGER_WINDOW_MS);
}

/**
 * The device's fixed offset within the window: a 32-bit FNV-1a hash of its id,
 * modulo the window. A hash rather than the device's position in the sweep
 * means a device keeps the same slot on every tick, so it is evaluated about
 * every 60 s, and a device joining or leaving the fleet does not move anyone
 * else's slot.
 */
export function evaluateDeviceStaggerDelayMs(deviceId: string, windowMs: number): number {
  if (windowMs <= 0) return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < deviceId.length; i++) {
    hash ^= deviceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % windowMs;
}

/** An online device that was not seen for this long is not evaluated by the per-minute sweep. */
const RECENT_CONTACT_MS = 5 * 60 * 1000;
const OFFLINE_BACKUP_SWEEP_MS = 15 * 60 * 1000;
/** Done well before the next sweep. */
const OFFLINE_BACKUP_SPREAD_MS = 10 * 60 * 1000;

// Singleton queue instance
let alertQueue: Queue | null = null;

/**
 * Get or create the alert evaluation queue
 */
export function getAlertQueue(): Queue {
  if (!alertQueue) {
    // Instrumented so an enqueue made from inside a held DB context trips the
    // #1105 tripwire instead of silently pinning a pooled connection. The bare
    // `new Queue` that used to be here left this queue outside the tripwire's
    // (still incrementally adopted) coverage, so the evaluate-all addBulk hold
    // — BREEZE-9, ~5s every 60s — had to be found by hand from Sentry (#3216).
    alertQueue = createInstrumentedQueue(ALERT_QUEUE);
  }
  return alertQueue;
}

// Job data types
interface EvaluateAllJobData {
  type: 'evaluate-all';
}

interface EvaluateDeviceJobData {
  type: 'evaluate-device';
  deviceId: string;
  orgId: string;
  /**
   * #13616 — set by a sweep tick whose fleet-wide outbox drain left a backlog
   * or failed: drain this device's outbox after the evaluation even when the
   * evaluation staged nothing, as every job did before.
   */
  drainOutbox?: boolean;
}

interface AutoResolveJobData {
  type: 'auto-resolve';
  orgId?: string;
}

/**
 * #6353 — one per org that runs at least one managed `network_check`. A
 * network check has ONE verdict per org, evaluated on its alert device whether
 * that device is online or not, so it cannot ride the per-device fan-out.
 */
interface EvaluateNetworkChecksJobData {
  type: 'evaluate-network-checks';
  orgId: string;
}

/**
 * #13090 — one per org and day, enqueued by the stored-forecast hook
 * (`services/monitors/diskRunway/forecastHook.ts`) after that org's nightly
 * volume forecasts are written. `today` is the day the forecast scan ran for.
 */
interface EvaluateDiskRunwayJobData {
  type: 'evaluate-disk-runway';
  orgId: string;
  today: string;
}

/** #13899 — the sweep over devices that are not online, for backup monitors only. */
interface EvaluateOfflineBackupsJobData {
  type: 'evaluate-offline-backups';
}

/** A type of its own, so that a worker of an older release never runs every rule on an offline device. */
interface EvaluateOfflineBackupDeviceJobData {
  type: 'evaluate-offline-backup-device';
  deviceId: string;
}

type AlertJobData =
  | EvaluateOfflineBackupsJobData
  | EvaluateOfflineBackupDeviceJobData
  | EvaluateAllJobData
  | EvaluateDeviceJobData
  | AutoResolveJobData
  | EvaluateNetworkChecksJobData
  | EvaluateDiskRunwayJobData;

/**
 * Create the alert evaluation worker
 */
export function createAlertWorker(): Worker<AlertJobData> {
  return new Worker<AlertJobData>(
    ALERT_QUEUE,
    async (job: Job<AlertJobData>) => {
      const data = job.data;

      switch (data.type) {
        case 'evaluate-all':
          // Deliberately NOT wrapped. `processEvaluateAll` self-manages its DB
          // context: it reads each fleet page inside a SHORT system context that
          // closes before that page's Redis fan-out. A blanket wrap here pinned a
          // pooled connection idle-in-transaction for the entire ~5s enqueue loop
          // on every 60s cycle (#1105 / BREEZE-9, #3216). Mirrors
          // monitorWorker's `monitor-scheduler` and securityPostureWorker's
          // `scan-orgs`, which are structurally the same fan-out job.
          return await processEvaluateAll(data);

        case 'evaluate-device': {
          // #10859 — deliberately NOT wrapped. `evaluateDeviceAlerts` opens one
          // short system context per unit of work (the prelude with the rule
          // lookup and open-episode read, the re-arm cursor read, each rule,
          // each detach). A wrapper
          // here would make each of those JOIN one transaction held across all
          // of the device's rules: 2–6 s per device on a partner-wide monitor
          // set, ~850 times an hour, which pinned the request pool and queued
          // agent heartbeats behind it.
          const { result, staged } = await trackAlertOutboxStaging(() => processEvaluateDevice(data));
          // W03 Task 10 — drain the committed outbox only after every one of
          // this device's evaluation transactions has committed. #13616 —
          // and only when the evaluation staged something
          // (`alertOutboxStaging.ts`): otherwise the drain's four or more
          // transactions find nothing. Envelopes left from an earlier crash
          // or failed publish are retried by the fleet-wide drain at the
          // start of every evaluate-all tick (one batch per step per tick).
          // When that drain leaves a backlog or fails, the tick sets
          // `drainOutbox` and this job drains its device regardless.
          if (staged || data.drainOutbox) await drainSubjectAlertOutbox(data.deviceId);
          return result;
        }

        // Neither is wrapped, like their counterparts above.
        case 'evaluate-offline-backups':
          return await processEvaluateOfflineBackups();

        case 'evaluate-offline-backup-device': {
          const { result, staged } = await trackAlertOutboxStaging(() => evaluateOfflineBackupAlertsForDevice(data.deviceId));
          if (staged) await drainSubjectAlertOutbox(data.deviceId);
          return { deviceId: data.deviceId, alertsCreated: result.length };
        }

        case 'auto-resolve':
          return await runWithSystemDbAccess(() => processAutoResolve(data));

        case 'evaluate-network-checks':
          // Same wrapper as evaluate-device: reads AND writes (alerts, episodes),
          // no Redis I/O inside.
          return await runWithSystemDbAccess(() => processEvaluateNetworkChecks(data));

        case 'evaluate-disk-runway':
          // #10859 — deliberately NOT wrapped, like evaluate-device: the org
          // sweep opens its own short system contexts (gate, retirement,
          // candidates, then each device's rules) and drains the subject outbox
          // after each device commits, which it refuses to do inside a context.
          return await processEvaluateDiskRunway(data);

        default:
          throw new Error(`Unknown job type: ${(data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: resolveAlertWorkerConcurrency(),
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

/**
 * Process evaluate-all job
 * Pages through the online devices and queues an evaluation for each one
 * that has something to evaluate (#13616): for every page, one read
 * (`selectDevicesWithAlertWork`, its own short context) keeps the devices with
 * a candidate rule or an open monitor episode. A device without either is
 * not enqueued; its evaluation would only have read. Nothing is cached
 * across ticks, so a rule, monitor or policy assigned since is seen by the
 * next tick.
 *
 * #1105 CONTRACT (BREEZE-9 / #3216): this function must be called with NO DB
 * context open — the worker handler intentionally does not wrap it. It opens one
 * short-lived system context per DB read and lets each close before the Redis
 * fan-out for that page runs, so no pooled connection is ever held
 * idle-in-transaction across `queue.addBulk`. Wrapping the whole call in
 * `withSystemDbAccessContext` re-creates the original bug: nested
 * `withDbAccessContext` calls short-circuit to the ambient transaction, so every
 * read below would silently rejoin the outer context and the enqueue loop would
 * again pin a connection for the full ~5s sweep.
 *
 * Pagination therefore spans transactions. That is intentional and safe: the
 * keyset cursor (`devices.id` ascending) stays stable, `recentThreshold` is
 * computed once so the eligibility window does not drift between pages, and a
 * device whose status flips mid-sweep is simply picked up on the next 60s cycle.
 */
export async function processEvaluateAll(_data: EvaluateAllJobData): Promise<{
  queued: number;
  /** #13616 — online devices not enqueued: nothing to evaluate this tick. */
  skipped: number;
  /** #13616 — the fleet-wide outbox drain left a backlog or failed; device jobs drain this tick. */
  outboxBacklog: boolean;
  /** #6353 — orgs handed to the device-independent network_check sweep. */
  networkCheckOrgsQueued: number;
  /** #10859 — due alert jobs with no free worker when this tick started (0 = keeping up). */
  pendingFromPreviousTick?: number;
  durationMs: number;
}> {
  const startTime = Date.now();

  // W03 Task 10 — retry undelivered subject-alert publication on the minute
  // tick even when no online device is selected below, so a crash between an
  // evaluation's commit and its dispatch does not strand an alert forever.
  //
  // #13616 — device jobs drain only when their evaluation staged something,
  // so this drain is also the only retry for envelopes a failed publish left
  // behind, one batch per step per tick. When it claims a full batch, or
  // fails, more may be waiting than it can clear: this tick's device jobs are
  // then marked to drain their own device, as every job did before. (Rows
  // whose publish keeps failing can hold a full batch, and so this mark, on
  // for as long as they fail; the warning below is the signal.)
  let outboxBacklog = false;
  try {
    outboxBacklog = (await drainSubjectAlertOutbox()).backlog;
  } catch (error) {
    outboxBacklog = true;
    captureException(error, undefined, { errorId: 'subject-alert-outbox-drain-failed' });
    console.error('[AlertWorker] Subject outbox drain failed', error);
  }
  if (outboxBacklog) {
    console.warn('[AlertWorker] Alert outbox has a backlog; device evaluations will drain their own device this tick');
  }

  // Notices that should have gone out by now (services/alertNotices). After the
  // drain, so an alert whose event was only just published is not taken for lost.
  await recoverAlertNotices();

  // Per-run cap from configuration only (default 5000; 0 means "unlimited per
  // run"). Nothing in the job payload can change it.
  const cap = envInt('ALERT_WORKER_MAX_DEVICES_PER_RUN', 5000);
  const chunkSize = Math.max(1, envInt('ALERT_WORKER_CHUNK_SIZE', 500));
  const staggerWindowMs = resolveAlertStaggerWindowMs();

  // Get all active organizations.
  //
  // Quick Support exclusion: the hidden per-partner Quick Support org and the
  // ephemeral devices inside it are a stranger's personal machine borrowed for a
  // single ~20-minute session. That org stays inside technicians' accessibleOrgIds
  // for RLS reasons, so it is NOT filtered out for us — every fleet sweep has to
  // exclude it explicitly. Alert evaluation is the path that pages on-call staff,
  // so ephemeral devices are excluded at both the org and the device level.
  const orgs = await runWithSystemDbAccess(async () =>
    db
      .select({ id: organizations.id })
      .from(organizations)
      // Live org, not Quick Support, not the holding org (parked devices
      // raise no alerts): the one definition the evaluator re-checks.
      .where(alertEligibleOrgCondition())
  );

  if (orgs.length === 0) {
    return { queued: 0, skipped: 0, outboxBacklog, networkCheckOrgsQueued: 0, durationMs: Date.now() - startTime };
  }

  const orgIds = orgs.map(o => o.id);

  // Devices considered "active" for evaluation: online + reported metrics in the last 5 min
  const recentThreshold = new Date(Date.now() - RECENT_CONTACT_MS);

  // Paginate through eligible devices using id as a stable cursor. This avoids the
  // silent 100-device truncation that was the prior shape and lets the worker
  // cover the whole fleet on each run when env caps allow.
  const queue = getAlertQueue();
  let totalQueued = 0;
  // Devices read from the fleet; the per-run cap counts these, as before.
  let totalScanned = 0;
  // Devices the chunk read proved have nothing to evaluate this tick.
  let totalSkipped = 0;
  let cursor: string | null = null;

  // #10859 — sweep jobs are keyed by device, so a device whose previous
  // evaluation is still waiting, delayed or running is silently skipped by
  // BullMQ this tick. Make that visible: a job still waiting for a worker when
  // a new tick starts means the worker is not keeping up with the fleet.
  const pendingFromPreviousTick = await countPendingAlertJobs(queue);
  if (pendingFromPreviousTick > 0) {
    console.warn(
      `[AlertWorker] ${pendingFromPreviousTick} alert jobs still pending from the previous tick; `
      + 'devices with a pending evaluation are skipped this tick. '
      + `Raise ALERT_WORKER_CONCURRENCY (now ${resolveAlertWorkerConcurrency()}) if this persists.`
    );
  }

  while (true) {
    const remaining = cap > 0 ? Math.max(0, cap - totalScanned) : chunkSize;
    if (cap > 0 && remaining === 0) {
      console.warn(`[AlertWorker] Hit ALERT_WORKER_MAX_DEVICES_PER_RUN=${cap}; remainder will be picked up next run`);
      break;
    }

    const limit = Math.min(chunkSize, remaining || chunkSize);

    const conditions = [
      inArray(devices.orgId, orgIds),
      alertEligibleDeviceCondition(),
      sweptOnlineDeviceCondition(recentThreshold)
    ];
    if (cursor) conditions.push(gt(devices.id, cursor));

    // Page read inside its own system context, which CLOSES before the addBulk
    // below (#1105).
    const chunk = await runWithSystemDbAccess(async () =>
      db
        .select({ id: devices.id, orgId: devices.orgId })
        .from(devices)
        .where(and(...conditions))
        .orderBy(asc(devices.id))
        .limit(limit)
    );

    if (chunk.length === 0) break;
    totalScanned += chunk.length;
    cursor = chunk[chunk.length - 1]!.id;

    // #13616 — keep only the devices whose evaluation could act, in one read
    // for the page, in its own context that closes before the enqueue. The
    // catch is outside that context, so a failure raised at COMMIT is caught
    // too. A failed read enqueues the whole page, as every tick did before.
    let toEnqueue = chunk;
    try {
      const withWork = await runWithSystemDbAccess(
        () => selectDevicesWithAlertWork(chunk.map((device) => device.id)),
        'alertSweep.chunkWork',
      );
      toEnqueue = chunk.filter((device) => withWork.has(device.id));
    } catch (error) {
      console.error(
        `[AlertWorker] Could not read which of ${chunk.length} devices have alert work; enqueueing all of them:`,
        error,
      );
      captureException(error, undefined, { errorId: 'alert-sweep-chunk-work-read-failed', devices: String(chunk.length) });
    }
    totalSkipped += chunk.length - toEnqueue.length;

    // #10859 — spread across the tick instead of landing the whole fleet on
    // the pool at once, and keyed by device: while a device's previous sweep
    // job is still waiting, delayed or running, BullMQ ignores the duplicate
    // id, so a fleet the worker cannot keep up with does not pile up an
    // unbounded backlog. The id must free up as soon as the job ends, failed
    // or not, or every later enqueue for that device would be dropped.
    const jobs = toEnqueue.map(device => ({
      name: 'evaluate-device',
      data: {
        type: 'evaluate-device' as const,
        deviceId: device.id,
        orgId: device.orgId,
        ...(outboxBacklog ? { drainOutbox: true } : {}),
      },
      opts: {
        jobId: bullmqJobId('alert-sweep-device', device.id),
        delay: evaluateDeviceStaggerDelayMs(device.id, staggerWindowMs),
        removeOnComplete: true,
        removeOnFail: true,
      }
    }));

    if (jobs.length > 0) {
      await queue.addBulk(jobs);
      totalQueued += jobs.length;
    }

    if (chunk.length < limit) break; // last partial chunk
  }

  if (totalScanned === 0) {
    console.log('[AlertWorker] No active devices with recent metrics');
  } else {
    console.log(
      `[AlertWorker] Queued ${totalQueued} device evaluations; ${totalSkipped} of ${totalScanned} online devices had nothing to evaluate`,
    );
  }

  // #6353 — the device-independent network_check sweep: one job per org that
  // runs a managed check, regardless of how many (or whether any) of its
  // devices are online. Same #1105 shape as the pages above: the read in its
  // own short system context, the enqueue after it closes. Two extra reads per
  // evaluate-all tick (managed rows, their orgs) when any managed check exists;
  // one when none does.
  //
  // Isolated from the device fan-out above, which has already been enqueued: a
  // failure here must not fail the whole evaluate-all job and have BullMQ
  // re-run (and re-enqueue) the fleet's device evaluations on retry.
  let networkCheckOrgsQueued = 0;
  try {
    const networkCheckOrgIds = await runWithSystemDbAccess(() => selectNetworkCheckOrgIds());
    if (networkCheckOrgIds.length > 0) {
      await queue.addBulk(
        networkCheckOrgIds.map((orgId) => ({
          name: 'evaluate-network-checks',
          data: { type: 'evaluate-network-checks' as const, orgId },
        }))
      );
      console.log(`[AlertWorker] Queued ${networkCheckOrgIds.length} network-check org evaluations`);
    }
    networkCheckOrgsQueued = networkCheckOrgIds.length;
  } catch (error) {
    console.error('[AlertWorker] Failed to queue network-check org evaluations; they will be retried next tick:', error);
    captureException(error, undefined, { area: 'monitors', issue: 'network_check_sweep_enqueue_failed' });
  }

  return {
    queued: totalQueued,
    skipped: totalSkipped,
    outboxBacklog,
    networkCheckOrgsQueued,
    pendingFromPreviousTick,
    durationMs: Date.now() - startTime
  };
}

/**
 * #13899 — a backup monitor is about what did NOT happen, so it must also hold
 * for a server that is switched off. Pages through the servers the per-minute
 * sweep leaves out and queues a backup-only evaluation for each. Same #1105
 * contract as `processEvaluateAll`: no context is held across the enqueue.
 */
export async function processEvaluateOfflineBackups(): Promise<{ queued: number }> {
  const recentThreshold = new Date(Date.now() - RECENT_CONTACT_MS);
  const limit = Math.max(1, envInt('ALERT_WORKER_CHUNK_SIZE', 500));
  const queue = getAlertQueue();
  // The evaluations below and the per-minute sweep read what this clears.
  await clearEndedBackupCoverage().catch((error) => {
    console.error('[AlertWorker] Clearing ended backup coverage failed:', error);
    captureException(error, undefined, { errorId: 'backup-coverage-clear-failed' });
  });
  let queued = 0;
  let after: string | null = null;
  for (;;) {
    const page: Array<{ id: string }> = await runWithSystemDbAccess(
      () => selectOfflineDevicesWithBackupMonitor(recentThreshold, { after, limit }),
      'alertSweep.offlineBackups',
    );
    if (page.length > 0) {
      await queue.addBulk(page.map((device) => ({
        name: 'evaluate-offline-backup-device',
        data: { type: 'evaluate-offline-backup-device' as const, deviceId: device.id },
        opts: {
          // Keyed by device and freed at the end, as the per-minute sweep does.
          jobId: bullmqJobId('alert-offline-backup', device.id),
          delay: evaluateDeviceStaggerDelayMs(device.id, OFFLINE_BACKUP_SPREAD_MS),
          removeOnComplete: true,
          removeOnFail: true,
        },
      })));
      queued += page.length;
    }
    if (page.length < limit) return { queued };
    after = page[page.length - 1]!.id;
  }
}

/**
 * Process evaluate-disk-runway job (#13090): the nightly `disk_runway` pass for
 * one org. Rejects when the pass cannot read the org (BullMQ retries it).
 */
async function processEvaluateDiskRunway(data: EvaluateDiskRunwayJobData): Promise<{
  orgId: string;
  today: string;
  gated: boolean;
  candidates: number;
  devicesEvaluated: number;
  devicesFailed: number;
  retired: number;
  alertsCreated: number;
  durationMs: number;
}> {
  const startTime = Date.now();
  const outcome = await evaluateDiskRunwayAlertsForOrg(data.orgId, data.today);
  // Each failure was reported individually; this is the per-org summary an
  // operator can grep for.
  const summary =
    `Disk runway pass for org ${data.orgId} (${data.today}) ran short: ` +
    `candidates=${outcome.candidates}, devicesEvaluated=${outcome.devicesEvaluated}, ` +
    `devicesFailed=${outcome.devicesFailed}, retirementFailed=${outcome.retirementFailed}, ` +
    `drainsFailed=${outcome.drainsFailed}`;
  // A failed device or retirement fails the job, so BullMQ's retries run the
  // pass again (it is idempotent: open alerts dedupe per rule, device and
  // volume). A failed drain alone does not: the minute drain publishes it.
  if (outcome.devicesFailed > 0 || outcome.retirementFailed) {
    throw new Error(summary);
  }
  if (outcome.drainsFailed > 0) console.warn(`[AlertWorker] ${summary}`);
  return {
    orgId: data.orgId,
    today: data.today,
    gated: outcome.gated,
    candidates: outcome.candidates,
    devicesEvaluated: outcome.devicesEvaluated,
    devicesFailed: outcome.devicesFailed,
    retired: outcome.retired,
    alertsCreated: outcome.alertIds.length,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Jobs that are due but have no free worker: the only state more concurrency
 * would drain. Not `delayed`: that always holds the next `repeat:` placeholder
 * per scheduler, plus staggered jobs whose slot has not come up. A worker's
 * fetch promotes every due delayed job to `waiting` (up to 1000 a call), and
 * this code runs just after such a fetch, so overdue jobs are already counted
 * here. Not `active`: those already have a worker, and include this
 * evaluate-all plus auto-resolve, which fires on the same minute every other
 * tick. Best-effort: a Redis error reads as 0 and never fails the sweep.
 */
async function countPendingAlertJobs(queue: Queue): Promise<number> {
  try {
    const counts = await queue.getJobCounts('waiting');
    return counts.waiting ?? 0;
  } catch (error) {
    console.warn('[AlertWorker] Could not read alert queue backlog:', error);
    return 0;
  }
}

/**
 * Process evaluate-network-checks job (#6353)
 * Evaluates every managed network_check running for one org, once each, on
 * the check's alert device — online or not.
 */
async function processEvaluateNetworkChecks(data: EvaluateNetworkChecksJobData): Promise<{
  orgId: string;
  checks: number;
  devicesEvaluated: number;
  alertsCreated: number;
  durationMs: number;
}> {
  const startTime = Date.now();

  try {
    const outcome = await evaluateNetworkCheckAlertsForOrg(data.orgId);

    if (outcome.alertIds.length > 0) {
      console.log(
        `[AlertWorker] Created ${outcome.alertIds.length} network-check alerts for org ${data.orgId} ` +
        `(checks=${outcome.checks}, devices=${outcome.devicesEvaluated}, withoutDevice=${outcome.checksWithoutDevice})`
      );
    }
    // A short run is a health signal even when it created nothing: each
    // failure was already reported to Sentry individually, this is the per-tick
    // summary an operator can grep for.
    if (outcome.checksFailed > 0 || outcome.devicesFailed > 0) {
      console.warn(
        `[AlertWorker] Network-check sweep for org ${data.orgId} ran short: ` +
        `checks=${outcome.checks}, checksFailed=${outcome.checksFailed}, devicesFailed=${outcome.devicesFailed}, ` +
        `devicesEvaluated=${outcome.devicesEvaluated}, withoutDevice=${outcome.checksWithoutDevice}`
      );
    }

    return {
      orgId: data.orgId,
      checks: outcome.checks,
      devicesEvaluated: outcome.devicesEvaluated,
      alertsCreated: outcome.alertIds.length,
      durationMs: Date.now() - startTime
    };
  } catch (error) {
    console.error(`[AlertWorker] Error evaluating network checks for org ${data.orgId}:`, error);
    throw error;
  }
}

/**
 * Process evaluate-device job
 * Evaluates all applicable rules for a single device
 */
async function processEvaluateDevice(data: EvaluateDeviceJobData): Promise<{
  deviceId: string;
  alertsCreated: number;
  durationMs: number;
}> {
  const startTime = Date.now();

  try {
    const alertIds = await evaluateDeviceAlerts(data.deviceId);

    if (alertIds.length > 0) {
      console.log(`[AlertWorker] Created ${alertIds.length} alerts for device ${data.deviceId}`);
    }

    return {
      deviceId: data.deviceId,
      alertsCreated: alertIds.length,
      durationMs: Date.now() - startTime
    };
  } catch (error) {
    console.error(`[AlertWorker] Error evaluating device ${data.deviceId}:`, error);
    throw error;
  }
}

/**
 * Process auto-resolve job
 * Checks all active alerts for auto-resolution
 */
async function processAutoResolve(data: AutoResolveJobData): Promise<{
  resolved: number;
  durationMs: number;
}> {
  const startTime = Date.now();

  try {
    const resolvedCount = await checkAllAutoResolve(data.orgId);

    if (resolvedCount > 0) {
      console.log(`[AlertWorker] Auto-resolved ${resolvedCount} alerts`);
    }

    return {
      resolved: resolvedCount,
      durationMs: Date.now() - startTime
    };
  } catch (error) {
    console.error('[AlertWorker] Error in auto-resolve:', error);
    throw error;
  }
}

/**
 * Schedule repeatable jobs for alert evaluation
 */
async function scheduleAlertJobs(): Promise<void> {
  const queue = getAlertQueue();

  // Remove any existing repeatable jobs first
  const existingJobs = await queue.getRepeatableJobs();
  for (const job of existingJobs) {
    await queue.removeRepeatableByKey(job.key);
  }

  // Schedule evaluate-all every 60 seconds
  await queue.add(
    'evaluate-all',
    { type: 'evaluate-all' },
    {
      repeat: {
        every: 60 * 1000 // Every 60 seconds
      },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 }
    }
  );

  // The thresholds of a backup monitor are hours.
  await queue.add(
    'evaluate-offline-backups',
    { type: 'evaluate-offline-backups' },
    {
      repeat: { every: OFFLINE_BACKUP_SWEEP_MS },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 }
    }
  );

  // Schedule auto-resolve check every 2 minutes
  await queue.add(
    'auto-resolve',
    { type: 'auto-resolve' },
    {
      repeat: {
        every: 2 * 60 * 1000 // Every 2 minutes
      },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 }
    }
  );

  console.log('[AlertWorker] Scheduled repeatable alert evaluation jobs');
}

/**
 * Manually trigger evaluation for a specific device
 * Useful for testing or immediate evaluation after rule changes
 */
export async function triggerDeviceEvaluation(deviceId: string, orgId: string): Promise<string> {
  const queue = getAlertQueue();
  const slot = Math.floor(Date.now() / ON_DEMAND_ALERT_DEDUPE_WINDOW_MS).toString(36);
  const jobId = bullmqJobId('alert-evaluate-device', deviceId, slot);
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return String(existing.id);
    }
    await existing.remove().catch((error) => {
      console.error(`[AlertWorker] Failed to remove stale device evaluation job ${jobId}:`, error);
    });
  }

  const job = await queue.add(
    'evaluate-device',
    {
      type: 'evaluate-device',
      deviceId,
      orgId
    },
    {
      jobId,
      removeOnComplete: true,
      // Failed evaluations stay for inspection, bounded so Redis cannot grow without limit.
      removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
    }
  );

  return job.id!;
}

/**
 * Manually trigger evaluation for all devices
 * Useful for testing or after bulk rule changes
 */
export async function triggerFullEvaluation(): Promise<string> {
  const queue = getAlertQueue();
  const slot = Math.floor(Date.now() / ON_DEMAND_ALERT_DEDUPE_WINDOW_MS).toString(36);
  const jobId = `alert-evaluate-all-${slot}`;
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return String(existing.id);
    }
    await existing.remove().catch((error) => {
      console.error(`[AlertWorker] Failed to remove stale full evaluation job ${jobId}:`, error);
    });
  }

  const job = await queue.add(
    'evaluate-all',
    { type: 'evaluate-all' },
    {
      jobId,
      removeOnComplete: true,
      // Failed evaluations stay for inspection, bounded so Redis cannot grow without limit.
      removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
    }
  );

  return job.id!;
}

/**
 * Get queue status for monitoring
 */
export async function getAlertQueueStatus(): Promise<{
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}> {
  const queue = getAlertQueue();

  const [waiting, active, completed, failed, delayed] = await Promise.all([
    queue.getWaitingCount(),
    queue.getActiveCount(),
    queue.getCompletedCount(),
    queue.getFailedCount(),
    queue.getDelayedCount()
  ]);

  return { waiting, active, completed, failed, delayed };
}

// Worker instance (kept for cleanup)
let alertWorker: Worker<AlertJobData> | null = null;

/**
 * Initialize alert workers and schedule jobs
 * Call this during app startup
 */
export async function initializeAlertWorkers(): Promise<void> {
  try {
    // Create worker
    alertWorker = createAlertWorker();
    attachWorkerObservability(alertWorker, 'alertWorker');

    // Set up error handler
    alertWorker.on('error', (error) => {
      console.error('[AlertWorker] Worker error:', error);
    });

    alertWorker.on('failed', (job, error) => {
      console.error(`[AlertWorker] Job ${job?.id} failed:`, error);
    });

    alertWorker.on('completed', (job, result) => {
      // Only log significant completions
      if (job.data.type === 'evaluate-all' && result && typeof result === 'object' && 'queued' in result) {
        const r = result as { queued: number };
        if (r.queued > 0) {
          console.log(`[AlertWorker] Evaluate-all completed: ${r.queued} devices queued`);
        }
      }
    });

    // Schedule repeatable jobs
    await scheduleAlertJobs();

    console.log('[AlertWorker] Alert workers initialized');
  } catch (error) {
    console.error('[AlertWorker] Failed to initialize:', error);
    throw error;
  }
}

/**
 * Shutdown alert workers gracefully
 */
export async function shutdownAlertWorkers(): Promise<void> {
  if (alertWorker) {
    await alertWorker.close();
    alertWorker = null;
  }

  if (alertQueue) {
    await alertQueue.close();
    alertQueue = null;
  }

  console.log('[AlertWorker] Alert workers shut down');
}
