/**
 * Real-Postgres + real-Redis proof that a dynamic group whose rule uses
 * `status` follows a device's online/offline transitions.
 *
 * Every `devices.status` writer calls `requestStatusTransitionReevaluation`
 * after its write commits, with the previous status read in the same
 * statement. This suite drives the offline detector's two real writers
 * (`processMarkOffline`, the sweep job, and `transitionDeviceOffline`, the WS
 * close path) and checks:
 *   1. the device joins a `status = offline` group after going offline and
 *      leaves it when a heartbeat brings it back;
 *   2. the re-evaluation only runs groups whose rule uses `status` (the filter
 *      engine's per-group evaluator is wrapped to record each call);
 *   3. ten transitions inside the 5 s delay window coalesce into one job.
 *
 * The job is run exactly as the BullMQ worker runs it
 * (`runDeviceGroupReevaluationJob`), against forced RLS. The online leg here
 * is the heartbeat's status write alone; `groupStatusWorker.integration.test.ts`
 * drives the heartbeat route itself with a real re-evaluation worker.
 */
import './setup';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import {
  deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue,
  previousDeviceStatus,
  requestStatusTransitionReevaluation,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
} from '../../jobs/deviceGroupJobs';
import {
  getOfflineQueue,
  offlineTransitionId,
  processMarkOffline,
  shutdownOfflineDetector,
  transitionDeviceOffline,
} from '../../jobs/offlineDetector';
import { closeRedis } from '../../services/redis';
import {
  deviceMatchesFilter,
  deviceMatchesFilters,
  extractFieldsFromFilter,
  type FilterConditionGroup,
} from '../../services/filterEngine';
import { setupTestEnvironment } from './db-utils';

// Record every per-group evaluation (the read phase evaluates candidate groups
// through deviceMatchesFilters, a group alone through deviceMatchesFilter)
// while keeping the real SQL behind it.
vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    deviceMatchesFilter: vi.fn(actual.deviceMatchesFilter),
    deviceMatchesFilters: vi.fn(actual.deviceMatchesFilters),
  };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

const OFFLINE_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'offline' }],
};

const SERVER_HOSTNAME_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }],
};

async function seedDevice(orgId: string, siteId: string, hostname: string, lastSeenAt: Date) {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId: `agent-${randomUUID()}`,
        hostname,
        osType: 'windows',
        osVersion: '10',
        architecture: 'amd64',
        agentVersion: '1.0.0',
        status: 'online',
        lastSeenAt,
      })
      .returning({ id: devices.id, agentId: devices.agentId });
    return row!;
  });
}

async function seedDynamicGroup(orgId: string, filter: FilterConditionGroup): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(deviceGroups)
      .values({
        orgId,
        name: `dyn ${randomUUID().slice(0, 8)}`,
        type: 'dynamic',
        filterConditions: filter,
        filterFieldsUsed: extractFieldsFromFilter(filter),
      })
      .returning({ id: deviceGroups.id });
    return row!.id;
  });
}

async function memberDeviceIds(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(async () =>
    db
      .select({ deviceId: deviceGroupMemberships.deviceId, addedBy: deviceGroupMemberships.addedBy })
      .from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.groupId, groupId)),
  );
  for (const row of rows) expect(row.addedBy).toBe('dynamic_rule');
  return rows.map((r) => r.deviceId).sort();
}

/**
 * A heartbeat's liveness write: status back to 'online' with the previous
 * status read in the same statement, then the request, which waits for the
 * commit.
 */
async function heartbeatOnline(deviceId: string, orgId: string, lastSeenAt: Date): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const [row] = await db
      .update(devices)
      .set({ status: 'online', lastSeenAt })
      .where(eq(devices.id, deviceId))
      .returning({ previousStatus: previousDeviceStatus() });
    requestStatusTransitionReevaluation({ deviceId, orgId, from: row?.previousStatus ?? null, to: 'online' });
  });
}

