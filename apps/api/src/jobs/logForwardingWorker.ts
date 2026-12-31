/**
 * Log Forwarding Worker
 *
 * BullMQ worker that forwards device event logs to an external
 * Elasticsearch/OpenSearch-compatible `_bulk` endpoint based on per-org
 * forwarding configuration.
 *
 * A job names an organization and nothing else; the events are read from
 * Postgres, from the organization's position (services/logForwardingCursor.ts).
 * So the queue holds at most one small job per organization, however many events
 * wait and however long a destination is away.
 */

import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import type Redis from 'ioredis';
import { Gauge } from 'prom-client';
import { getBullMQConnection } from '../services/redis';
import { bullmqJobId, enqueueOrReplaceStale } from '../services/bullmqUtils';
import { isRedisUnavailable, waitForRedis, withinRedisWait } from '../services/redisWait';
import { captureException } from '../services/sentry';
import { forgetSwitchedOff, forwardOrganization, measureForwarding, organizationsToForward, type ForwardResult } from '../services/logForwardingCursor';
import { metricsRegistry } from '../services/metricsRegistry';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { withSystemDbAccessContext } from '../db';
import { clearClientCache, getDeviceForwardingConfig, indexDay, sendEventLogs } from '../services/logForwarding';
import { attachWorkerObservability } from './workerObservability';
import { envInt } from '../utils/envInt';

interface BulkResult {
  indexed: number;
  errors: number;
}

/**
 * Surface a fully-dropped batch as a failed (but non-retryable) job.
 *
 * Terminal drops (SSRF block, auth/4xx misconfig, all-poison docs) return from
 * bulkIndexEvents rather than throwing, so without this the worker would report
 * the job as completed and the data loss would be invisible on the queue —
 * captureException alone is a no-op when SENTRY_DSN is unset (self-hosted).
 * UnrecoverableError fails the job for dashboard visibility + removeOnFail
 * retention WITHOUT triggering the retry policy (retrying a terminal drop is
 * pointless). Partial success (some docs indexed) is left as a normal return.
 */
export function assertBulkDelivered(result: BulkResult, ctx: { deviceId: string; orgId: string }): void {
  if (result.errors > 0 && result.indexed === 0) {
    throw new UnrecoverableError(
      `[logForwarding] dropped ${result.errors} events (terminal, no retry) device=${ctx.deviceId} org=${ctx.orgId}`,
    );
  }
}

const QUEUE_NAME = 'log-forwarding';
const MAX_LOG_FORWARDING_EVENTS = 500;
const MAX_LOG_FORWARDING_HOSTNAME = 255;
const MAX_LOG_FORWARDING_FIELD = 256;
const MAX_LOG_FORWARDING_MESSAGE = 4096;
const MAX_LOG_FORWARDING_DETAILS_BYTES = 16 * 1024;
/**
 * Ceiling on one job's TOTAL serialized event bytes, on top of the per-field
 * caps above. At 500 events the per-field caps alone still allow ~10MB/job —
 * this is what actually bounds retained-job storage (see removeOnFail below).
 */
const MAX_LOG_FORWARDING_JOB_BYTES = envInt('LOG_FORWARDING_MAX_JOB_BYTES', 1_048_576);

/** One organization's turn; what to send is read from Postgres. */
interface ForwardOrgJobData {
  orgId: string;
  fromPosition: true;
}

/** A job of an earlier version: it carries its events. */
interface LogForwardingJobData {
  orgId: string;
  deviceId: string;
  hostname: string;
  events: Array<{
    category: string;
    level: string;
    source: string;
    message: string;
    timestamp: string;
    details?: unknown;
  }>;
}

type JobData = ForwardOrgJobData | LogForwardingJobData;

let queue: Queue<JobData> | null = null;
let worker: Worker<JobData> | null = null;

function truncateLogString(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function sanitizeDetails(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length <= MAX_LOG_FORWARDING_DETAILS_BYTES) {
      return value;
    }
  } catch (err) {
    console.warn('[LogForwarding] Failed to serialize details payload, dropping field:', err);
    return undefined;
  }
  return undefined;
}

function sanitizeLogForwardingData(data: LogForwardingJobData): LogForwardingJobData {
  const fieldTruncated = data.events.slice(0, MAX_LOG_FORWARDING_EVENTS).map((event) => ({
    category: truncateLogString(event.category, MAX_LOG_FORWARDING_FIELD),
    level: truncateLogString(event.level, MAX_LOG_FORWARDING_FIELD),
    source: truncateLogString(event.source, MAX_LOG_FORWARDING_FIELD),
    message: truncateLogString(event.message, MAX_LOG_FORWARDING_MESSAGE),
    timestamp: event.timestamp,
    details: sanitizeDetails(event.details),
  }));

  // The per-field caps above still allow ~10MB for a full 500-event job —
  // enforce a total-byte ceiling on top, on the retained (post-truncation)
  // shape actually written to the job. Always keeps at least one event so a
  // single oversized event doesn't silently vanish with no data at all.
  const events: typeof fieldTruncated = [];
  let totalBytes = 0;
  for (const event of fieldTruncated) {
    const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf-8');
    if (events.length > 0 && totalBytes + eventBytes > MAX_LOG_FORWARDING_JOB_BYTES) break;
    events.push(event);
    totalBytes += eventBytes;
  }

  return {
    orgId: data.orgId,
    deviceId: data.deviceId,
    hostname: truncateLogString(data.hostname, MAX_LOG_FORWARDING_HOSTNAME),
    events,
  };
}

