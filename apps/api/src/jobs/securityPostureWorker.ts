import { Job, Queue, Worker } from 'bullmq';
import { and, sql } from 'drizzle-orm';

import * as dbModule from '../db';
import { devices } from '../db/schema';
import { publishEvent } from '../services/eventBus';
import { getBullMQConnection } from '../services/redis';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { computeAndPersistOrgSecurityPosture } from '../services/securityPosture';
import { attachWorkerObservability } from './workerObservability';
import { jobSchedule } from './scheduleRegistry';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { isLiveTenantOrg, orgIsLiveTenant } from '../services/partnerFanoutOrgs';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

const SECURITY_POSTURE_QUEUE = 'security-posture';

function parsePositiveIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`[SecurityPostureWorker] Invalid ${name}="${raw}", using default ${defaultValue}`);
    return defaultValue;
  }
  return parsed;
}

const SCORE_CHANGE_EVENT_LIMIT = parsePositiveIntEnv('SECURITY_SCORE_CHANGE_EVENT_LIMIT', 200);
const SCORE_CHANGE_PUBLISH_CONCURRENCY = parsePositiveIntEnv('SECURITY_SCORE_CHANGE_PUBLISH_CONCURRENCY', 8);
const SECURITY_POSTURE_WORKER_CONCURRENCY = parsePositiveIntEnv('SECURITY_POSTURE_WORKER_CONCURRENCY', 3);

type ScanOrgsJobData = {
  type: 'scan-orgs';
  // Registration (boot) time, frozen across every repeat. Kept so jobs already
  // in Redis keep their shape; never read it as the tick time (#10478).
  queuedAt: string;
};

type ComputeOrgJobData = {
  type: 'compute-org';
  orgId: string;
  queuedAt: string;
};

type SecurityPostureJobData = ScanOrgsJobData | ComputeOrgJobData;

let securityPostureQueue: Queue<SecurityPostureJobData> | null = null;
let securityPostureWorker: Worker<SecurityPostureJobData> | null = null;

export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    })
  );
}

export type SecurityScoreChangeEvent = {
  orgId: string;
  deviceId: string;
  previousScore: number | null;
  currentScore: number;
  delta: number;
  previousRiskLevel: 'low' | 'medium' | 'high' | 'critical' | null;
  currentRiskLevel: 'low' | 'medium' | 'high' | 'critical';
  changedFactors: string[];
};

export async function publishSecurityScoreChangedEvents(
  changedDevices: SecurityScoreChangeEvent[],
  capturedAt: string,
  options?: {
    limit?: number;
    concurrency?: number;
  }
): Promise<{ attempted: number; published: number; failed: number }> {
  const limit = Math.max(1, options?.limit ?? SCORE_CHANGE_EVENT_LIMIT);
  const concurrency = Math.max(1, options?.concurrency ?? SCORE_CHANGE_PUBLISH_CONCURRENCY);
  const changedEvents = changedDevices.slice(0, limit);

  let published = 0;
  let failed = 0;

  await runWithConcurrency(changedEvents, concurrency, async (item) => {
    try {
      await publishEvent(
        'security.score_changed',
        item.orgId,
        {
          deviceId: item.deviceId,
          previousScore: item.previousScore,
          currentScore: item.currentScore,
          delta: item.delta,
          previousRiskLevel: item.previousRiskLevel,
          currentRiskLevel: item.currentRiskLevel,
          changedFactors: item.changedFactors,
          capturedAt
        },
        'security-posture-worker'
      );
      published++;
    } catch (error) {
      failed++;
      console.error(
        `[SecurityPostureWorker] Failed to publish security.score_changed for device ${item.deviceId}:`,
        error
      );
    }
  });

  return {
    attempted: changedEvents.length,
    published,
    failed
  };
}

export function getSecurityPostureQueue(): Queue<SecurityPostureJobData> {
  if (!securityPostureQueue) {
    // Instrumented so an enqueue inside a held DB context trips the #1105
    // tripwire instead of silently pinning a pooled connection (the bare
    // `new Queue` here is how the scan-orgs addBulk hold went unnoticed).
    securityPostureQueue = createInstrumentedQueue<SecurityPostureJobData>(SECURITY_POSTURE_QUEUE);
  }
  return securityPostureQueue;
}

// Quick Support exclusion: ephemeral devices (`devices.is_ephemeral`) live in
// the hidden per-partner 'quick_support' org and are a stranger's personal
// machine borrowed for one ~20-minute session. That org stays inside
// technicians' accessibleOrgIds for RLS reasons, so this fleet-wide sweep is
// NOT filtered for us; excluding the devices also drops the hidden org out of
// the fan-out entirely (it holds nothing but ephemeral devices). Only orgs
// that are live under a live partner are scanned.
export async function findSecurityPostureOrgRows(): Promise<Array<{ orgId: string }>> {
  return db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(and(
      sql`${devices.status} <> 'decommissioned' AND ${devices.isEphemeral} = false AND ${notParkedDeviceCondition()}`,
      orgIsLiveTenant(devices.orgId),
    ))
    .groupBy(devices.orgId);
}

