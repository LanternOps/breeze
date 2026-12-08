/**
 * Network printer daily readings retention (#13018 W01b, spec §5.5).
 * REPORT-ONLY until PRINTER_READINGS_RETENTION_ENFORCE=true (see
 * `retentionTarget.ts`).
 *
 * WHAT IT PRUNES
 * --------------
 * The two daily-history tables the SNMP poll ingest writes:
 *
 *  - `network_printer_daily_readings`: one row per printer per UTC day.
 *  - `network_printer_supply_daily_readings`: one row per supply per printer
 *    per UTC day (about 4-6 per printer).
 *
 * A row ages by `reading_date` (the UTC day it summarises). The current-state
 * tables (`network_printers`, `network_printer_supplies`) are NEVER targets:
 * they hold one row per enrollment / supply and go when the enrollment goes
 * (composite FK, ON DELETE CASCADE). Nothing references a daily row, so no FK
 * action ever fires from this job.
 *
 * WINDOW
 * ------
 * `PRINTER_READINGS_RETENTION_DAYS`, default 800 (about 26 months, so a report
 * can compare a quarter with the same quarter a year earlier), clamped to
 * 30..1825. Deliberately NOT `snmpRetention.ts`'s 365-day maximum: that cap
 * would silently cut the 800-day default to a year. A value below the floor is
 * raised to 30; zero, negatives and garbage fall back to the default
 * (`resolveRetentionDays`), never to the floor.
 *
 * A payload can reshape batches and turn enforcement OFF (`forceReport`). It
 * can never set the window or turn enforcement on: those are operator env only.
 *
 * Daily, on its registry slot. Each batch runs in its own system transaction
 * (`retentionBatch.ts`); do not wrap this job in a DB context.
 */

import { Queue, Worker, type Job } from 'bullmq';
import { sql } from 'drizzle-orm';

import { getBullMQConnection } from '../services/redis';
import { resolveRetentionDays, retentionEnforceFromEnv } from './retentionBatch';
import {
  runRetentionTargets,
  type RetentionKnobs,
  type RetentionTarget,
  type RetentionTargetResult,
} from './retentionTarget';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

const LOG_PREFIX = '[NetworkPrinterReadingsRetention]';
const QUEUE_NAME = 'network-printer-readings-retention';
const LABEL = 'networkPrinterReadingsRetention';
const ENFORCE_VAR = 'PRINTER_READINGS_RETENTION_ENFORCE';

const DEFAULT_RETENTION_DAYS = 800;
const MIN_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 1825;
// Up to 250,000 rows per table per run: one day of crossing rows is one row per
// printer (or per supply), far below that. A backlog drains over successive runs.
const BATCH_SIZE = 5000;
const MAX_BATCHES = 50;

function resolveDays(raw: string | undefined): number {
  const days = resolveRetentionDays(raw, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, LOG_PREFIX);
  if (days < MIN_RETENTION_DAYS) {
    console.warn(
      `${LOG_PREFIX} Configured retention of ${days} days is below the ${MIN_RETENTION_DAYS}-day floor; ` +
      `using ${MIN_RETENTION_DAYS}.`,
    );
    return MIN_RETENTION_DAYS;
  }
  return days;
}

// Env names are literals at each call site so `system/connections/envScan.ts`
// sees them; never build one from a prefix.
const RETENTION_DAYS = resolveDays(process.env.PRINTER_READINGS_RETENTION_DAYS);
const ENFORCE = retentionEnforceFromEnv(LOG_PREFIX, 'PRINTER_READINGS_RETENTION_ENFORCE', false);

// `reading_date` is a `date` holding the UTC day; the cutoff ISO is UTC, so its
// `::date` is the UTC day of the cutoff. The bare outer table name is required
// (retentionBatch selects FROM it unaliased).
export const NETWORK_PRINTER_DAILY_READINGS_RETENTION_TARGET: RetentionTarget = {
  metricName: 'network_printer_daily_reading_retention',
  table: 'network_printer_daily_readings',
  action: { kind: 'delete' },
  where: (cutoffIso) => sql`network_printer_daily_readings.reading_date < ${cutoffIso}::date`,
};

export const NETWORK_PRINTER_SUPPLY_DAILY_READINGS_RETENTION_TARGET: RetentionTarget = {
  metricName: 'network_printer_supply_daily_reading_retention',
  table: 'network_printer_supply_daily_readings',
  action: { kind: 'delete' },
  where: (cutoffIso) => sql`network_printer_supply_daily_readings.reading_date < ${cutoffIso}::date`,
};

