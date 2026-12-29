/**
 * A known "no group here uses status" never outlives the group that ends it
 * (#13956), against real Postgres, real Redis and the real save and
 * evaluation paths.
 *
 * Once a re-evaluation job has found that no dynamic group in an organization
 * can use status, later status transitions there queue no job
 * (`services/statusGroupPresence.ts`). Cases:
 *   1. an org group saved with a status rule (the real save path, which
 *      evaluates the group inline): the very next transition is queued and
 *      evaluated;
 *   2. a partner group with a status rule, once its per-organization
 *      evaluation runs: the next transition is queued and evaluated;
 *   3. a transition that commits after the save's evaluation read the devices
 *      (driven from inside the read) but before the save commits is still
 *      queued: the evaluation began before the read;
 *   4. an org group edited to add a status condition (the real update path): the next transition is queued and evaluated;
 *   5. a job that records absence while a save's transaction is still open is
 *      never believed: not while the evaluation is in flight, nor after its
 *      end replaced the generation;
 *   6. the stated bound, for a writer that never runs a whole evaluation: the
 *      recorded absence carries a Redis TTL of at most
 *      `STATUS_GROUP_ABSENCE_TTL_MS`; inside it a transition is skipped, once
 *      it lapses the next one is queued and evaluated, and the group's next
 *      whole evaluation picks up the skipped device.
 */
import './setup';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import {
  deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
} from '../../jobs/deviceGroupJobs';
import { getOfflineQueue, shutdownOfflineDetector, transitionDeviceOffline } from '../../jobs/offlineDetector';
import { createOrgDeviceGroup, updateOrgDeviceGroup } from '../../services/deviceGroupSave';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { evaluateGroupMembership } from '../../services/groupMembership';
import { evaluatePartnerGroupForOrg } from '../../services/partnerGroupEvaluation';
import { closeRedis, getRedis } from '../../services/redis';
import {
  STATUS_GROUP_ABSENCE_TTL_MS,
  readStatusGroupPresence,
  recordStatusGroupsAbsent,
  statusGroupsKnownAbsent,
} from '../../services/statusGroupPresence';
import { createOrganization, createPartner, createSite } from './db-utils';
import { seedGroup } from './partnerDeviceGroupEvaluation.helpers';

/**
 * Runs once, right after a whole-group evaluation has read the devices
 * (`evaluateFilter` returned) and before its transaction commits.
 */
const afterDeviceRead = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>) }));
vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    evaluateFilter: async (...args: Parameters<typeof actual.evaluateFilter>) => {
      const result = await actual.evaluateFilter(...args);
      const hook = afterDeviceRead.hook;
      afterDeviceRead.hook = null;
      if (hook) await hook();
      return result;
    },
  };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

const SERVER_HOSTNAME_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }],
};
const OFFLINE_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'offline' }],
};

/** The absence marker's key (services/statusGroupPresence.ts). */
const absenceKey = (orgId: string) => `breeze:device-groups:status-absent:${orgId}`;

interface Fixture { partnerId: string; orgId: string; fleet: Array<{ id: string; agentId: string }> }

async function fixture(size = 4): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const lastSeenAt = new Date(Date.now() - 600_000);
  const fleet = await withSystemDbAccessContext(async () => {
    await db.insert(deviceGroups).values({
      orgId: org.id, name: `servers ${randomUUID().slice(0, 8)}`, type: 'dynamic',
      filterConditions: SERVER_HOSTNAME_FILTER, filterFieldsUsed: extractFieldsFromFilter(SERVER_HOSTNAME_FILTER),
    });
    return db.insert(devices).values(Array.from({ length: size }, (_, i) => ({
      orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `wks-${i}-${randomUUID().slice(0, 6)}`,
      osType: 'windows' as const, osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0',
      status: 'online' as const, lastSeenAt,
    }))).returning({ id: devices.id, agentId: devices.agentId });
  });
  return { partnerId: partner.id, orgId: org.id, fleet };
}