async function processScanOrgs(now: Date): Promise<{ queued: number }> {
  // #1105 (BREEZE-K class): read the org list in its own short-lived context so
  // the fan-out enqueue below runs AFTER the transaction closes — addBulk is a
  // Redis round-trip that must not run while a pooled Postgres connection sits
  // idle-in-transaction. Mirrors metricAnomalies.ts; the worker handler
  // deliberately does not wrap this job type.
  const orgRows = await runWithSystemDbAccess(findSecurityPostureOrgRows);

  if (orgRows.length === 0) {
    return { queued: 0 };
  }

  const queue = getSecurityPostureQueue();
  const queuedAt = now.toISOString();
  // One compute-org per org per UTC hour: the slot dedupes a double-fired tick
  // within the hour but must advance hour to hour.
  const slotKey = queuedAt.slice(0, 13);
  await queue.addBulk(
    orgRows.map((row) => ({
      name: 'compute-org',
      data: {
        type: 'compute-org' as const,
        orgId: row.orgId,
        queuedAt
      },
      opts: {
        jobId: `security-posture-${row.orgId}-${slotKey}`,
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 200 }
      }
    }))
  );

  return { queued: orgRows.length };
}

async function processComputeOrg(data: ComputeOrgJobData): Promise<{
  orgId: string;
  devicesAudited: number;
  changedEventsPublished: number;
  changedEventsFailed: number;
  skipped?: 'tenant_inactive';
}> {
  // The sweep queued this org while it was live; it may not be any more.
  if (!(await isLiveTenantOrg(db, data.orgId))) {
    return {
      orgId: data.orgId,
      devicesAudited: 0,
      changedEventsPublished: 0,
      changedEventsFailed: 0,
      skipped: 'tenant_inactive',
    };
  }
  const result = await computeAndPersistOrgSecurityPosture(data.orgId);
  const published = await publishSecurityScoreChangedEvents(
    result.changedDevices,
    result.capturedAt
  );

  return {
    orgId: data.orgId,
    devicesAudited: result.summary.devicesAudited,
    changedEventsPublished: published.published,
    changedEventsFailed: published.failed
  };
}

export function createSecurityPostureWorker(): Worker<SecurityPostureJobData> {
  return new Worker<SecurityPostureJobData>(
    SECURITY_POSTURE_QUEUE,
    async (job: Job<SecurityPostureJobData>) => {
      const data = job.data;
      if (data.type === 'scan-orgs') {
        // Manages its own context: DB read inside, enqueue outside (#1105).
        // The wall clock, never `data.queuedAt`: a repeatable job reuses the
        // data it was registered with, so `queuedAt` is boot time on every
        // tick. Slotting compute-org job ids from it gave each org the same id
        // every hour, and BullMQ silently drops an add whose id is still held
        // by a retained completed job, so an org's hourly recompute was skipped
        // until that job was evicted or the worker restarted (#10478; same
        // pattern as #10031).
        return processScanOrgs(new Date());
      }
      return runWithSystemDbAccess(async () => processComputeOrg(data));
    },
    {
      connection: getBullMQConnection(),
      concurrency: SECURITY_POSTURE_WORKER_CONCURRENCY,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

async function scheduleSecurityPostureScan(): Promise<void> {
  const queue = getSecurityPostureQueue();
  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    if (job.name === 'scan-orgs') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'scan-orgs',
    {
      type: 'scan-orgs',
      queuedAt: new Date().toISOString()
    },
    {
      // Hourly at a registry-allocated minute (jobs/scheduleRegistry.ts).
      repeat: { pattern: jobSchedule('security-posture-scan') },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 }
    }
  );
}

export async function initializeSecurityPostureWorker(): Promise<void> {
  securityPostureWorker = createSecurityPostureWorker();
  attachWorkerObservability(securityPostureWorker, 'securityPostureWorker');
  securityPostureWorker.on('error', (error) => {
    console.error('[SecurityPostureWorker] Worker error:', error);
  });
  securityPostureWorker.on('failed', (job, error) => {
    console.error(`[SecurityPostureWorker] Job ${job?.id} failed:`, error);
  });

  await scheduleSecurityPostureScan();
  console.log('[SecurityPostureWorker] Security posture worker initialized');
}

export async function shutdownSecurityPostureWorker(): Promise<void> {
  if (securityPostureWorker) {
    await securityPostureWorker.close();
    securityPostureWorker = null;
  }
  if (securityPostureQueue) {
    await securityPostureQueue.close();
    securityPostureQueue = null;
  }
}
