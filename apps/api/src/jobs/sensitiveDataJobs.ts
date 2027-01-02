import { Job, Queue, Worker, type JobsOptions } from 'bullmq';
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';

import * as dbModule from '../db';
import { deviceCommands, devices, organizations, sensitiveDataPolicies, sensitiveDataScans } from '../db/schema';
import { CommandTypes } from '../services/commandQueue';
import { dispatchDeviceCommand } from '../services/dispatchDeviceCommand';
import { captureException } from '../services/sentry';
import { requestLikeFromSnapshot, writeAuditEvent } from '../services/auditEvents';
import { isCronDue } from '../services/cronDue';
import { reportUnevaluableSchedule, scheduleIsEvaluable } from '../services/unevaluableScheduleReport';
import { attachWorkerObservability } from './workerObservability';
import { getBullMQConnection } from '../services/redis';
import { isReusableState } from '../services/bullmqUtils';
import { PG_UUID_REGEX } from '../utils/uuid';
import { assertQueueJobName, parseQueueJobData } from '../services/bullmqValidation';
import { closeScheduleScan, isLateSlot, openScheduleScan, type ScanMinutes } from '../services/scheduleLookback';
import { sensitiveDataQueueJobDataSchema, type SensitiveDataQueueJobData } from './queueSchemas';
import {
  authorityAdmitsDevice,
  resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext,
  resolveSensitiveDataAuthority,
  resolveSensitiveDataAuthorityInCurrentSystemContext,
  type PersistedSensitiveDataAuthority,
} from '../services/sensitiveDataPolicyAuthority';
import { notHoldingOrgCondition, notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

const SENSITIVE_DATA_QUEUE = 'sensitive-data';
const POLICY_SCAN_INTERVAL_MS = 60 * 1000;

function parsePositiveIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return parsed;
}

const SENSITIVE_DATA_WORKER_CONCURRENCY = parsePositiveIntEnv('SENSITIVE_DATA_WORKER_CONCURRENCY', 6);
const SENSITIVE_DATA_ORG_CONCURRENCY_CAP = parsePositiveIntEnv('SENSITIVE_DATA_ORG_CONCURRENCY_CAP', 40);
const SENSITIVE_DATA_DEVICE_CONCURRENCY_CAP = parsePositiveIntEnv('SENSITIVE_DATA_DEVICE_CONCURRENCY_CAP', 1);
const SENSITIVE_DATA_ORG_QUEUE_BACKPRESSURE_LIMIT = parsePositiveIntEnv('SENSITIVE_DATA_ORG_QUEUE_BACKPRESSURE_LIMIT', 500);
const SENSITIVE_DATA_THROTTLE_REQUEUE_SECONDS = parsePositiveIntEnv('SENSITIVE_DATA_THROTTLE_REQUEUE_SECONDS', 20);
/**
 * How long a scan may stay `queued` (waiting for a slot, or with a lost
 * dispatch job) before it is failed as `queue_expired`, counted from the row's
 * creation. Dispatch refuses an expired row, so a throttled scan stops being
 * requeued; the scheduler tick fails expired rows whose job never runs.
 */
const SENSITIVE_DATA_SCAN_QUEUE_TTL_MINUTES = parsePositiveIntEnv('SENSITIVE_DATA_SCAN_QUEUE_TTL_MINUTES', 24 * 60);

function isQueueExpired(createdAt: Date | null | undefined, now: Date): boolean {
  return createdAt instanceof Date
    && createdAt.getTime() + SENSITIVE_DATA_SCAN_QUEUE_TTL_MINUTES * 60_000 <= now.getTime();
}

// Per-variant types are derived from the Zod union validated at the dequeue
// boundary so they can never drift from the schema (see queueSchemas.ts).
type DispatchScanJobData = Extract<SensitiveDataQueueJobData, { type: 'dispatch-scan' }>;

type SensitiveDataJobData = SensitiveDataQueueJobData;

let sensitiveDataQueue: Queue<SensitiveDataJobData> | null = null;
let sensitiveDataWorker: Worker<SensitiveDataJobData> | null = null;

function getSensitiveDataDispatchJobId(scanId: string): string {
  return `sensitive-scan-${scanId}`;
}

export function getSensitiveDataQueue(): Queue<SensitiveDataJobData> {
  if (!sensitiveDataQueue) {
    sensitiveDataQueue = new Queue<SensitiveDataJobData>(SENSITIVE_DATA_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return sensitiveDataQueue;
}

async function addUniqueSensitiveDataDispatchJob(
  data: DispatchScanJobData,
  opts: Omit<JobsOptions, 'jobId'> = {},
) {
  const queue = getSensitiveDataQueue();
  const stableJobId = getSensitiveDataDispatchJobId(data.scanId);
  const existing = await queue.getJob(stableJobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return { job: existing, added: false };
    }
    await existing.remove().catch((error) => {
      console.error(`[SensitiveDataJobs] Failed to remove stale job:`, error);
    });
  }

  const job = await queue.add(
    'dispatch-scan',
    data,
    {
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 500 },
      jobId: stableJobId,
      ...opts,
    }
  );
  return { job, added: true };
}

/**
 * Adds the dispatch job for a manual scan. `added` is false when the scan
 * already had a pending dispatch job, which is reused instead.
 */
