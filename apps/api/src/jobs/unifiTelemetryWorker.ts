import { createHmac, timingSafeEqual } from 'node:crypto';
import { Worker, type Job, type Queue } from 'bullmq';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { getSecretDerivedKeyMaterials } from '../services/secretCrypto';
import { unifiTelemetryJobSchema } from '../services/unifi/unifiTelemetrySchemas';
import { getBullMQConnection } from '../services/redis';
import { db, withSystemDbAccessContext, runOutsideDbContext } from '../db';
import { reconcileTelemetry, type ReconcileResult, type TelemetryPayload } from '../services/unifi/unifiTelemetryService';
import { markCollectorPoll, getCollectorOwnerDeviceId } from '../services/unifi/unifiCollectorService';
import { attachWorkerObservability } from './workerObservability';

export const UNIFI_TELEMETRY_QUEUE = 'unifi-telemetry';

/** A queued ingest job: the route-stamped payload, its creation time, and the route's seal over both. */
export type SealedUnifiTelemetryJob = TelemetryPayload & { sealedAt: number; seal: string };

/**
 * How long the queue keeps an ingest job, finished or failed, and the oldest
 * sealed job the worker accepts. Agents post every ~60 s with full state, so a
 * job this old is long superseded; a retained job cannot be replayed past it.
 */
export const UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS = 15 * 60;
/** Clock difference between the API and worker containers tolerated for a seal's creation time. */
const SEAL_CLOCK_SKEW_MS = 60 * 1000;

let queue: Queue<SealedUnifiTelemetryJob> | null = null;
export function getUnifiTelemetryQueue(): Queue<SealedUnifiTelemetryJob> {
  if (!queue) queue = createInstrumentedQueue<SealedUnifiTelemetryJob>(UNIFI_TELEMETRY_QUEUE);
  return queue;
}

// The seal binds a queued job to the ingest route that wrote it. The route
// stamps the posting agent's token-resolved deviceId, and the worker's
// collector-owner check is only as good as that field, so the worker accepts a
// job only when the route's server-keyed MAC over the exact job body verifies.
// A job written to the queue by anything else (it never held the key) is
// refused before any read or write.
const SEAL_KEY_DOMAIN = 'unifi-telemetry-queue:v1';
const SEAL_SIGNATURE_DOMAIN = 'unifi-telemetry-queue:v1:';
const SEAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function sealSignature(serializedBody: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(`${SEAL_SIGNATURE_DOMAIN}${serializedBody}`).digest();
}

/**
 * Seal a route-stamped payload, with its creation time, for the queue. The
 * body is first reduced to its JSON form — exactly what BullMQ stores and hands
 * the worker back — so the worker can recompute the MAC over the same bytes.
 */
export function sealUnifiTelemetryJob(payload: TelemetryPayload): SealedUnifiTelemetryJob {
  const body = { ...(JSON.parse(JSON.stringify(payload)) as TelemetryPayload), sealedAt: Date.now() };
  const material = getSecretDerivedKeyMaterials(SEAL_KEY_DOMAIN).active;
  return { ...body, seal: sealSignature(JSON.stringify(body), material.key).toString('base64url') };
}

/** Why the worker refused a queued job. Logged; never the job's payload. */
export type UnifiTelemetryRefusalReason =
  | 'missing_seal' | 'invalid_seal' | 'invalid_seal_time' | 'expired' | 'future_dated' | 'invalid_shape';

/**
 * The job body (without its creation time) when its seal verifies under a
 * current or retained key and it was sealed within the queue retention;
 * otherwise the reason it is refused.
 */
function openSealedJob(data: unknown): { body: Record<string, unknown> } | { refused: UnifiTelemetryRefusalReason } {
  const verified = verifySealedJob(data);
  if ('refused' in verified) return verified;
  const { sealedAt, ...body } = verified.body;
  if (typeof sealedAt !== 'number' || !Number.isFinite(sealedAt)) return { refused: 'invalid_seal_time' };
  const age = Date.now() - sealedAt;
  if (age > UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS * 1000) return { refused: 'expired' };
  if (age < -SEAL_CLOCK_SKEW_MS) return { refused: 'future_dated' };
  return { body };
}

