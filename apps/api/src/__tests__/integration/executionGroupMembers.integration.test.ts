/**
 * The shared execution member reader (#13824 A2b) against real Postgres
 * (breeze_app, forced RLS): an ordinary group runs on its stored members, a
 * reviewed group (rules on a field the device reports) is refused exactly as
 * the judge refuses it while reviewed groups do not run, and runs on its
 * admitted devices in effect when the test switch turns them on.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  __setReviewedGroupsExecuteForTest,
  executionGroupsForDevice,
  readExecutionGroupMembers,
} from '../../services/executionGroupMembers';
import {
  createExecutionTargetScan,
  resolveExecutionSafeGroupIds,
  warningsForRefusedExecutionGroups,
} from '../../services/executionTargetGating';
import { createOrganization, createPartner, createSite } from './db-utils';
import { insertDevice } from './deviceGroupAdmissionsFixtures';
import { getTestDb } from './setup';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

function partnerContext(partnerId: string, orgIds: string[]): DbAccessContext {
  return { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], userId: null } as DbAccessContext;
}

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const sorted = (ids: readonly string[]) => [...ids].sort();

async function seedGroup(opts: {
  orgId?: string | null;
  partnerId?: string;
  siteId?: string | null;
  type: 'static' | 'dynamic';
  filter?: unknown;
  fields?: string[];
  members?: Array<{ deviceId: string; orgId: string; addedBy?: 'manual' | 'dynamic_rule' }>;
}): Promise<string> {
  const filter = opts.filter === undefined ? null : JSON.stringify(opts.filter);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${opts.orgId ?? null}::uuid, ${opts.partnerId ?? null}::uuid, ${opts.siteId ?? null}::uuid,
            ${`reader-${Math.random().toString(36).slice(2, 10)}`}, ${opts.type}, ${filter}::jsonb, ${`{${(opts.fields ?? []).join(',')}}`}::text[])
    RETURNING id
  `);
  for (const member of opts.members ?? []) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${member.deviceId}::uuid, ${row!.id}::uuid, ${member.orgId}::uuid, ${member.addedBy ?? 'dynamic_rule'})
    `);
  }
  return row!.id;
}

async function decide(groupId: string, deviceId: string, orgId: string, state: 'admitted' | 'dismissed') {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1)
  `);
}

const hostnameRule = all(cond('hostname', 'contains', 'adm'));

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const otherSite = (await createSite({ orgId: org.id }))!;
  const otherOrgSite = (await createSite({ orgId: otherOrg.id }))!;
  const orgId = org.id;

  const dIn = await insertDevice(orgId, site.id);
  const dOtherSite = await insertDevice(orgId, otherSite.id);
  const dGone = await insertDevice(orgId, site.id, 'decommissioned');
  const dProposed = await insertDevice(orgId, site.id);
  const dDismissed = await insertDevice(orgId, site.id);
  const dOtherOrg = await insertDevice(otherOrg.id, otherOrgSite.id);

  const m = (deviceId: string, owner = orgId) => ({ deviceId, orgId: owner });
  const ordinary = await seedGroup({ orgId, siteId: site.id, type: 'static', members: [
    { ...m(dIn), addedBy: 'manual' }, { ...m(dGone), addedBy: 'manual' },
  ] });
  // A site-bound reviewed group: rules on hostname, a device-reported field.
  const reviewed = await seedGroup({
    orgId, siteId: site.id, type: 'dynamic', filter: hostnameRule, fields: ['hostname'],
    members: [m(dIn), m(dProposed), m(dDismissed), m(dGone)],
  });
  const partnerReviewed = await seedGroup({
    partnerId: partner.id, type: 'dynamic', filter: hostnameRule, fields: ['hostname'],
    members: [m(dIn), m(dOtherOrg, otherOrg.id)],
  });
  const cycleA = await seedGroup({ orgId, type: 'dynamic', filter: all(cond('hostname', 'contains', 'x')), fields: ['hostname'] });
  const cycleB = await seedGroup({ orgId, type: 'dynamic', filter: all(cond('groupId', 'equals', cycleA)), fields: ['groupId'] });
  await getTestDb().execute(sql`
    UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('hostname', 'contains', 'x'), cond('groupId', 'equals', cycleB)))}::jsonb,
      filter_fields_used = '{hostname,groupId}' WHERE id = ${cycleA}::uuid
  `);

  await decide(reviewed, dIn, orgId, 'admitted');
  await decide(reviewed, dDismissed, orgId, 'dismissed');
  await decide(reviewed, dGone, orgId, 'admitted');
  // Admitted, then the device moved to another site of the org: not in the group's site.
  await decide(reviewed, dOtherSite, orgId, 'admitted');
  await decide(partnerReviewed, dOtherOrg, otherOrg.id, 'admitted');

  return {
    partnerId: partner.id, orgId, otherOrgId: otherOrg.id, siteId: site.id,
    devices: { dIn, dOtherSite, dGone, dProposed, dDismissed, dOtherOrg },
    groups: { ordinary, reviewed, partnerReviewed, cycleA },
  };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

let f: Fixture;
beforeEach(async () => {
  __setReviewedGroupsExecuteForTest(null);
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(f.orgId), fn);

describe('readExecutionGroupMembers', () => {
  it('members source returns the stored members of an ordinary group, as they are read today', async () => {
    const result = await inOrg(() => readExecutionGroupMembers([f.groups.ordinary]));
    const [stored] = [await getTestDb().execute<{ device_id: string }>(sql`
      SELECT device_id FROM device_group_memberships WHERE group_id = ${f.groups.ordinary}::uuid
    `)];

    expect(result.refusedGroups).toEqual([]);
    expect(result.groups).toEqual([{ groupId: f.groups.ordinary, source: 'members', deviceIds: expect.any(Array), notAdmitted: 0 }]);
    expect(sorted(result.groups[0]!.deviceIds)).toEqual(sorted(stored.map((row) => row.device_id)));
  });

  it('with the switch off a reviewable group is refused with today\'s reason and warning', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const ids = [f.groups.ordinary, f.groups.reviewed, f.groups.cycleA];
    const read = await inOrg(() => readExecutionGroupMembers(ids));
    const today = await inOrg(() => resolveExecutionSafeGroupIds(ids, { members: { scope: 'group' } }));

    expect(read.groups.map((g) => g.groupId)).toEqual(today.allowedGroupIds);
    expect(read.refusedGroups).toEqual(today.refusedGroups);
    expect(warningsForRefusedExecutionGroups(read.refusedGroups)).toEqual(warningsForRefusedExecutionGroups(today.refusedGroups));
    expect(read.refusedGroups.map((g) => [g.id, g.reason])).toEqual([[f.groups.reviewed, 'refused_fields'], [f.groups.cycleA, 'cycle']]);
  });

  it('with the switch on a reviewable group returns admitted devices only, in the group\'s site and owner', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const result = await inOrg(() => readExecutionGroupMembers([f.groups.reviewed, f.groups.cycleA]));

    // Not the dismissed, proposed or decommissioned device, nor the admitted one now in another site.
    expect(result.groups).toEqual([{ groupId: f.groups.reviewed, source: 'admissions', deviceIds: [f.devices.dIn], notAdmitted: 2 }]);
    expect(result.refusedGroups.map((g) => [g.id, g.reason])).toEqual([[f.groups.cycleA, 'cycle']]);
  });

  it('a partner group runs on admitted devices in organizations of its partner', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const result = await withDbAccessContext(
      partnerContext(f.partnerId, [f.orgId, f.otherOrgId]),
      () => readExecutionGroupMembers([f.groups.partnerReviewed]),
    );
    expect(result.groups).toEqual([{ groupId: f.groups.partnerReviewed, source: 'admissions', deviceIds: [f.devices.dOtherOrg], notAdmitted: 1 }]);
  });

  it('with reviewed groups on, a rule change after a scan read the group is judged again within the scan', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const scan = createExecutionTargetScan();
    const first = await inOrg(() => readExecutionGroupMembers([f.groups.ordinary], { scan }));
    expect(first.groups).toHaveLength(1);
    // The group becomes a hostname group in a later save (new revision); the scan still holds the old row.
    await getTestDb().execute(sql`
      UPDATE device_groups SET type = 'dynamic', filter_conditions = ${JSON.stringify(hostnameRule)}::jsonb,
        filter_fields_used = '{hostname}', filter_revision = filter_revision + 1
      WHERE id = ${f.groups.ordinary}::uuid
    `);

    const second = await inOrg(() => readExecutionGroupMembers([f.groups.ordinary], { scan }));

    // Now a reviewed group with no admissions: it runs on no device.
    expect(second.groups).toEqual([{ groupId: f.groups.ordinary, source: 'admissions', deviceIds: [], notAdmitted: 2 }]);
    expect(second.refusedGroups).toEqual([]);
  });
});

describe('executionGroupsForDevice', () => {
  it('with the switch off the execution set is today\'s accepted groups and every stored group is kept', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const result = await inOrg(() => executionGroupsForDevice(f.devices.dIn, { scope: 'device' }));
    const today = await inOrg(() => resolveExecutionSafeGroupIds(result.storedGroupIds, { members: { scope: 'device', deviceId: f.devices.dIn } }));

    expect(sorted(result.storedGroupIds)).toEqual(sorted([f.groups.ordinary, f.groups.reviewed, f.groups.partnerReviewed]));
    expect(result.executionGroupIds).toEqual(today.allowedGroupIds);
    expect(result.refusedGroups).toEqual(today.refusedGroups);
  });

  it('with the switch on an admitted device runs its reviewed group; a proposed one waits in the review list, not refused', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const admitted = await inOrg(() => executionGroupsForDevice(f.devices.dIn, { scope: 'device' }));
    const proposed = await inOrg(() => executionGroupsForDevice(f.devices.dProposed, { scope: 'device' }));

    expect(admitted.executionGroupIds).toContain(f.groups.reviewed);
    expect(proposed.storedGroupIds).toEqual([f.groups.reviewed]);
    expect(proposed.executionGroupIds).toEqual([]);
    expect(proposed.refusedGroups).toEqual([]);
    expect(proposed.notAdmittedGroupIds).toEqual([f.groups.reviewed]);
  });

  it('executionGroupsForDevice finds an admitted device that has no membership row', async () => {
    __setReviewedGroupsExecuteForTest(true);
    // The rule no longer matches dIn: its membership row is gone, its admission stays.
    await getTestDb().execute(sql`
      DELETE FROM device_group_memberships WHERE group_id = ${f.groups.reviewed}::uuid AND device_id = ${f.devices.dIn}::uuid
    `);

    const result = await inOrg(() => executionGroupsForDevice(f.devices.dIn, { scope: 'device' }));

    expect(result.storedGroupIds).not.toContain(f.groups.reviewed);
    expect(result.executionGroupIds).toContain(f.groups.reviewed);
  });
});