export async function enqueueSensitiveDataScan(scanId: string): Promise<{ jobId: string | null; added: boolean }> {
  const { job, added } = await addUniqueSensitiveDataDispatchJob({ type: 'dispatch-scan', scanId, origin: 'manual' });
  return { jobId: typeof job.id === 'string' ? job.id : job.id ? String(job.id) : null, added };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseDetectionClasses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized) continue;
    unique.add(normalized);
  }
  return Array.from(unique);
}

function parsePolicySchedule(raw: unknown): {
  enabled: boolean;
  type: 'manual' | 'interval' | 'cron';
  intervalMinutes: number;
  cron: string | null;
  timezone: string;
  deviceIds: string[];
  lastRunAt: string | null;
} {
  if (!isRecord(raw)) {
    return {
      enabled: false,
      type: 'manual',
      intervalMinutes: 0,
      cron: null,
      timezone: 'UTC',
      deviceIds: [],
      lastRunAt: null
    };
  }

  const typeRaw = typeof raw.type === 'string' ? raw.type : 'manual';
  const type = typeRaw === 'interval' || typeRaw === 'cron' ? typeRaw : 'manual';
  const intervalMinutes = typeof raw.intervalMinutes === 'number'
    ? Math.max(5, Math.min(7 * 24 * 60, Math.floor(raw.intervalMinutes)))
    : 60;
  const cron = typeof raw.cron === 'string' && raw.cron.trim().length > 0 ? raw.cron.trim() : null;
  const timezone = typeof raw.timezone === 'string' && raw.timezone.trim().length > 0
    ? raw.timezone.trim()
    : 'UTC';
  const deviceIds = Array.isArray(raw.deviceIds)
    ? raw.deviceIds.filter((value): value is string => typeof value === 'string')
    : [];
  const lastRunAt = typeof raw.lastRunAt === 'string' ? raw.lastRunAt : null;

  return {
    enabled: raw.enabled !== false,
    type,
    intervalMinutes,
    cron,
    timezone,
    deviceIds,
    lastRunAt
  };
}

/** The minutes a run answers for (services/scheduleLookback.ts), and when the policy last changed. */
type PolicyLookback = { minutes: readonly Date[]; changedAt: Date };

export function shouldSchedulePolicy(rawSchedule: unknown, now: Date, lookback?: PolicyLookback): boolean {
  const schedule = parsePolicySchedule(rawSchedule);
  if (!schedule.enabled) return false;
  if (schedule.type === 'manual') return false;

  const lastRun = schedule.lastRunAt ? new Date(schedule.lastRunAt) : null;
  const hasLastRun = Boolean(lastRun) && Number.isFinite(lastRun?.getTime());

  if (schedule.type === 'interval') {
    if (!hasLastRun) return true;
    const elapsed = now.getTime() - (lastRun as Date).getTime();
    return elapsed >= schedule.intervalMinutes * 60 * 1000;
  }

  const { cron, timezone } = schedule;
  if (!cron) return false;
  // A run in this minute, or a later one that answered it while this scan was held up.
  if (hasLastRun && !isLateSlot(lastRun as Date, now)) return false;
  if (isCronDue(cron, timezone, now)) return true;
  // An occurrence no run saw is caught up, unless a run since then served it
  // or the policy changed after it. (A run counts as a change.)
  return lookback?.minutes.some((minute) => isLateSlot(minute, now)
    && !(hasLastRun && (lastRun as Date) >= minute)
    && lookback.changedAt <= minute
    && isCronDue(cron, timezone, minute)) ?? false;
}

/** False for an enabled schedule that cannot be evaluated; its policy is then reported. */
function policyScheduleIsEvaluable(policyId: string, rawSchedule: unknown): boolean {
  const schedule = parsePolicySchedule(rawSchedule);
  if (!schedule.enabled || schedule.type === 'manual') return true;
  const row = { kind: 'sensitive_data_policy', id: policyId } as const;
  // The device query casts each id to uuid.
  if (!schedule.deviceIds.every((id) => PG_UUID_REGEX.test(id))) {
    reportUnevaluableSchedule(row, 'malformed_schedule');
    return false;
  }
  return schedule.type !== 'cron' || scheduleIsEvaluable(row, schedule.cron ?? '', schedule.timezone);
}

async function getOrgRunningScans(orgId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(sensitiveDataScans)
    .where(and(
      eq(sensitiveDataScans.orgId, orgId),
      eq(sensitiveDataScans.status, 'running')
    ));
  return Number(row?.count ?? 0);
}

async function getOrgQueuedScans(orgId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(sensitiveDataScans)
    .where(and(
      eq(sensitiveDataScans.orgId, orgId),
      eq(sensitiveDataScans.status, 'queued')
    ));
  return Number(row?.count ?? 0);
}

async function getDeviceRunningScans(deviceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(sensitiveDataScans)
    .where(and(
      eq(sensitiveDataScans.deviceId, deviceId),
      eq(sensitiveDataScans.status, 'running')
    ));
  return Number(row?.count ?? 0);
}

async function getDevicePendingCommands(deviceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.type, CommandTypes.SENSITIVE_DATA_SCAN),
      sql`${deviceCommands.status} in ('pending', 'sent')`
    ));
  return Number(row?.count ?? 0);
}

