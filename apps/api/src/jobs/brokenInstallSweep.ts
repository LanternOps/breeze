import { Queue, Worker } from 'bullmq';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { agentSupportsPatchOutcomes, type PatchProvider } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../db';
import { deviceBrokenInstalls, devices } from '../db/schema';
import { raiseDeferredAppMissingAlerts, resolveStaleAppMissingAlerts } from '../services/patchOutcomes/alerts';
import { MAX_VERIFY_PACKAGES, queueVerifyPackages, type QueueVerify } from '../services/patchOutcomes/queueVerify';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';

/**
 * The broken-install sweep (#14129, plan W2a Task 9), every 15 minutes, in system scope:
 *
 *  1. Raise the "App missing after update" alerts that are due: deferred by a suppressing
 *     maintenance window, by a failed raise, or never raised because the after-commit step did not
 *     run. Then resolve the open alerts of records that closed while their resolve failed.
 *  2. Re-check open broken-install records whose `next_verify_at` has passed, on an online device
 *     whose agent verifies: one `verify_packages` per device (at most 50 packages each). Then the
 *     next check is in an hour while the record is under a day old, in a day until it is 30 days
 *     old, then never (spec §6.6). An offline device is skipped and keeps its due time.
 *  3. Settle installs the agent could not finish judging (spec §6.2, plan P5): an `install` row from
 *     the last 7 days with no later `install` row for its device and package, that is either
 *     `interrupted` (an agent restart), or `reboot_pending` with outcome `unverified` / `unchanged` on
 *     a device that no longer reports a pending reboot. The agent still holds that install's
 *     snapshot, so the verify can report the real outcome.
 *
 * Step 3 asks at most once an hour per package, and at most three times per install row: a verify
 * that is still pending or sent, or one queued in the last hour, holds the next one back.
 *
 * No DB context is held across a queue call: reads and writes run in short system contexts, and each
 * command is queued outside them.
 */

export const BROKEN_INSTALL_SWEEP_QUEUE = 'broken-install-sweep';
const JOB_NAME = 'broken-install-sweep';
export const BROKEN_INSTALL_SWEEP_EVERY_MS = 15 * 60_000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** One sweep's work, per step. */
const BATCH = 500;
/** How far back step 3 looks for an install to settle. */
const SETTLE_LOOKBACK_DAYS = 7;
/** The most verifies step 3 sends for one install row. */
const SETTLE_MAX_ATTEMPTS = 3;

export type { QueueVerify };

export type BrokenInstallSweepResult = {
  alertsRaised: number;
  alertsResolved: number;
  recordsChecked: number;
  settlesRequested: number;
};

/** When a record opened at `openedAt`, checked at `now`, is checked next (spec §6.6). */
export function nextVerifyAt(openedAt: Date, now: Date): Date | null {
  const age = now.getTime() - openedAt.getTime();
  if (age < DAY_MS) return new Date(now.getTime() + HOUR_MS);
  if (age < 30 * DAY_MS) return new Date(now.getTime() + DAY_MS);
  return null;
}

function report(what: string, err: unknown): void {
  console.error(`[brokenInstallSweep] ${what} failed`, err);
  captureException(err instanceof Error ? err : new Error(String(err)));
}

