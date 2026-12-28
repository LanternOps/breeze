/**
 * Which groups make an organization "might use status" (#13956), against real
 * Postgres and Redis.
 *
 * A status-only re-evaluation job learns, in its device read, whether any
 * dynamic group the device's organization can see might use status
 * (`statusGroupsVisibleSql` in jobs/deviceGroupJobs.ts). `false` makes the job
 * skip the evaluation and record absence, after which the organization's
 * status changes queue no job. So `false` must never be returned where the
 * evaluation would have found a candidate group: the predicate is a superset
 * of `evaluateDeviceGroupMemberships`' candidates. Each case seeds one group
 * shape, runs a real status-only job for a device going offline, and checks
 * what was recorded and, where a group applies, that the device joined it.
 */
import './setup';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, devices } from '../../db/schema';
import {
  deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
} from '../../jobs/deviceGroupJobs';
import { getOfflineQueue, shutdownOfflineDetector, transitionDeviceOffline } from '../../jobs/offlineDetector';
import { closeRedis } from '../../services/redis';
import { statusGroupsKnownAbsent } from '../../services/statusGroupPresence';
import { createOrganization, createPartner, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const OFFLINE_RULE = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'offline' }] };

type OrgType = 'customer' | 'quick_support';

async function seedOrgWithDevice(partnerId: string, type: OrgType = 'customer') {
  const org = await createOrganization({ partnerId, type });
  const site = await createSite({ orgId: org.id });
  const [device] = await withSystemDbAccessContext(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `wks-${randomUUID().slice(0, 6)}`,
    osType: 'windows', osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    lastSeenAt: new Date(Date.now() - 600_000),
  }).returning({ id: devices.id, agentId: devices.agentId }));
  return { orgId: org.id, device: device! };
}

/** Insert a group row exactly as given; `fields` null stores SQL NULL. */
async function seedGroup(owner: { orgId: string } | { partnerId: string }, shape: {
  type: 'dynamic' | 'static'; rule: unknown; fields: string[] | null;
}): Promise<string> {
  const orgId = 'orgId' in owner ? owner.orgId : null;
  const partnerId = 'partnerId' in owner ? owner.partnerId : null;
  const fields = shape.fields === null ? sql`NULL` : sql`${`{${shape.fields.join(',')}}`}::text[]`;
  const rule = shape.rule === null ? sql`NULL` : sql`${JSON.stringify(shape.rule)}::jsonb`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, partner_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}, ${partnerId}, ${`g ${randomUUID().slice(0, 8)}`}, ${shape.type}, ${rule}, ${fields})
      RETURNING id`);
    return row!.id;
  });
}

async function runStatusJob(device: { id: string; agentId: string }) {
  expect(await transitionDeviceOffline(device.agentId)).toEqual({ transitioned: true });
  const queue = getDeviceGroupReevaluationQueue();
  for (let i = 0; i < 40; i += 1) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(device.id));
    if (job) {
      await runDeviceGroupReevaluationJob(job.data);
      await job.remove();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('no job queued');
}

async function isMember(groupId: string, deviceId: string): Promise<boolean> {
  const rows = await withSystemDbAccessContext(() => db.select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.some((row) => row.deviceId === deviceId);
}

describe('the "might use status" predicate behind a recorded absence (#13956)', () => {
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

  // Groups the evaluation selects as candidates: never recorded absent, and
  // the device joins.
  const candidates: Array<{ name: string; partnerOwned: boolean; fields: string[] | null; orgType?: OrgType }> = [
    { name: 'an org group whose rule uses status', partnerOwned: false, fields: ['status'] },
    { name: 'an org group with an empty field list (saved before field lists)', partnerOwned: false, fields: [] },
    { name: 'an org group with a NULL field list', partnerOwned: false, fields: null },
    { name: 'a partner group whose rule uses status', partnerOwned: true, fields: ['status'] },
    { name: 'a partner group with an empty field list', partnerOwned: true, fields: [] },
  ];
  for (const c of candidates) {
    runDb(`${c.name}: not absent, and the device is evaluated`, async () => {
      const partner = await createPartner();
      const { orgId, device } = await seedOrgWithDevice(partner.id);
      const groupId = await seedGroup(c.partnerOwned ? { partnerId: partner.id } : { orgId },
        { type: 'dynamic', rule: OFFLINE_RULE, fields: c.fields });
      await runStatusJob(device);
      expect(await statusGroupsKnownAbsent(orgId)).toBe(false);
      expect(await isMember(groupId, device.id)).toBe(true);
    }, 30_000);
  }

  runDb('an org that cannot join partner groups, under a partner status group: not absent (the superset side)', async () => {
    const partner = await createPartner();
    const { orgId, device } = await seedOrgWithDevice(partner.id, 'quick_support');
    const groupId = await seedGroup({ partnerId: partner.id }, { type: 'dynamic', rule: OFFLINE_RULE, fields: ['status'] });
    await runStatusJob(device);
    expect(await statusGroupsKnownAbsent(orgId)).toBe(false);
    // The evaluation itself still keeps the device out.
    expect(await isMember(groupId, device.id)).toBe(false);
  }, 30_000);

  // Groups no status change can evaluate: recorded absent.
  const nonCandidates: Array<{ name: string; seed: (ids: { partnerId: string; orgId: string }) => Promise<unknown> }> = [
    { name: 'only a hostname group', seed: ({ orgId }) => seedGroup({ orgId }, {
      type: 'dynamic', rule: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }] }, fields: ['hostname'],
    }) },
    { name: 'a static group whose field list still names status', seed: ({ orgId }) => seedGroup({ orgId }, {
      type: 'static', rule: OFFLINE_RULE, fields: ['status'],
    }) },
    { name: 'a dynamic group with no rule', seed: ({ orgId }) => seedGroup({ orgId }, {
      type: 'dynamic', rule: null, fields: ['status'],
    }) },
    { name: 'a status group in a sibling org of the same partner', seed: async ({ partnerId }) => {
      const sibling = await createOrganization({ partnerId });
      return seedGroup({ orgId: sibling.id }, { type: 'dynamic', rule: OFFLINE_RULE, fields: ['status'] });
    } },
    { name: 'a status group of another partner', seed: async () => {
      const other = await createPartner();
      return seedGroup({ partnerId: other.id }, { type: 'dynamic', rule: OFFLINE_RULE, fields: ['status'] });
    } },
  ];
  for (const c of nonCandidates) {
    runDb(`${c.name}: recorded absent`, async () => {
      const partner = await createPartner();
      const { orgId, device } = await seedOrgWithDevice(partner.id);
      await c.seed({ partnerId: partner.id, orgId });
      await runStatusJob(device);
      expect(await statusGroupsKnownAbsent(orgId)).toBe(true);
    }, 30_000);
  }
});