const TARGETS: ReadonlyArray<RetentionTarget> = [
  NETWORK_PRINTER_DAILY_READINGS_RETENTION_TARGET,
  NETWORK_PRINTER_SUPPLY_DAILY_READINGS_RETENTION_TARGET,
];

export interface NetworkPrinterReadingsRetentionJobData {
  batchSize?: number;
  maxBatches?: number;
  /** The only payload switch: it can turn enforcement OFF, never on. */
  forceReport?: boolean;
}

/** Thrown after every target ran, when one or more of them failed. */
export class NetworkPrinterReadingsRetentionTargetsFailedError extends Error {
  constructor(readonly tables: readonly string[]) {
    super(`${LOG_PREFIX} ${tables.length} retention target(s) failed: ${tables.join(', ')}`);
    this.name = 'NetworkPrinterReadingsRetentionTargetsFailedError';
  }
}

let retentionQueue: Queue | null = null;
let retentionWorker: Worker<NetworkPrinterReadingsRetentionJobData> | null = null;

export function getNetworkPrinterReadingsRetentionQueue(): Queue {
  if (!retentionQueue) {
    retentionQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

export async function runNetworkPrinterReadingsRetention(
  job: NetworkPrinterReadingsRetentionJobData = {},
): Promise<RetentionTargetResult[]> {
  const knobs: RetentionKnobs = {
    retentionDays: RETENTION_DAYS,
    batchSize: Math.max(1, Math.trunc(job.batchSize ?? BATCH_SIZE)),
    maxBatches: Math.max(1, Math.trunc(job.maxBatches ?? MAX_BATCHES)),
    enforce: ENFORCE && job.forceReport !== true,
  };
  // A target that throws is captured and marked incomplete on its own metric
  // inside runRetentionTargets, and the next target still runs.
  const outcomes = await runRetentionTargets(
    TARGETS.map((target) => ({ target, knobs })),
    { logPrefix: LOG_PREFIX, label: LABEL, enforceVar: ENFORCE_VAR },
  );
  const results: RetentionTargetResult[] = [];
  const failed: string[] = [];
  for (const outcome of outcomes) {
    if ('error' in outcome) failed.push(outcome.table);
    else results.push(outcome);
  }
  if (failed.length > 0) throw new NetworkPrinterReadingsRetentionTargetsFailedError(failed);
  return results;
}

export function createNetworkPrinterReadingsRetentionWorker(): Worker<NetworkPrinterReadingsRetentionJobData> {
  return new Worker<NetworkPrinterReadingsRetentionJobData>(
    QUEUE_NAME,
    // No context wrapper: each batch opens its own (see retentionBatch.ts).
    async (job: Job<NetworkPrinterReadingsRetentionJobData>) => runNetworkPrinterReadingsRetention(job.data ?? {}),
    { connection: getBullMQConnection(), concurrency: 1 },
  );
}

export async function initializeNetworkPrinterReadingsRetention(): Promise<void> {
  try {
    retentionWorker = createNetworkPrinterReadingsRetentionWorker();
    // attachWorkerObservability owns the 'error' and 'failed' listeners; a
    // failed target is also captured once by runRetentionTargets.
    attachWorkerObservability(retentionWorker, 'networkPrinterReadingsRetention');

    // Daily registry slot — NOT `every: 24h` (epoch-anchored). The payload is
    // empty: the window and enforcement come from env only.
    await getNetworkPrinterReadingsRetentionQueue().upsertJobScheduler(
      QUEUE_NAME,
      { pattern: jobSchedule('network-printer-readings-retention') },
      {
        name: 'sweep',
        data: {},
        opts: { removeOnComplete: { count: 5 }, removeOnFail: { count: 10 } },
      },
    );

    console.log(
      `${LOG_PREFIX} Retention worker initialized (window ${RETENTION_DAYS} d, ${ENFORCE ? 'ENFORCING' : 'report-only'})`,
    );
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to initialize:`, error);
    throw error;
  }
}

export async function shutdownNetworkPrinterReadingsRetention(): Promise<void> {
  if (retentionWorker) {
    await retentionWorker.close();
    retentionWorker = null;
  }
  if (retentionQueue) {
    await retentionQueue.close();
    retentionQueue = null;
  }
}

export const __testOnly = {
  QUEUE_NAME,
  RETENTION_DAYS,
  ENFORCE,
  resolveDays,
  targets: TARGETS,
};