async function perDevice(step: string, deviceId: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    report(`${step} for device ${deviceId}`, err);
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function recheckOpenRecords(now: Date, queueVerify: QueueVerify): Promise<number> {
  const due = await withSystemDbAccessContext(() => db
    .select({
      id: deviceBrokenInstalls.id,
      deviceId: deviceBrokenInstalls.deviceId,
      orgId: deviceBrokenInstalls.orgId,
      source: deviceBrokenInstalls.source,
      packageId: deviceBrokenInstalls.packageId,
      openedAt: deviceBrokenInstalls.openedAt,
      agentVersion: devices.agentVersion,
    })
    .from(deviceBrokenInstalls)
    .innerJoin(devices, eq(devices.id, deviceBrokenInstalls.deviceId))
    .where(and(
      eq(deviceBrokenInstalls.status, 'open'),
      lte(deviceBrokenInstalls.nextVerifyAt, now),
      // In the query, so records on offline devices never fill the batch ahead of online ones.
      eq(devices.status, 'online'),
      // A device parked in its partner's holding org is not managed: nothing is queued for it.
      notParkedDeviceCondition(),
    ))
    .orderBy(asc(deviceBrokenInstalls.nextVerifyAt))
    .limit(BATCH));

  const byDevice = new Map<string, typeof due>();
  for (const row of due) {
    // An agent that cannot verify: left due, picked up once it can.
    if (!agentSupportsPatchOutcomes(row.agentVersion)) continue;
    byDevice.set(row.deviceId, [...(byDevice.get(row.deviceId) ?? []), row]);
  }

  let checked = 0;
  for (const [deviceId, rows] of byDevice) {
    // One device's failure is reported and the sweep moves on; its records stay due.
    await perDevice('record re-check', deviceId, async () => {
      for (const batch of chunks(rows, MAX_VERIFY_PACKAGES)) {
        const queued = await queueVerify(
          { id: deviceId, orgId: batch[0]!.orgId },
          batch.map((r) => ({ provider: r.source, packageId: r.packageId })),
        );
        if (!queued) continue;
        await withSystemDbAccessContext(async () => {
          for (const r of batch) {
            await db
              .update(deviceBrokenInstalls)
              .set({ nextVerifyAt: nextVerifyAt(r.openedAt, now) })
              .where(and(eq(deviceBrokenInstalls.id, r.id), eq(deviceBrokenInstalls.status, 'open')));
          }
        });
        checked += batch.length;
      }
    });
  }
  return checked;
}

type SettleRow = { device_id: string; org_id: string; source: PatchProvider; package_id: string };

async function settleUnjudgedInstalls(now: Date, queueVerify: QueueVerify): Promise<number> {
  const nowIso = now.toISOString();
  const rows = await withSystemDbAccessContext(async () => (await db.execute<SettleRow>(sql`
    SELECT DISTINCT o.device_id, o.org_id, o.source, o.package_id
      FROM patch_install_outcomes o
      JOIN devices d ON d.id = o.device_id
     WHERE o.kind = 'install'
       AND o.created_at > ${nowIso}::timestamptz - make_interval(days => ${SETTLE_LOOKBACK_DAYS})
       AND (o.interrupted
            OR (o.reboot_pending AND o.outcome IN ('unverified', 'unchanged') AND d.pending_reboot = false))
       AND d.status = 'online'
       AND d.org_id = o.org_id
       AND ${notParkedDeviceCondition(sql.raw('d.org_id'))}
       -- A later install row (a settle, or a new install) already says what happened.
       AND NOT EXISTS (
         SELECT 1 FROM patch_install_outcomes later
          WHERE later.device_id = o.device_id AND later.source = o.source
            AND lower(later.package_id) = lower(o.package_id) AND later.kind = 'install'
            AND later.created_at > o.created_at)
       -- Asked already: one still in flight or queued in the last hour, or three in all.
       AND NOT EXISTS (
         SELECT 1 FROM device_commands c
          WHERE c.device_id = o.device_id AND c.type = 'verify_packages'
            AND c.created_at > o.created_at
            AND c.payload -> 'packages' @> jsonb_build_array(jsonb_build_object('packageId', o.package_id))
            AND (c.status IN ('pending', 'sent') OR c.created_at > ${nowIso}::timestamptz - interval '1 hour'))
       AND (SELECT count(*) FROM device_commands c
             WHERE c.device_id = o.device_id AND c.type = 'verify_packages'
               AND c.created_at > o.created_at
               AND c.payload -> 'packages' @> jsonb_build_array(jsonb_build_object('packageId', o.package_id))
           ) < ${SETTLE_MAX_ATTEMPTS}
     LIMIT ${BATCH}
  `)) as unknown as SettleRow[]);

  // Device versions are checked here rather than in SQL: the gate is a semver compare.
  const deviceIds = [...new Set(rows.map((r) => r.device_id))];
  const capable = deviceIds.length === 0 ? new Set<string>() : new Set(
    (await withSystemDbAccessContext(() => db
      .select({ id: devices.id, agentVersion: devices.agentVersion })
      .from(devices)
      .where(inArray(devices.id, deviceIds))))
      .filter((d) => agentSupportsPatchOutcomes(d.agentVersion))
      .map((d) => d.id),
  );

  const byDevice = new Map<string, SettleRow[]>();
  for (const r of rows) {
    if (!capable.has(r.device_id)) continue;
    byDevice.set(r.device_id, [...(byDevice.get(r.device_id) ?? []), r]);
  }
  let requested = 0;
  for (const [deviceId, list] of byDevice) {
    await perDevice('install settle', deviceId, async () => {
      for (const batch of chunks(list, MAX_VERIFY_PACKAGES)) {
        const queued = await queueVerify(
          { id: deviceId, orgId: batch[0]!.org_id },
          batch.map((r) => ({ provider: r.source, packageId: r.package_id })),
        );
        if (queued) requested += batch.length;
      }
    });
  }
  return requested;
}

/** One sweep. Exported for tests; `now` and the queue are injectable. Each step is isolated. */
export async function runBrokenInstallSweepOnce(
  now: Date = new Date(),
  deps: { queueVerify?: QueueVerify } = {},
): Promise<BrokenInstallSweepResult> {
  const queueVerify = deps.queueVerify ?? queueVerifyPackages;
  const step = async (name: string, run: () => Promise<number>): Promise<number> => {
    try {
      return await run();
    } catch (err) {
      report(name, err);
      return 0;
    }
  };
  const result = {
    alertsRaised: await step('deferred alerts', () => raiseDeferredAppMissingAlerts(now)),
    alertsResolved: await step('stale alert resolve', () => resolveStaleAppMissingAlerts()),
    recordsChecked: await step('record re-check', () => recheckOpenRecords(now, queueVerify)),
    settlesRequested: await step('install settle', () => settleUnjudgedInstalls(now, queueVerify)),
  };
  if (Object.values(result).some((n) => n > 0)) {
    console.log('[brokenInstallSweep] run complete', result);
  }
  return result;
}

let queue: Queue | null = null;
let worker: Worker | null = null;

function getQueue(): Queue {
  if (!queue) queue = new Queue(BROKEN_INSTALL_SWEEP_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

async function scheduleRepeatableJob(): Promise<void> {
  const q = getQueue();
  for (const job of await q.getRepeatableJobs()) {
    if (job.name === JOB_NAME) await q.removeRepeatableByKey(job.key);
  }
  await q.add(
    JOB_NAME,
    { type: JOB_NAME, queuedAt: new Date().toISOString() },
    {
      jobId: BROKEN_INSTALL_SWEEP_QUEUE,
      // Sub-hourly, so `every:` by design (scheduleRegistry.ts "HONEST SCOPE").
      repeat: { every: BROKEN_INSTALL_SWEEP_EVERY_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializeBrokenInstallSweepWorker(): Promise<void> {
  if (worker) return;
  worker = new Worker(BROKEN_INSTALL_SWEEP_QUEUE, () => runBrokenInstallSweepOnce(), {
    connection: getBullMQConnection(),
    concurrency: 1,
  });
  attachWorkerObservability(worker, 'brokenInstallSweep');
  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await worker.close();
    worker = null;
    throw err;
  }
  console.log('[brokenInstallSweep] Initialized');
}

export async function shutdownBrokenInstallSweepWorker(): Promise<void> {
  await worker?.close();
  worker = null;
  await queue?.close();
  queue = null;
}