function verifySealedJob(data: unknown): { body: Record<string, unknown> } | { refused: UnifiTelemetryRefusalReason } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { refused: 'invalid_shape' };
  const { seal, ...body } = data as Record<string, unknown>;
  if (seal === undefined) return { refused: 'missing_seal' };
  if (typeof seal !== 'string' || !SEAL_PATTERN.test(seal)) return { refused: 'invalid_seal' };
  const supplied = Buffer.from(seal, 'base64url');
  if (supplied.length !== 32 || supplied.toString('base64url') !== seal) return { refused: 'invalid_seal' };
  const serialized = JSON.stringify(body);
  const verified = getSecretDerivedKeyMaterials(SEAL_KEY_DOMAIN).retained.some((material) => {
    const expected = sealSignature(serialized, material.key);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  });
  return verified ? { body } : { refused: 'invalid_seal' };
}

/** One line per refused job: the queue, the job kind, the job id and the reason. No payload field. */
function logRefusedJob(reason: UnifiTelemetryRefusalReason, jobId: string | undefined): void {
  console.error(JSON.stringify({
    event: 'unifi.telemetry.job_refused', queue: UNIFI_TELEMETRY_QUEUE, job: 'ingest', jobId, reason,
  }));
}

// Route handlers hold a DB context; the instrumented queue forbids enqueue there.
export async function enqueueUnifiTelemetry(payload: TelemetryPayload): Promise<void> {
  const job = sealUnifiTelemetryJob(payload);
  await runOutsideDbContext(() => getUnifiTelemetryQueue().add('ingest', job, {
    attempts: 2,
    removeOnComplete: { count: 100, age: UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS },
    removeOnFail: { count: 100, age: UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS },
  }));
}

const MAX_LOGGED_IDS = 50;
// A permanently unmapped site skips records on every ~60 s poll; re-log the
// same condition at most hourly per collector. Removals always log.
export const UNMAPPED_LOG_INTERVAL_MS = 60 * 60 * 1000;
const lastUnmappedLog = new Map<string, { signature: string; at: number }>();

/**
 * W04 (#11504): one structured line when a mapped-only (self-hosted) collector
 * skipped records (unmapped site, or no site id from an older agent) or removed
 * device/client rows the controller reported under an unmapped site. The
 * discovered_assets linked from removed device telemetry rows are listed for
 * review (capped); nothing deletes them. Call it only after the reconcile
 * transaction commits, so a rolled-back removal is never reported.
 */
export function logUnmappedSites(collectorId: string, result: Partial<ReconcileResult> | undefined, now = Date.now()): void {
  const counters = {
    devicesSkippedUnmapped: result?.devicesSkippedUnmapped ?? 0,
    clientsSkippedUnmapped: result?.clientsSkippedUnmapped ?? 0,
    devicesSkippedNoSiteId: result?.devicesSkippedNoSiteId ?? 0,
    clientsSkippedNoSiteId: result?.clientsSkippedNoSiteId ?? 0,
    devicesRemovedUnmapped: result?.devicesRemovedUnmapped ?? 0,
    clientsRemovedUnmapped: result?.clientsRemovedUnmapped ?? 0,
  };
  if (Object.values(counters).every((n) => n === 0)) {
    lastUnmappedLog.delete(collectorId); // condition cleared: a recurrence logs at once
    return;
  }
  const siteIds = result?.unmappedSiteIds ?? [];
  const removed = counters.devicesRemovedUnmapped + counters.clientsRemovedUnmapped > 0;
  const noSiteId = counters.devicesSkippedNoSiteId + counters.clientsSkippedNoSiteId > 0;
  const signature = `${siteIds.join('\u0000')}|${noSiteId}`;
  const last = lastUnmappedLog.get(collectorId);
  if (!removed && last && last.signature === signature && now - last.at < UNMAPPED_LOG_INTERVAL_MS) return;
  lastUnmappedLog.set(collectorId, { signature, at: now });
  const assetIds = result?.removedDiscoveredAssetIds ?? [];
  console.warn(JSON.stringify({
    event: 'unifi.reconcile.unmapped', collectorId, ...counters,
    unmappedSiteIds: siteIds.slice(0, MAX_LOGGED_IDS),
    removedDiscoveredAssetIdCount: assetIds.length,
    removedDiscoveredAssetIds: assetIds.slice(0, MAX_LOGGED_IDS),
  }));
}