async function requeueThrottledScan(
  data: DispatchScanJobData,
  summary: Record<string, unknown>,
  reason: string,
): Promise<void> {
  const queue = getSensitiveDataQueue();
  await queue.add('dispatch-scan', data, {
    delay: SENSITIVE_DATA_THROTTLE_REQUEUE_SECONDS * 1000,
    jobId: `${getSensitiveDataDispatchJobId(data.scanId)}-retry-${Date.now()}`,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 500 },
  });
  await db
    .update(sensitiveDataScans)
    .set({
      summary: {
        ...summary,
        throttle: {
          ...(isRecord(summary.throttle) ? summary.throttle : {}),
          throttled: true,
          reason,
          requeuedAt: new Date().toISOString(),
        },
      }
    })
    .where(eq(sensitiveDataScans.id, data.scanId));
}

export async function processDispatchScan(data: DispatchScanJobData): Promise<{
  dispatched: boolean;
  commandId: string | null;
}> {
  const [scan] = await db
    .select({
      id: sensitiveDataScans.id,
      orgId: sensitiveDataScans.orgId,
      deviceId: sensitiveDataScans.deviceId,
      policyId: sensitiveDataScans.policyId,
      requestedBy: sensitiveDataScans.requestedBy,
      status: sensitiveDataScans.status,
      startedAt: sensitiveDataScans.startedAt,
      createdAt: sensitiveDataScans.createdAt,
      summary: sensitiveDataScans.summary,
      policyAuthorityGeneration: sensitiveDataScans.policyAuthorityGeneration,
      policyScope: sensitiveDataPolicies.scope,
      policyClasses: sensitiveDataPolicies.detectionClasses,
      policyIsActive: sensitiveDataPolicies.isActive,
      policySchedule: sensitiveDataPolicies.schedule,
      policyOrgId: sensitiveDataPolicies.orgId,
      policyPartnerId: sensitiveDataPolicies.partnerId,
      executionAuthorityVersion: sensitiveDataPolicies.executionAuthorityVersion,
      executionAuthorityKind: sensitiveDataPolicies.executionAuthorityKind,
      executionAuthoritySiteIds: sensitiveDataPolicies.executionAuthoritySiteIds,
      executionAuthorityUserId: sensitiveDataPolicies.executionAuthorityUserId,
      executionAuthorityPrincipalKind: sensitiveDataPolicies.executionAuthorityPrincipalKind,
      executionAuthorityFingerprint: sensitiveDataPolicies.executionAuthorityFingerprint,
      executionAuthorityCapturedAt: sensitiveDataPolicies.executionAuthorityCapturedAt,
      executionAuthorityGeneration: sensitiveDataPolicies.executionAuthorityGeneration,
      deviceOrgId: devices.orgId,
      deviceSiteId: devices.siteId,
      devicePartnerId: organizations.partnerId,
    })
    .from(sensitiveDataScans)
    .leftJoin(sensitiveDataPolicies, eq(sensitiveDataPolicies.id, sensitiveDataScans.policyId))
    .innerJoin(devices, eq(devices.id, sensitiveDataScans.deviceId))
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(eq(sensitiveDataScans.id, data.scanId))
    .limit(1)
    .for('update', { of: sensitiveDataScans });

  if (!scan) return { dispatched: false, commandId: null };
  if (scan.status !== 'queued') {
    return { dispatched: false, commandId: null };
  }

  const summary = isRecord(scan.summary) ? scan.summary : {};
  const isScheduledScan = scan.policyAuthorityGeneration !== null || summary.source === 'policy_scheduler';
  const jobMatchesDurableOrigin = isScheduledScan
    ? data.origin === 'policy_scheduler'
      && data.authorityGeneration === scan.policyAuthorityGeneration
    : data.origin === 'manual';
  if (!jobMatchesDurableOrigin) {
    await db.update(sensitiveDataScans).set({
      status: 'failed',
      completedAt: new Date(),
      summary: {
        ...summary,
        dispatch: { deniedAt: new Date().toISOString(), error: 'authorization_invalid' },
      },
    }).where(eq(sensitiveDataScans.id, scan.id));
    return { dispatched: false, commandId: null };
  }
  const refuseDispatch = async (
    reason: 'device_org_changed' | 'requester_authority_revoked' | 'requester_out_of_scope',
  ) => {
    console.error(`[SensitiveDataJobs] Refusing scan dispatch: ${reason}`, {
      scanId: scan.id, deviceId: scan.deviceId, expectedOrgId: scan.orgId,
    });
    await db.update(sensitiveDataScans).set({
      status: 'failed',
      completedAt: new Date(),
      summary: {
        ...summary,
        dispatch: { deniedAt: new Date().toISOString(), error: reason },
      },
    }).where(eq(sensitiveDataScans.id, scan.id));
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId: scan.orgId,
      action: 'sensitive_data.scan.dispatch_denied',
      resourceType: 'sensitive_data_scan',
      resourceId: scan.id,
      actorType: 'system',
      result: 'failure',
      errorMessage: reason,
      details: { deviceId: scan.deviceId, reason },
    });
    return { dispatched: false, commandId: null };
  };
  const refuseOrgChanged = () => refuseDispatch('device_org_changed');

  // A scan waits for a slot at most until its queue expiry: past it the row is
  // failed rather than dispatched or requeued again.
  if (isQueueExpired(scan.createdAt, new Date())) {
    await db.update(sensitiveDataScans).set({
      status: 'failed',
      completedAt: new Date(),
      summary: {
        ...summary,
        dispatch: { ...(isRecord(summary.dispatch) ? summary.dispatch : {}), expiredAt: new Date().toISOString(), error: 'queue_expired' },
      },
    }).where(and(eq(sensitiveDataScans.id, scan.id), eq(sensitiveDataScans.status, 'queued')));
    return { dispatched: false, commandId: null };
  }

  if (!isScheduledScan && scan.deviceOrgId !== scan.orgId) {
    return refuseOrgChanged();
  }
  if (!isScheduledScan) {
    // A manual scan runs under its requester's authority, captured when it was
    // queued; it may have waited for a slot since. Re-check the requester live
    // (still active, still holds devices:execute in the scan's org) and that
    // their current site ceiling still covers the device. Serialized against
    // permission and membership changes on the user row, as the scheduled
    // branch is. A lookup failure throws and the job fails without a command.
    if (scan.requestedBy) {
      await db.execute(sql`select id from users where id = ${scan.requestedBy} for update`);
    }
    // The device's organization and site are re-read under the device row's
    // lock, as the scheduled branch does: the scan row's join above locked
    // only the scan, so a site or organization move committed since is seen
    // here and held until the command is created.
    const [currentDevice] = await db.select({
      orgId: devices.orgId,
      siteId: devices.siteId,
      partnerId: organizations.partnerId,
    }).from(devices).innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(eq(devices.id, scan.deviceId)).limit(1).for('update', { of: devices });
    if (!currentDevice || currentDevice.orgId !== scan.orgId) {
      return refuseOrgChanged();
    }
    const owner = { orgId: scan.orgId, partnerId: null } as const;
    const requester = await resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext(owner, scan.requestedBy);
    if (!requester) return refuseDispatch('requester_authority_revoked');
    if (!authorityAdmitsDevice(requester, owner, {
      orgId: currentDevice.orgId,
      siteId: currentDevice.siteId,
      partnerId: currentDevice.partnerId,
    })) {
      return refuseDispatch('requester_out_of_scope');
    }
  }
  if (isScheduledScan) {
    // Bind the final policy, creator and target snapshots through command
    // creation. Permission/membership triggers serialize on the user row.
    if (!scan.policyId) return { dispatched: false, commandId: null };
    const [currentPolicy] = await db.select().from(sensitiveDataPolicies)
      .where(eq(sensitiveDataPolicies.id, scan.policyId)).limit(1).for('update');
    if (!currentPolicy) return { dispatched: false, commandId: null };
    if (currentPolicy.executionAuthorityUserId) {
      await db.execute(sql`select id from users where id = ${currentPolicy.executionAuthorityUserId} for update`);
    }
    const [currentDevice] = await db.select({
      orgId: devices.orgId,
      siteId: devices.siteId,
      partnerId: organizations.partnerId,
    }).from(devices).innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(eq(devices.id, scan.deviceId)).limit(1).for('update', { of: devices });
    if (!currentDevice) return { dispatched: false, commandId: null };

    const currentSchedule = parsePolicySchedule(currentPolicy.schedule);
    const policy = {
      orgId: currentPolicy.orgId,
      partnerId: currentPolicy.partnerId,
      executionAuthorityVersion: currentPolicy.executionAuthorityVersion,
      executionAuthorityKind: currentPolicy.executionAuthorityKind,
      executionAuthoritySiteIds: currentPolicy.executionAuthoritySiteIds,
      executionAuthorityUserId: currentPolicy.executionAuthorityUserId,
      executionAuthorityPrincipalKind: currentPolicy.executionAuthorityPrincipalKind,
      executionAuthorityFingerprint: currentPolicy.executionAuthorityFingerprint,
      executionAuthorityCapturedAt: currentPolicy.executionAuthorityCapturedAt,
      executionAuthorityGeneration: currentPolicy.executionAuthorityGeneration,
    } as PersistedSensitiveDataAuthority;
    const authority = await resolveSensitiveDataAuthorityInCurrentSystemContext(policy);
    const owner = policy.orgId
      ? { orgId: policy.orgId, partnerId: null }
      : policy.partnerId
        ? { orgId: null, partnerId: policy.partnerId }
        : null;
    if (
      !authority
      || !currentPolicy.isActive
      || !currentSchedule.enabled
      || currentSchedule.type === 'manual'
      || summary.executionAuthorityFingerprint !== authority.fingerprint
      || summary.executionAuthorityGeneration !== authority.generation
      || scan.policyAuthorityGeneration !== authority.generation
      || data.origin !== 'policy_scheduler'
      || data.authorityGeneration !== authority.generation
      || !owner
      || !authorityAdmitsDevice(authority, owner, {
      orgId: currentDevice.orgId,
      siteId: currentDevice.siteId,
      partnerId: currentDevice.partnerId,
      })
    ) {
      await db
        .update(sensitiveDataScans)
        .set({
          status: 'failed',
          completedAt: new Date(),
          summary: {
            ...summary,
            dispatch: { deniedAt: new Date().toISOString(), error: 'authorization_invalid' },
          },
        })
        .where(eq(sensitiveDataScans.id, scan.id));
      return { dispatched: false, commandId: null };
    }
  }

  const orgRunning = await getOrgRunningScans(scan.orgId);
  if (orgRunning >= SENSITIVE_DATA_ORG_CONCURRENCY_CAP) {
    await requeueThrottledScan(data, summary, `org cap ${SENSITIVE_DATA_ORG_CONCURRENCY_CAP}`);
    return { dispatched: false, commandId: null };
  }

  const deviceRunning = await getDeviceRunningScans(scan.deviceId);
  if (deviceRunning >= SENSITIVE_DATA_DEVICE_CONCURRENCY_CAP) {
    await requeueThrottledScan(data, summary, `device cap ${SENSITIVE_DATA_DEVICE_CONCURRENCY_CAP}`);
    return { dispatched: false, commandId: null };
  }

  const pendingCommands = await getDevicePendingCommands(scan.deviceId);
  if (pendingCommands >= SENSITIVE_DATA_DEVICE_CONCURRENCY_CAP) {
    await requeueThrottledScan(data, summary, 'device queue busy');
    return { dispatched: false, commandId: null };
  }

  const request = isRecord(summary.request) ? summary.request : {};
  const scope = isRecord(request.scope)
    ? request.scope
    : (isRecord(scan.policyScope) ? scan.policyScope : {});

  const detectionClasses = parseDetectionClasses(request.detectionClasses);
  const fallbackClasses = parseDetectionClasses(scan.policyClasses);
  const resolvedClasses = detectionClasses.length > 0
    ? detectionClasses
    : (fallbackClasses.length > 0 ? fallbackClasses : ['credential']);

  const commandPayload = {
    scanId: scan.id,
    policyId: scan.policyId,
    scope,
    detectionClasses: resolvedClasses,
    ...(isScheduledScan ? { authorityGeneration: scan.policyAuthorityGeneration } : {}),
  };

  const claimConditions: SQL[] = [
    eq(sensitiveDataScans.id, scan.id),
    eq(sensitiveDataScans.status, 'queued'),
  ];
  if (isScheduledScan) {
    if (!scan.policyAuthorityGeneration) return { dispatched: false, commandId: null };
    claimConditions.push(eq(sensitiveDataScans.policyAuthorityGeneration, scan.policyAuthorityGeneration));
  }
  const claimed = await db
    .update(sensitiveDataScans)
    .set({
      status: 'running',
      startedAt: scan.startedAt ?? new Date(),
      summary: {
        ...summary,
        dispatch: {
          ...(isRecord(summary.dispatch) ? summary.dispatch : {}),
          requestedAt: new Date().toISOString()
        }
      }
    })
    .where(and(...claimConditions))
    .returning({ id: sensitiveDataScans.id });
  if (claimed.length !== 1) return { dispatched: false, commandId: null };

  // The command row is written through this (held) transaction; the push to a
  // live agent socket waits until it commits. A push before commit would let
  // the agent run a scan whose command row, and scan row update, could still
  // roll back. A rolled-back transaction drops the push with it.
  const queued = await dispatchDeviceCommand({
    deviceId: scan.deviceId,
    type: CommandTypes.SENSITIVE_DATA_SCAN,
    payload: commandPayload,
    // #5137: a scheduled scan names the policy's authority, checked above; it
    // is not a request that person made.
    ...(scan.requestedBy ? { userId: scan.requestedBy, requesterSession: !isScheduledScan } : {}),
    expectedOrgId: scan.orgId,
    preferHeartbeat: false,
    deferDelivery: true,
  });

  if (!queued.ok) {
    // The queue deliberately masks its ownership refusal as a missing device.
    // Re-read only for internal failure attribution; never expose the new org.
    if (queued.code === 'device_not_found') {
      const [currentDevice] = await db.select({ orgId: devices.orgId }).from(devices)
        .where(eq(devices.id, scan.deviceId)).limit(1);
      if (currentDevice && currentDevice.orgId !== scan.orgId) {
        return refuseOrgChanged();
      }
    }
    await db
      .update(sensitiveDataScans)
      .set({
        status: 'failed',
        completedAt: new Date(),
        summary: {
          ...summary,
          dispatch: {
            ...(isRecord(summary.dispatch) ? summary.dispatch : {}),
            failedAt: new Date().toISOString(),
            error: queued.error || 'Failed to dispatch command to device'
          }
        }
      })
      .where(eq(sensitiveDataScans.id, scan.id));
    return { dispatched: false, commandId: null };
  }

  const deliver = queued.deliver;
  if (deliver) {
    dbModule.runAfterDbContextCommit(`sensitive data scan ${scan.id}: deliver command`, deliver);
  }

  await db
    .update(sensitiveDataScans)
    .set({
      summary: {
        ...summary,
        dispatch: {
          ...(isRecord(summary.dispatch) ? summary.dispatch : {}),
          commandId: queued.command.id,
          commandStatus: queued.command.status,
          dispatchedAt: new Date().toISOString()
        }
      }
    })
    .where(eq(sensitiveDataScans.id, scan.id));

  return {
    dispatched: true,
    commandId: queued.command.id
  };
}