/** The enqueue is fire-and-forget after commit, so wait for it to land. */
async function awaitQueuedJob(deviceId: string) {
  const queue = getDeviceGroupReevaluationQueue();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(deviceId));
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no re-evaluation job was enqueued for device ${deviceId}`);
}

/**
 * The rule fields of every group the evaluator ran, deduplicated: a group whose
 * membership changes is evaluated a second time once the export lock is held.
 */
const evaluatedRuleFields = () => [
  ...new Set([
    ...vi.mocked(deviceMatchesFilter).mock.calls.map((call) => call[1]),
    ...vi.mocked(deviceMatchesFilters).mock.calls.flatMap((call) => call[1].map((entry) => entry.filter)),
  ].flatMap((filter) => extractFieldsFromFilter(filter))),
].sort();

describe('dynamic groups follow device status transitions', () => {
  beforeEach(async () => {
    vi.mocked(deviceMatchesFilter).mockClear();
    vi.mocked(deviceMatchesFilters).mockClear();
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
    await getOfflineQueue().obliterate({ force: true }).catch(() => {});
  });

  afterAll(async () => {
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
    await getOfflineQueue().obliterate({ force: true }).catch(() => {});
    await shutdownDeviceGroupJobs();
    await shutdownOfflineDetector();
    await closeRedis();
  });

  runDb('a device going offline joins a status=offline group and leaves it when it comes back', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const groupId = await seedDynamicGroup(orgId, OFFLINE_FILTER);
    const observedLastSeenAt = new Date(Date.now() - 600_000).toISOString();
    const device = await seedDevice(orgId, env.site.id, 'wks-status', new Date(observedLastSeenAt));

    // The offline sweep's job: the real CAS write.
    const marked = await processMarkOffline({
      type: 'mark-offline',
      deviceId: device.id,
      orgId,
      observedLastSeenAt,
      transitionId: offlineTransitionId(orgId, device.id, observedLastSeenAt),
    });
    expect(marked.transitioned).toBe(true);

    const offlineJob = await awaitQueuedJob(device.id);
    expect(offlineJob.data).toEqual(expect.objectContaining({
      eventType: 'device.updated',
      changedFields: ['status'],
      reason: 'status_transition',
    }));
    // Stale until the job runs.
    expect(await memberDeviceIds(groupId)).toEqual([]);
    await runDeviceGroupReevaluationJob(offlineJob.data);
    expect(await memberDeviceIds(groupId)).toEqual([device.id]);
    await offlineJob.remove();

    await heartbeatOnline(device.id, orgId, new Date());
    const onlineJob = await awaitQueuedJob(device.id);
    expect(onlineJob.data.changedFields).toEqual(['status']);
    await runDeviceGroupReevaluationJob(onlineJob.data);
    expect(await memberDeviceIds(groupId)).toEqual([]);
    await onlineJob.remove();

    // A beat that finds the device already online changes no status and
    // requests nothing.
    await heartbeatOnline(device.id, orgId, new Date());
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await getDeviceGroupReevaluationQueue().getJob(deviceGroupReevaluationJobId(device.id))).toBeUndefined();
  }, 30_000);

  runDb('a group not using status is not evaluated', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const statusGroupId = await seedDynamicGroup(orgId, OFFLINE_FILTER);
    // The device matches this rule, so an evaluation would add it.
    const hostnameGroupId = await seedDynamicGroup(orgId, SERVER_HOSTNAME_FILTER);
    const device = await seedDevice(orgId, env.site.id, 'srv-status', new Date(Date.now() - 600_000));

    // The WS close path's writer.
    expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
    const job = await awaitQueuedJob(device.id);
    await runDeviceGroupReevaluationJob(job.data);

    expect(await memberDeviceIds(statusGroupId)).toEqual([device.id]);
    expect(await memberDeviceIds(hostnameGroupId)).toEqual([]);
    expect(evaluatedRuleFields()).toEqual(['status']);

    // Positive control: the same spy does see the hostname group when a
    // hostname change is requested.
    vi.mocked(deviceMatchesFilter).mockClear();
    vi.mocked(deviceMatchesFilters).mockClear();
    await runDeviceGroupReevaluationJob({ ...job.data, changedFields: ['hostname'] });
    expect(evaluatedRuleFields()).toEqual(['hostname']);
    expect(await memberDeviceIds(hostnameGroupId)).toEqual([device.id]);
  }, 30_000);

  runDb('ten flaps inside the coalescing window produce one job', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const groupId = await seedDynamicGroup(orgId, OFFLINE_FILTER);
    const start = Date.now() - 600_000;
    const device = await seedDevice(orgId, env.site.id, 'wks-flap', new Date(start));

    // Five offline/online pairs: each offline leg is the WS close path's
    // write, each online leg a heartbeat with a later last_seen_at.
    for (let i = 1; i <= 5; i += 1) {
      expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
      await heartbeatOnline(device.id, orgId, new Date(start + i * 1_000));
    }

    const job = await awaitQueuedJob(device.id);
    // Let every after-commit enqueue settle before counting.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const counts = await getDeviceGroupReevaluationQueue().getJobCounts(
      'delayed', 'waiting', 'active', 'completed', 'failed',
    );
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(1);
    const latest = await getDeviceGroupReevaluationQueue().getJob(job.id!);
    expect(latest!.data.changedFields).toEqual(['status']);

    // The one job sees the final state: online, so not a member.
    await runDeviceGroupReevaluationJob(latest!.data);
    expect(await memberDeviceIds(groupId)).toEqual([]);
  }, 30_000);
});