export async function processIngest(data: unknown, jobId?: string): Promise<void> {
  // Bind the job to the route that wrote it, then to the exact queued shape,
  // before anything reads the database. A refused job is logged and dropped
  // (no throw: a retry cannot make it valid).
  const opened = openSealedJob(data);
  if ('refused' in opened) {
    logRefusedJob(opened.refused, jobId);
    return;
  }
  const parsed = unifiTelemetryJobSchema.safeParse(opened.body);
  if (!parsed.success) {
    logRefusedJob('invalid_shape', jobId);
    return;
  }
  const payload: TelemetryPayload = parsed.data;

  // Set to the collector id only once we're past the ownership gate, so a
  // reconcile failure can be reflected as 'error' status. Stays null for a
  // rejected cross-device payload — we must never flip another collector's
  // status (this path is system-scoped and bypasses RLS).
  let recordErrorFor: string | null = null;
  let reconciled: ReconcileResult | undefined;
  try {
    await withSystemDbAccessContext(async () => {
      // Ownership gate (system context bypasses RLS): the posting agent's
      // token-resolved deviceId, stamped and sealed by the route, must own this
      // collector. Reject — without ANY write — a payload for a collector on
      // another device.
      const ownerDeviceId = await getCollectorOwnerDeviceId(db, payload.collectorId);
      if (!ownerDeviceId || ownerDeviceId !== payload.deviceId) {
        console.error(
          `[UnifiTelemetryWorker] rejected telemetry for collector ${payload.collectorId}: ` +
          `device mismatch (owner=${ownerDeviceId ?? 'none'}, claimed=${payload.deviceId ?? 'none'})`,
        );
        return;
      }

      if (!payload.firmwareOk) {
        await markCollectorPoll(db, payload.collectorId, 'firmware_too_old', false, payload.error ?? 'Controller firmware below 9.3 or integration disabled');
        return;
      }

      // Past the gate: a reconcile failure should surface as 'error' status, but
      // that write has to happen OUTSIDE this transaction (see catch below).
      recordErrorFor = payload.collectorId;

      // A poll-level error means the controller was reachable but the poll was
      // partial (or fully failed). Don't stale on partial data; report the right
      // status: 'unreachable' when nothing came back, 'error' when some did.
      const partial = !!payload.error;
      reconciled = await reconcileTelemetry(db, payload, { markStale: !partial });
      if (partial) {
        const empty = payload.devices.length === 0 && payload.clients.length === 0;
        await markCollectorPoll(db, payload.collectorId, empty ? 'unreachable' : 'error', true, payload.error ?? null);
      } else {
        await markCollectorPoll(db, payload.collectorId, 'connected', true, null);
      }
      recordErrorFor = null; // success — no error status to record
    });
    // Committed: only now is a reported removal real.
    if (reconciled) logUnmappedSites(payload.collectorId, reconciled);
  } catch (err) {
    if (recordErrorFor) {
      // The reconcile transaction (and any status write inside it) rolled back,
      // so record the failure in a fresh, committed context — otherwise the
      // collector would show its last-good status forever while jobs fail.
      await withSystemDbAccessContext(() =>
        markCollectorPoll(db, recordErrorFor as string, 'error', true, (err as Error).message),
      ).catch((statusErr) => {
        console.error(`[UnifiTelemetryWorker] failed to record error status for ${recordErrorFor}:`, statusErr);
      });
    }
    throw err; // surface to BullMQ for retry/visibility
  }
}

let workerInstance: Worker<unknown> | null = null;
export async function initializeUnifiTelemetryWorker(): Promise<void> {
  workerInstance = new Worker<unknown>(
    UNIFI_TELEMETRY_QUEUE,
    async (job: Job<unknown>) => processIngest(job.data, job.id),
    { connection: getBullMQConnection(), concurrency: 4 },
  );
  attachWorkerObservability(workerInstance, 'unifiTelemetryWorker');
  workerInstance.on('error', (e) => console.error('[UnifiTelemetryWorker] error:', e));
  workerInstance.on('failed', (job, e) => console.error(`[UnifiTelemetryWorker] job ${job?.id} failed:`, e));
  console.log('[UnifiTelemetryWorker] initialized');
}

export async function shutdownUnifiTelemetryWorker(): Promise<void> {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
  }
  if (queue) {
    await queue.close();
    queue = null;
  }
}