type SchedulablePolicy = {
  id: string;
  isActive: boolean;
  orgId: string | null;
  partnerId: string | null;
  scope: unknown;
  detectionClasses: unknown;
  schedule: unknown;
} & PersistedSensitiveDataAuthority;

async function claimPolicyOccurrence(
  policyId: string,
  now: Date,
  minutes: readonly Date[],
): Promise<{ policy: SchedulablePolicy; authority: Awaited<ReturnType<typeof resolveSensitiveDataAuthority>> } | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(
      hashtext('sensitive-data-policy-schedule'), hashtext(${policyId})
    )`);
    const [current] = await tx
      .select()
      .from(sensitiveDataPolicies)
      .where(eq(sensitiveDataPolicies.id, policyId))
      .limit(1);
    if (!current || !current.isActive) return null;
    if (!shouldSchedulePolicy(current.schedule, now, { minutes, changedAt: current.updatedAt })) return null;
    const authority = await resolveSensitiveDataAuthority(current);
    if (!authority) return null;
    const claimed = await tx
      .update(sensitiveDataPolicies)
      .set({
        schedule: {
          ...(isRecord(current.schedule) ? current.schedule : {}),
          lastRunAt: now.toISOString(),
        },
        updatedAt: new Date(),
      })
      .where(and(
        eq(sensitiveDataPolicies.id, policyId),
        eq(sensitiveDataPolicies.executionAuthorityFingerprint, authority.fingerprint),
      ))
      .returning({ id: sensitiveDataPolicies.id });
    if (claimed.length !== 1) return null;
    return { policy: current, authority };
  });
}

/**
 * Queue scheduled scans for ONE due policy. Exported so the integration suite
 * can prove the partner-wide device fan-out against real Postgres without
 * sweeping every active policy in the shared test DB.
 */
export async function schedulePolicyScans(policy: SchedulablePolicy, now: Date, minutes: readonly Date[] = []): Promise<number> {
  const claim = await claimPolicyOccurrence(policy.id, now, minutes);
  if (!claim?.authority) return 0;
  policy = claim.policy;
  const authority = claim.authority;
  // Resolve the policy owner's device-org pool (#2131): an org-owned policy
  // targets its own org; a partner-wide policy (orgId NULL) fans out to
  // every org under the owning partner. The per-org queue backpressure
  // check runs per member org so one saturated org doesn't starve the rest.
  let ownerOrgIds: string[];
  if (policy.orgId) {
    ownerOrgIds = [policy.orgId];
  } else if (policy.partnerId) {
    // Quick Support exclusion: the hidden per-partner 'quick_support' org holds
    // ephemeral devices — a stranger's personal machine borrowed for one
    // ~20-minute session. It sits under the partner like any other org and
    // stays inside technicians' accessibleOrgIds for RLS reasons, so this
    // partner->org fan-out is NOT filtered for us. Scanning a stranger's home
    // PC for PII/PHI is a privacy incident; the device filter below is the
    // second line of defense.
    const orgRows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(
        eq(organizations.partnerId, policy.partnerId),
        ne(organizations.type, 'quick_support'),
        notHoldingOrgCondition()
      ));
    ownerOrgIds = orgRows.map((row) => row.id);
  } else {
    ownerOrgIds = [];
  }

  const admittedOrgIds: string[] = [];
  const backpressuredOrgIds: string[] = [];
  for (const orgId of ownerOrgIds) {
    const orgQueued = await getOrgQueuedScans(orgId);
    if (orgQueued < SENSITIVE_DATA_ORG_QUEUE_BACKPRESSURE_LIMIT) {
      admittedOrgIds.push(orgId);
    } else {
      backpressuredOrgIds.push(orgId);
    }
  }
  if (backpressuredOrgIds.length > 0) {
    // A chronically backpressured member org under a partner-wide policy
    // would otherwise be starved of scans with no trace in the logs — the
    // policy still reports "scheduled" for the admitted orgs.
    console.warn(
      `[SensitiveDataJobs] policy ${policy.id}: skipped ${backpressuredOrgIds.length}/${ownerOrgIds.length} `
      + `backpressured org(s) this cycle: ${backpressuredOrgIds.join(', ')}`
    );
  }
  if (admittedOrgIds.length === 0) return 0;

  const schedule = parsePolicySchedule(policy.schedule);
  const conditions: SQL[] = [
    inArray(devices.orgId, admittedOrgIds),
    eq(devices.isEphemeral, false),
    notParkedDeviceCondition(),
    ne(devices.status, 'decommissioned')
  ];
  if (schedule.deviceIds.length > 0) {
    conditions.push(inArray(devices.id, schedule.deviceIds));
  }
  if (authority.siteIds !== null) {
    conditions.push(inArray(devices.siteId, authority.siteIds));
  }

  const targetDevices = await db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .where(and(...conditions));

  if (targetDevices.length === 0) return 0;

  const created = await db
    .insert(sensitiveDataScans)
    .values(
      targetDevices.map((device) => ({
        // Scan rows always take the DEVICE's org — identical to the
        // policy's org for org-owned policies, and the only correct org
        // for partner-wide ones.
        orgId: device.orgId,
        deviceId: device.id,
        policyId: policy.id,
        requestedBy: authority.userId,
        status: 'queued',
        policyAuthorityGeneration: authority.generation,
        summary: {
          source: 'policy_scheduler',
          executionAuthorityFingerprint: authority.fingerprint,
          executionAuthorityGeneration: authority.generation,
          policySchedule: {
            type: schedule.type,
            cron: schedule.cron,
            intervalMinutes: schedule.intervalMinutes
          },
          request: {
            scope: isRecord(policy.scope) ? policy.scope : {},
            detectionClasses: parseDetectionClasses(policy.detectionClasses)
          }
        }
      }))
    )
    .returning({ id: sensitiveDataScans.id });

  if (created.length > 0) {
    // Added only after the scheduler's transaction commits: a worker that ran
    // first would not see the row and would skip it, leaving it queued.
    const jobs = created.map((scan) => ({
      name: 'dispatch-scan' as const,
      data: {
        type: 'dispatch-scan' as const,
        scanId: scan.id,
        origin: 'policy_scheduler' as const,
        authorityGeneration: authority.generation,
      },
      opts: {
        jobId: `sensitive-scan-${scan.id}`,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 }
      }
    }));
    dbModule.runAfterDbContextCommit(`sensitive data: enqueue ${jobs.length} scheduled scan(s) for policy ${policy.id}`, async () => {
      try {
        await getSensitiveDataQueue().addBulk(jobs);
      } catch (error) {
        // The rows are committed; the scheduler tick fails them at their
        // queue expiry rather than leaving them queued forever.
        console.error(`[SensitiveDataJobs] policy ${policy.id}: ${jobs.length} scheduled scan job(s) could not be enqueued`, error);
        captureException(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  return created.length;
}

const QUEUE_EXPIRY_BATCH_SIZE = 1000;
/** Batches per tick (100,000 rows); a larger backlog finishes on later ticks. */
const QUEUE_EXPIRY_MAX_BATCHES = 100;
const QUEUE_EXPIRY_SAMPLE_SIZE = 20;

/** One expiry batch: its own system transaction, never joined to an ambient one. */
const runExpiryBatch = async <T>(fn: () => Promise<T>): Promise<T> => {
  const outside = dbModule.runOutsideDbContext;
  return typeof outside === 'function' ? outside(() => runWithSystemDbAccess(fn)) : runWithSystemDbAccess(fn);
};

/**
 * Fail every scan still `queued` past its queue expiry (created more than
 * SENSITIVE_DATA_SCAN_QUEUE_TTL_MINUTES ago): one whose dispatch job was lost
 * would otherwise stay queued forever and count against the org's queue
 * backpressure. Runs on every scheduler tick, before the scheduling
 * transaction and apart from it, in bounded batches that each end in their
 * own system context (rows another transaction holds are left for the next
 * tick), so a failure while scheduling cannot undo it and no one statement
 * locks the whole backlog. Returns the number failed.
 */
export async function expireStaleQueuedSensitiveDataScans(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - SENSITIVE_DATA_SCAN_QUEUE_TTL_MINUTES * 60_000);
  let count = 0;
  const sample: string[] = [];
  for (let batch = 0; batch < QUEUE_EXPIRY_MAX_BATCHES; batch++) {
    const expired = (await runExpiryBatch(() => db.execute(sql`
      UPDATE sensitive_data_scans
         SET status = 'failed',
             completed_at = ${now.toISOString()},
             summary = coalesce(summary, '{}'::jsonb) || jsonb_build_object(
               'dispatch',
               coalesce(summary->'dispatch', '{}'::jsonb)
                 || jsonb_build_object('expiredAt', ${now.toISOString()}::text, 'error', 'queue_expired')
             )
       WHERE id IN (
               SELECT id FROM sensitive_data_scans
                WHERE status = 'queued'
                  AND created_at < ${cutoff.toISOString()}
                ORDER BY created_at
                LIMIT ${QUEUE_EXPIRY_BATCH_SIZE}
                FOR UPDATE SKIP LOCKED
             )
         AND status = 'queued'
      RETURNING id
    `))) as unknown as Array<{ id: string }> | undefined;
    const rows = expired ?? [];
    count += rows.length;
    for (const row of rows) {
      if (sample.length >= QUEUE_EXPIRY_SAMPLE_SIZE) break;
      sample.push(row.id);
    }
    if (rows.length < QUEUE_EXPIRY_BATCH_SIZE) break;
  }
  if (count > 0) {
    console.warn(`[SensitiveDataJobs] failed ${count} scan(s) still queued past the queue expiry`, { scanIds: sample });
  }
  return count;
}

async function processSchedulePolicies(now: Date, minutes: ScanMinutes, failedPolicyIds: string[]): Promise<{
  scheduledPolicies: number;
  scansQueued: number;
}> {
  const policies = await db
    .select({
      id: sensitiveDataPolicies.id,
      orgId: sensitiveDataPolicies.orgId,
      partnerId: sensitiveDataPolicies.partnerId,
      scope: sensitiveDataPolicies.scope,
      detectionClasses: sensitiveDataPolicies.detectionClasses,
      schedule: sensitiveDataPolicies.schedule,
      isActive: sensitiveDataPolicies.isActive,
      updatedAt: sensitiveDataPolicies.updatedAt,
      executionAuthorityVersion: sensitiveDataPolicies.executionAuthorityVersion,
      executionAuthorityKind: sensitiveDataPolicies.executionAuthorityKind,
      executionAuthoritySiteIds: sensitiveDataPolicies.executionAuthoritySiteIds,
      executionAuthorityUserId: sensitiveDataPolicies.executionAuthorityUserId,
      executionAuthorityPrincipalKind: sensitiveDataPolicies.executionAuthorityPrincipalKind,
      executionAuthorityFingerprint: sensitiveDataPolicies.executionAuthorityFingerprint,
      executionAuthorityCapturedAt: sensitiveDataPolicies.executionAuthorityCapturedAt,
      executionAuthorityGeneration: sensitiveDataPolicies.executionAuthorityGeneration,
    })
    .from(sensitiveDataPolicies)
    .where(eq(sensitiveDataPolicies.isActive, true));

  if (policies.length === 0) return { scheduledPolicies: 0, scansQueued: 0 };

  let scheduledPolicies = 0;
  let scansQueued = 0;

  for (const policy of policies) {
    if (!policyScheduleIsEvaluable(policy.id, policy.schedule)) continue;
    const lookback = { minutes: minutes(policy.id), changedAt: policy.updatedAt };
    if (!shouldSchedulePolicy(policy.schedule, now, lookback)) continue;

    try {
      // Its own savepoint: a policy that fails takes back its own claim and scans only.
      const queued = await dbModule.withDbTransaction(() => schedulePolicyScans(policy, now, lookback.minutes));
      if (queued > 0) {
        scansQueued += queued;
        scheduledPolicies++;
      }
    } catch (error) {
      failedPolicyIds.push(policy.id);
      console.error(`[SensitiveDataJobs] policy ${policy.id} could not be scheduled; the next runs ask again:`, error);
      captureException(error, undefined, policy.orgId ? { org_id: policy.orgId } : undefined, { fingerprint: ['sensitive-data', 'schedule-policy-failed'] });
    }
  }

  return { scheduledPolicies, scansQueued };
}

export function createSensitiveDataWorker(): Worker<SensitiveDataJobData> {
  return new Worker<SensitiveDataJobData>(
    SENSITIVE_DATA_QUEUE,
    async (job: Job<SensitiveDataJobData>) => {
      // The wall clock at the start of the tick, never `data.scanAt`: a
      // repeatable job reuses the data it was registered with, so `scanAt` is
      // boot time on every tick. Evaluating against it froze cron due-ness and
      // stamped that same time as `lastRunAt`, so a policy ran at most once per
      // boot (#10031). One reading serves the expiry pass and the scheduling.
      const now = new Date();
      // The job is validated before anything is written.
      const data = parseQueueJobData(SENSITIVE_DATA_QUEUE, job, sensitiveDataQueueJobDataSchema);
      if (data.type === 'dispatch-scan') {
        assertQueueJobName(SENSITIVE_DATA_QUEUE, job, 'dispatch-scan');
        return runWithSystemDbAccess(() => processDispatchScan(data));
      }
      assertQueueJobName(SENSITIVE_DATA_QUEUE, job, 'schedule-policies');
      // Before the scheduling transaction and apart from it: each batch
      // ends on its own (see expireStaleQueuedSensitiveDataScans).
      await expireStaleQueuedSensitiveDataScans(now);
      const minutes = await openScheduleScan(SENSITIVE_DATA_QUEUE, now);
      const failedPolicyIds: string[] = [];
      const scheduled = await runWithSystemDbAccess(() => processSchedulePolicies(now, minutes, failedPolicyIds));
      await closeScheduleScan(SENSITIVE_DATA_QUEUE, now, minutes, failedPolicyIds);
      return scheduled;
    },
    {
      connection: getBullMQConnection(),
      concurrency: SENSITIVE_DATA_WORKER_CONCURRENCY,
      lockDuration: 120_000,
      lockRenewTime: 60_000,
    }
  );
}

async function schedulePolicyWorker(): Promise<void> {
  const queue = getSensitiveDataQueue();
  const repeatable = await queue.getRepeatableJobs();
  for (const job of repeatable) {
    if (job.name === 'schedule-policies') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'schedule-policies',
    { type: 'schedule-policies', scanAt: new Date().toISOString() },
    {
      repeat: { every: POLICY_SCAN_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 100 }
    }
  );
}

export async function initializeSensitiveDataWorkers(): Promise<void> {
  sensitiveDataWorker = createSensitiveDataWorker();
  attachWorkerObservability(sensitiveDataWorker, 'sensitiveDataWorker');
  sensitiveDataWorker.on('error', (error) => {
    console.error('[SensitiveDataWorker] Worker error:', error);
  });
  sensitiveDataWorker.on('failed', (job, error) => {
    console.error(`[SensitiveDataWorker] Job ${job?.id} failed:`, error);
  });

  await schedulePolicyWorker();
  console.log('[SensitiveDataWorker] Sensitive data workers initialized');
}

export async function shutdownSensitiveDataWorkers(): Promise<void> {
  if (sensitiveDataWorker) {
    await sensitiveDataWorker.close();
    sensitiveDataWorker = null;
  }
  if (sensitiveDataQueue) {
    await sensitiveDataQueue.close();
    sensitiveDataQueue = null;
  }
}