async function memberIds(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((row) => row.deviceId).sort();
}

/** The after-commit enqueue (or skip) is fire-and-forget: give it time to land. */
async function queuedJob(deviceId: string) {
  const queue = getDeviceGroupReevaluationQueue();
  for (let i = 0; i < 20; i += 1) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(deviceId));
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

/** A device goes offline through the WS-close writer; returns its queued job, if any. */
async function goOffline(device: { id: string; agentId: string }) {
  expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
  return queuedJob(device.id);
}

/** Run one transition's job, so the organization's absence is learned. */
async function learnAbsence(f: Fixture, device: { id: string; agentId: string }): Promise<void> {
  const job = await goOffline(device);
  expect(job).toBeDefined();
  await runDeviceGroupReevaluationJob(job!.data);
  await job!.remove();
  expect(await statusGroupsKnownAbsent(f.orgId)).toBe(true);
}

describe('a known absence of status groups never outlives the group that ends it (#13956)', () => {
  beforeEach(async () => {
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

  runDb('an org group saved with a status rule: the next transition is queued and evaluated', async () => {
    const f = await fixture();
    const [first, second] = f.fleet;
    await learnAbsence(f, first!);

    const saved = await withSystemDbAccessContext(() => createOrgDeviceGroup({
      orgId: f.orgId, name: 'offline', createdBy: null, type: 'dynamic', filterConditions: OFFLINE_FILTER,
    }));
    if (!saved.ok) throw new Error(`save refused: ${JSON.stringify(saved.refusal)}`);
    // The save's inline evaluation picked up the device already offline.
    expect(await memberIds(saved.group.id)).toEqual([first!.id]);
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);

    const job = await goOffline(second!);
    expect(job).toBeDefined();
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(saved.group.id)).toEqual([first!.id, second!.id].sort());
    // And the organization is not learned as absent again.
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);
  }, 60_000);

  runDb('a partner group with a status rule: after its evaluation the next transition is queued and evaluated', async () => {
    const f = await fixture();
    const [first, second] = f.fleet;
    await learnAbsence(f, first!);

    const group = await seedGroup(f.partnerId, OFFLINE_FILTER);
    const result = await evaluatePartnerGroupForOrg(group.id, f.orgId);
    expect(result).toEqual(expect.objectContaining({ ok: true, status: 'evaluated' }));
    expect(await memberIds(group.id)).toEqual([first!.id]);
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);

    const job = await goOffline(second!);
    expect(job).toBeDefined();
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(group.id)).toEqual([first!.id, second!.id].sort());
  }, 60_000);

  runDb('a transition that commits after the save read the devices, before it commits, is queued and evaluated', async () => {
    const f = await fixture();
    const [first, second] = f.fleet;
    await learnAbsence(f, first!);

    let queuedInsideSave: unknown;
    afterDeviceRead.hook = async () => {
      // The inline evaluation has read every device; its transaction is still
      // open. The device goes offline on another connection and commits.
      expect(await runOutsideDbContext(() => transitionDeviceOffline(second!.agentId))).toEqual({ transitioned: true });
      // Checked after its own commit: queued, as before #13956.
      queuedInsideSave = await queuedJob(second!.id);
    };
    const saved = await withSystemDbAccessContext(() => createOrgDeviceGroup({
      orgId: f.orgId, name: 'offline', createdBy: null, type: 'dynamic', filterConditions: OFFLINE_FILTER,
    }));
    if (!saved.ok) throw new Error(`save refused: ${JSON.stringify(saved.refusal)}`);
    expect(afterDeviceRead.hook).toBeNull();
    expect(queuedInsideSave).toBeDefined();
    // The evaluation's read did not see the second device offline.
    expect(await memberIds(saved.group.id)).toEqual([first!.id]);
    const job = await queuedJob(second!.id);
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(saved.group.id)).toEqual([first!.id, second!.id].sort());
  }, 60_000);

  runDb('an org group edited to add a status condition: the next transition is queued and evaluated', async () => {
    const f = await fixture();
    const [first, second] = f.fleet;
    await learnAbsence(f, first!);
    const [hostnameGroup] = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.orgId, f.orgId)));
    expect(hostnameGroup).toBeDefined();

    // Still a hostname rule, so the group stays in review (no confirmation),
    // and now also a status rule.
    const workstationsOffline: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'startsWith', value: 'wks-' },
        { field: 'status', operator: 'equals', value: 'offline' },
      ],
    };
    const updated = await withSystemDbAccessContext(() => updateOrgDeviceGroup({ ...hostnameGroup!, orgId: f.orgId }, { filterConditions: workstationsOffline }));
    if (!updated.ok) throw new Error(`update refused: ${JSON.stringify(updated.refusal)}`);
    expect(await memberIds(hostnameGroup!.id)).toEqual([first!.id]);
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);

    const job = await goOffline(second!);
    expect(job).toBeDefined();
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(hostnameGroup!.id)).toEqual([first!.id, second!.id].sort());
  }, 60_000);

  runDb('an absence recorded while a save is still open is never believed', async () => {
    const f = await fixture();
    await learnAbsence(f, f.fleet[0]!);

    await withSystemDbAccessContext(async () => {
      const saved = await createOrgDeviceGroup({
        orgId: f.orgId, name: 'offline', createdBy: null, type: 'dynamic', filterConditions: OFFLINE_FILTER,
      });
      expect(saved.ok).toBe(true);
      // A job elsewhere reads the generation now and, its snapshot not seeing
      // the uncommitted group, records absence. The evaluation is in flight,
      // so nothing believes it.
      const presence = await readStatusGroupPresence(f.orgId);
      await recordStatusGroupsAbsent(f.orgId, presence!.generation);
      expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);
    });
    // Once the save has committed, the evaluation's end has replaced the
    // generation that absence was recorded under.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);
    expect(await getRedis()!.zcard(`breeze:device-groups:status-evaluating:${f.orgId}`)).toBe(0);
  }, 60_000);

  runDb('the bound: a writer that runs no whole evaluation is followed within the absence TTL', async () => {
    const f = await fixture();
    const [first, second, third] = f.fleet;
    await learnAbsence(f, first!);

    const ttl = await getRedis()!.pttl(absenceKey(f.orgId));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(STATUS_GROUP_ABSENCE_TTL_MS);

    // A status group written directly, with no evaluation and so no invalidation.
    const groupId = await withSystemDbAccessContext(async () => {
      const [row] = await db.insert(deviceGroups).values({
        orgId: f.orgId, name: 'offline (direct)', type: 'dynamic',
        filterConditions: OFFLINE_FILTER, filterFieldsUsed: extractFieldsFromFilter(OFFLINE_FILTER),
      }).returning({ id: deviceGroups.id });
      return row!.id;
    });

    // Inside the bound: skipped.
    expect(await goOffline(second!)).toBeUndefined();
    expect(await memberIds(groupId)).toEqual([]);

    // The bound lapses (the key's real Redis expiry, brought forward).
    await getRedis()!.pexpire(absenceKey(f.orgId), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const job = await goOffline(third!);
    expect(job).toBeDefined();
    await runDeviceGroupReevaluationJob(job!.data);
    expect(await memberIds(groupId)).toEqual([third!.id]);
    expect(await statusGroupsKnownAbsent(f.orgId)).toBe(false);

    // The skipped device (and the one offline before the group existed) join
    // at the group's next whole evaluation (the pending or hourly status
    // backstop in production).
    await withSystemDbAccessContext(() => evaluateGroupMembership(groupId));
    expect(await memberIds(groupId)).toEqual([first!.id, second!.id, third!.id].sort());
  }, 60_000);
});
