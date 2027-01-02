/**
 * A dynamic group whose rule uses `status` follows a device through the real
 * heartbeat route and a real device-group re-evaluation worker (#13430 item 6).
 *
 * The device is enrolled through the enrollment route and beats through the
 * heartbeat route, both against real Postgres as `breeze_app`. Its offline leg
 * is the WS close path's writer (`transitionDeviceOffline`). No job is run by
 * hand: `createDeviceGroupReevaluationWorker` takes each request from real
 * Redis after its delay, exactly as the API process runs it.
 *
 * `groupStatusFreshness.integration.test.ts` covers the offline detector's two
 * writers, the per-field filtering and the coalescing of flaps.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { Job, Worker } from 'bullmq';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, enrollmentKeys } from '../../db/schema';
import {
  DEVICE_GROUP_REEVALUATION_DELAY_MS,
  createDeviceGroupReevaluationWorker,
  getDeviceGroupReevaluationQueue,
  shutdownDeviceGroupJobs,
  type DeviceGroupReevaluationJobData,
} from '../../jobs/deviceGroupJobs';
import { shutdownOfflineDetector, transitionDeviceOffline } from '../../jobs/offlineDetector';
import { enrollmentRoutes } from '../../routes/agents/enrollment';
import { heartbeatRoutes } from '../../routes/agents/heartbeat';
import { hashEnrollmentKey } from '../../services/enrollmentKeySecurity';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { closeRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/** Long enough for the request's delay plus the worker's run on a loaded host. */
const STEP_TIMEOUT_MS = DEVICE_GROUP_REEVALUATION_DELAY_MS + 25_000;

const ONLINE_RULE: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'online' }],
};
const OFFLINE_RULE: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'offline' }],
};

let worker: Worker<DeviceGroupReevaluationJobData> | null = null;
/** Every job the worker completed, in completion order. */
const completed: DeviceGroupReevaluationJobData[] = [];

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  worker = createDeviceGroupReevaluationWorker();
  worker.on('completed', (job: Job<DeviceGroupReevaluationJobData>) => { completed.push(job.data); });
  await worker.waitUntilReady();
});

afterAll(async () => {
  if (worker) await worker.close();
  await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  await shutdownDeviceGroupJobs();
  await shutdownOfflineDetector();
  await closeRedis();
});

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function seedOrg() {
  const suffix = randomUUID().slice(0, 8);
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const rawKey = `status-worker-${suffix}`;
  await withSystemDbAccessContext(() => db.insert(enrollmentKeys).values({
    orgId: org.id, siteId: site.id, name: `Status worker ${suffix}`, key: hashEnrollmentKey(rawKey),
    keySecretHash: null, usageCount: 0, maxUsage: null, expiresAt: null,
  }));
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, rawKey, suffix };
}
type SeededOrg = Awaited<ReturnType<typeof seedOrg>>;

async function enrollDevice(org: SeededOrg) {
  const app = new Hono();
  app.route('/agents', enrollmentRoutes);
  const response = await app.request('/agents/enroll', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enrollmentKey: org.rawKey, hostname: `wks-status-${org.suffix}`, osType: 'windows',
      osVersion: 'Integration Windows', architecture: 'amd64', agentVersion: '1.0.0-test',
    }),
  });
  expect(response.status).toBe(201);
  const body = await response.json() as { deviceId: string; agentId: string };
  return { deviceId: body.deviceId, agentId: body.agentId, orgId: org.orgId, siteId: org.siteId, partnerId: org.partnerId };
}
type EnrolledDevice = Awaited<ReturnType<typeof enrollDevice>>;

/** The heartbeat route behind a stand-in for the agent auth middleware only. */
async function heartbeat(device: EnrolledDevice): Promise<void> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: device.deviceId, agentId: device.agentId, orgId: device.orgId, siteId: device.siteId,
      partnerId: device.partnerId, role: 'agent', isPreAssignment: false,
    } as never);
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  const response = await app.request(`/agents/${device.agentId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'ok', agentVersion: '1.0.0-test', metricsAvailable: false }),
  });
  expect(response.status).toBe(200);
}

async function insertDynamicGroup(orgId: string, filter: FilterConditionGroup): Promise<string> {
  const [row] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
    orgId, name: `status ${randomUUID().slice(0, 8)}`, type: 'dynamic',
    filterConditions: filter, filterFieldsUsed: extractFieldsFromFilter(filter),
  }).returning({ id: deviceGroups.id }));
  return row!.id;
}

/** The status groups the device is a member of, by rule value. */
async function statusGroupsOf(deviceId: string, groups: { online: string; offline: string }): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.deviceId, deviceId)));
  const ids = new Set(rows.map((row) => row.groupId));
  return (['online', 'offline'] as const).filter((key) => ids.has(groups[key]));
}

async function deviceStatus(deviceId: string): Promise<string | null> {
  const [row] = await withSystemDbAccessContext(() => db
    .select({ status: devices.status }).from(devices).where(eq(devices.id, deviceId)).limit(1));
  return row?.status ?? null;
}

/** Completed status-transition jobs for the device, requested at or after `sinceMs`. */
const statusJobsQueuedSince = (deviceId: string, sinceMs: number) => completed.filter((job) =>
  job.deviceId === deviceId && job.reason === 'status_transition' && job.changedFields.includes('status')
  && Date.parse(job.queuedAt) >= sinceMs);

describe('a status group follows the real heartbeat through a real re-evaluation worker', () => {
  runDb('online after a beat, offline after the WS close, online again after the next beat', async () => {
    const org = await seedOrg();
    const groups = {
      online: await insertDynamicGroup(org.orgId, ONLINE_RULE),
      offline: await insertDynamicGroup(org.orgId, OFFLINE_RULE),
    };
    const device = await enrollDevice(org);

    // The first beat brings the device online and the worker puts it in the
    // online group. This step does not single out the beat's request: the
    // enrollment's own request is still delayed under the same job id, so
    // the two run as one job.
    await heartbeat(device);
    expect(await deviceStatus(device.deviceId)).toBe('online');
    await waitFor(() => statusGroupsOf(device.deviceId, groups), (g) => g.join() === 'online', 'online group after the first beat');

    // The WS close path's writer: the worker moves it to the offline group.
    expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
    await waitFor(() => statusGroupsOf(device.deviceId, groups), (g) => g.join() === 'offline', 'offline group after the WS close');

    // The next beat brings it back. Only the heartbeat's own status request
    // can move it: the beat changes no other field a group here reads. The
    // worker records the job that did it once the job completes, which can
    // be just after the membership commit is visible.
    const returnedAt = Date.now();
    await heartbeat(device);
    expect(await deviceStatus(device.deviceId)).toBe('online');
    await waitFor(() => statusGroupsOf(device.deviceId, groups), (g) => g.join() === 'online', 'online group after the returning beat');
    await waitFor(async () => statusJobsQueuedSince(device.deviceId, returnedAt).length, (n) => n >= 1,
      'the returning beat\'s status job in the completed record');
  }, STEP_TIMEOUT_MS * 3 + 30_000);
});
