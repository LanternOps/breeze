/**
 * Per-device group re-evaluation holds the organization's partner-export lock
 * only for its writes (#13870). Real Postgres: the read phase runs in a
 * transaction that may not write, and jobs of one organization overlap their
 * read phases while another job holds the lock.
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { shutdownDeviceGroupJobs } from '../../jobs/deviceGroupJobs';
import { closeRedis } from '../../services/redis';
import { planDeviceMembershipChanges, readEvaluationDevice } from '../../services/deviceMembershipDiff';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createOrganization, createPartner, createSite } from './db-utils';
import { seedDevice } from './partnerDeviceGroupEvaluation.helpers';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await shutdownDeviceGroupJobs(); await closeRedis(); });

/** The seeded device is `srv-partner`, linux. */
const matching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }] };
const notMatching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'nope-' }] };

async function seedOrgWithDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceId = await seedDevice(org.id, site.id);
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, deviceId };
}

async function seedOrgGroups(orgId: string, filters: FilterConditionGroup[]) {
  return withSystemDbAccessContext(() => db.insert(deviceGroups).values(filters.map((filter, i) => ({
    orgId, name: `Lock hold ${i}`, type: 'dynamic' as const, filterConditions: filter, filterFieldsUsed: ['hostname'],
  }))).returning());
}

describe('the read phase', () => {
  runDb('the read phase runs in a READ ONLY transaction and takes no export lock', async () => {
    const f = await seedOrgWithDevice();
    const groups = await seedOrgGroups(f.orgId, [matching, matching, matching, notMatching, notMatching]);
    // The two non-matching groups hold a rule-added row, so the plan removes them.
    await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values(groups.slice(3).map((group) => ({
      groupId: group.id, deviceId: f.deviceId, orgId: f.orgId, addedBy: 'dynamic_rule' as const,
    }))));

    const observed = await withSystemDbAccessContext(async () => {
      const [before] = await db.execute<{ xid: string | null }>(sql`SELECT pg_current_xact_id_if_assigned()::text AS xid`);
      await db.execute(sql`SET TRANSACTION READ ONLY`);
      const device = await readEvaluationDevice(f.deviceId);
      if (!device) throw new Error('missing device');
      const plan = await planDeviceMembershipChanges(device, groups, { collectFailures: false });
      const [locks] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1000201 AND objsubid = 2 AND pid = pg_backend_pid()`);
      const [after] = await db.execute<{ xid: string | null }>(sql`SELECT pg_current_xact_id_if_assigned()::text AS xid`);
      return { plan, before: before?.xid ?? null, after: after?.xid ?? null, exportLocks: locks?.n };
    });

    expect(observed.plan.changed).toBe(true);
    expect(Object.fromEntries(observed.plan.desired)).toEqual(Object.fromEntries(groups.map((group, i) =>
      [group.id, i < 3 ? 'match' : 'miss'])));
    expect(observed.exportLocks).toBe(0);
    expect(observed.before).toBeNull();
    expect(observed.after).toBeNull();
    // Nothing was written: the two rows are still there and no others were added.
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroupMemberships).where(and(
      eq(deviceGroupMemberships.deviceId, f.deviceId), inArray(deviceGroupMemberships.groupId, groups.map((g) => g.id)))));
    expect(rows.map((row) => row.groupId).sort()).toEqual(groups.slice(3).map((g) => g.id).sort());
  }, 20000);
});