export function getLogForwardingQueue(): Queue<JobData> {
  if (!queue) {
    queue = createInstrumentedQueue<JobData>(QUEUE_NAME, {
      defaultJobOptions: {
        // Nothing to inspect for a successful transient forward — don't retain it.
        removeOnComplete: true,
        // Small and byte-capped (MAX_LOG_FORWARDING_JOB_BYTES per job) — kept
        // for operator visibility into failures, not indefinitely.
        removeOnFail: { count: 50 },
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 },
      },
    });
  }
  return queue;
}

const TICK_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;

/**
 * Give every organization that has events to forward its turn. The work is found
 * in Postgres (services/logForwardingCursor.ts) by a timer of this process, so a
 * lost job, or a Redis that was away, only delays it. A turn that is still waiting
 * or running is not queued twice, and two workers never take the same one.
 */
export async function queueForwarding(): Promise<number> {
  // Neither of the two may keep the events from being forwarded.
  await forgetSwitchedOff().catch(reportStep('removing the positions of switched off organizations'));
  await measureForwarding().then((seconds) => { oldestWaiting.set(seconds); }, reportStep('measuring the age of waiting events'));
  const orgIds = await organizationsToForward();
  await queueTurns(orgIds);
  return orgIds.length;
}

async function queueTurns(orgIds: readonly string[]): Promise<void> {
  if (orgIds.length === 0) return;
  const connection = getBullMQConnection() as unknown as Redis;
  await waitForRedis(connection, 'queueing log forwarding');
  for (const orgId of orgIds) {
    await withinRedisWait(connection, 'queueing log forwarding', enqueueOrReplaceStale(
      getLogForwardingQueue(), 'forward-org', bullmqJobId('forward-org', orgId), { orgId, fromPosition: true },
      // The next tick is the retry: a turn that failed waits in Postgres.
      { attempts: 1, removeOnComplete: true, removeOnFail: true }, '[logForwarding]',
    ));
  }
}

export const LOG_FORWARDING_AGE_METRIC = 'breeze_log_forwarding_oldest_waiting_seconds';
const oldestWaiting: Gauge =
  (metricsRegistry.getSingleMetric(LOG_FORWARDING_AGE_METRIC) as Gauge | undefined)
  ?? new Gauge({
    name: LOG_FORWARDING_AGE_METRIC,
    help: 'Age of the oldest event log that waits to be forwarded, of all organizations, as this process last measured it (every minute); events older than 72 hours are left out',
    registers: [metricsRegistry],
  });

const reportStep = (step: string) => (error: unknown): void => {
  console.error(`[logForwarding] ${step} failed:`, error instanceof Error ? error.message : error);
  if (!isRedisUnavailable(error)) captureException(error);
};
const reportTick = reportStep('tick');

function tick(): void {
  activeTick ??= queueForwarding()
    .then(() => undefined)
    .catch(reportTick)
    .finally(() => { activeTick = null; });
}

export async function initializeLogForwardingWorker(): Promise<void> {
  worker = new Worker<JobData>(
    QUEUE_NAME,
    async (job: Job<JobData>) => {
      if ('fromPosition' in job.data) return forwardOrganization(job.data.orgId);
      // Queued by an earlier version, with the events in the job.
      // Re-apply the enqueue-time bounds so a job stored before those bounds
      // existed (or by any other producer) still sends at most
      // MAX_LOG_FORWARDING_EVENTS events / MAX_LOG_FORWARDING_JOB_BYTES.
      const { orgId, deviceId, hostname, events } = sanitizeLogForwardingData(job.data);

      // Short system context for the config read only. It is released before
      // the outbound request so no pooled DB connection or transaction is
      // held across network I/O (the send may take up to its full timeout).
      // The read is device-bound: a device that is not in the job's org gets
      // no destination, so its events never reach that org's log store.
      const config = await withSystemDbAccessContext(() => getDeviceForwardingConfig(orgId, deviceId));
      if (!config) return { indexed: 0, errors: 0 };

      const docs = events.map((e) => ({
        deviceId,
        orgId,
        hostname,
        category: e.category,
        level: e.level,
        source: e.source,
        message: e.message,
        timestamp: e.timestamp,
        details: e.details,
      }));

      // The day the job was queued, so that a repeat after midnight lands in the same index.
      const day = indexDay(new Date(job.timestamp ?? Date.now()));
      const { refused: _refused, ...result } = await sendEventLogs(config, docs, orgId, () => ({ day }));
      assertBulkDelivered(result, { deviceId, orgId });
      return result;
    },
    {
      connection: getBullMQConnection(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    },
  );
  attachWorkerObservability(worker, 'logForwardingWorker');

  worker.on('error', (error) => {
    console.error('[logForwarding] Worker error:', error);
  });

  // A long backlog goes on at once, behind the organizations that wait already.
  worker.on('completed', (job, result: unknown) => {
    if ('fromPosition' in job.data && (result as ForwardResult | undefined)?.outcome === 'budget') {
      queueTurns([job.data.orgId]).catch(reportTick);
    }
  });

  worker.on('failed', (job, err) => {
    console.error(`[logForwarding] Job ${job?.id} failed:`, err.message);
  });

  timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();

  console.log('[logForwarding] Worker started');
}

export async function shutdownLogForwardingWorker(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await activeTick;
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (queue) {
    await queue.close();
    queue = null;
  }
  clearClientCache();
}
