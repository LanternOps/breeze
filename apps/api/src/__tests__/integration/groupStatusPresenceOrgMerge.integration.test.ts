/**
 * An org merge ends what was known about both organizations' status groups
 * (#13956), against the real `executeOrgMerge`, real Postgres and real Redis.
 *
 * A merge repoints the loser's groups and devices to the survivor without a
 * whole-group evaluation, so nothing else would end a recorded "no status
 * group here" for either organization before its 60 s TTL:
 *   1. the survivor recorded absence, the loser has a status group: after the
 *      merge a survivor device's status change is queued and evaluated
 *      against the group it inherited;
 *   2. the loser recorded absence and a status-only job for one of its
 *      devices is still queued (its payload carries the loser's org id): after
 *      the merge, into a survivor with a status group, that job evaluates the
 *      device instead of being skipped on the loser's absence.
 */
import './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import {
  deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
} from '../../jobs/deviceGroupJobs';
import { getOfflineQueue, shutdownOfflineDetector, transitionDeviceOffline } from '../../jobs/offlineDetector';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { executeOrgMerge } from '../../services/orgMerge';
import { closeRedis } from '../../services/redis';
import { statusGroupsKnownAbsent } from '../../services/statusGroupPresence';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const OFFLINE_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'offline' }],
};

let priorDrain: string | undefined;
beforeEach(async () => {
  priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
  process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
  await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  await getOfflineQueue().obliterate({ force: true }).catch(() => {});
});
afterEach(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});
afterAll(async () => {
  await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  await getOfflineQueue().obliterate({ force: true }).catch(() => {});
  await shutdownDeviceGroupJobs();
  await shutdownOfflineDetector();
  await closeRedis();
});

interface Pair { env: TestEnvironment; loser: string; loserSite: string; survivor: string; survivorSite: string }

async function pair(): Promise<Pair> {
  const env = await setupTestEnvironment();
  const survivor = await createOrganization({ partnerId: env.partner.id });
  const survivorSite = await createSite({ orgId: survivor.id });
  return { env, loser: env.organization.id, loserSite: env.site.id, survivor: survivor.id, survivorSite: survivorSite.id };
}

async function merge(p: Pair) {
  return executeOrgMerge({ loserOrgId: p.loser, survivorOrgId: p.survivor, partnerId: p.env.partner.id,
    performedBy: p.env.user.id, performedByEmail: p.env.user.email });
}

async function seedDevices(orgId: string, siteId: string, count: number) {
  return withSystemDbAccessContext(() => db.insert(devices).values(Array.from({ length: count }, () => ({
    orgId, siteId, agentId: `agent-${randomUUID()}`, hostname: `wks-${randomUUID().slice(0, 6)}`,
    osType: 'windows' as const, osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0',
    status: 'online' as const, lastSeenAt: new Date(Date.now() - 600_000),
  }))).returning({ id: devices.id, agentId: devices.agentId }));
}

async function seedStatusGroup(orgId: string): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(deviceGroups).values({
      orgId, name: `offline ${randomUUID().slice(0, 8)}`, type: 'dynamic',
      filterConditions: OFFLINE_FILTER, filterFieldsUsed: extractFieldsFromFilter(OFFLINE_FILTER),
    }).returning({ id: deviceGroups.id });
    return row!.id;
  });
}

async function queuedJob(deviceId: string) {
  const queue = getDeviceGroupReevaluationQueue();
  for (let i = 0; i < 20; i += 1) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(deviceId));
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

async function goOffline(device: { id: string; agentId: string }) {
  expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
  return queuedJob(device.id);
}

/** Run one transition's job in an org with no status group, so its absence is learned. */
async function learnAbsence(orgId: string, device: { id: string; agentId: string }) {
  const job = await goOffline(device);
  expect(job).toBeDefined();
  await runDeviceGroupReevaluationJob(job!.data);
  await job!.remove();
  expect(await statusGroupsKnownAbsent(orgId)).toBe(true);
}

async function memberIds(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db.select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((row) => row.deviceId).sort();
}

describe('an org merge ends what was known about status groups (#13956)', () => {
  runDb('survivor recorded absence, loser has a status group: a status change after the merge is evaluated', async () => {
    const p = await pair();
    const [survivorFirst, survivorSecond] = await seedDevices(p.survivor, p.survivorSite, 2);
    const groupId = await seedStatusGroup(p.loser);
    await learnAbsence(p.survivor, survivorFirst!);

    await merge(p);
    expect(await statusGroupsKnownAbsent(p.survivor)).toBe(false);

    const job = await goOffline(survivorSecond!);
    expect(job).toBeDefined();
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(groupId)).toEqual([survivorSecond!.id]);
  }, 60_000);

  runDb('a queued status-only job carrying the loser org id is evaluated, not skipped on the loser\'s absence', async () => {
    const p = await pair();
    const [loserFirst, loserSecond] = await seedDevices(p.loser, p.loserSite, 2);
    const groupId = await seedStatusGroup(p.survivor);

    // Queued while nothing is known about the loser.
    const pending = await goOffline(loserSecond!);
    expect(pending).toBeDefined();
    expect(pending!.data.orgId).toBe(p.loser);
    // Then the loser's absence is learned from another of its devices.
    await learnAbsence(p.loser, loserFirst!);

    await merge(p);
    expect(await statusGroupsKnownAbsent(p.loser)).toBe(false);

    await runDeviceGroupReevaluationJob(pending!.data);
    // Now in the survivor, offline: a member of the survivor's status group.
    expect((await memberIds(groupId))).toContain(loserSecond!.id);
  }, 60_000);
});
