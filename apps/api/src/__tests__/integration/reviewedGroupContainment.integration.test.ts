/**
 * A reviewed group's containment row keeps restricting its stored members
 * while they wait for review (#13824 A3a, switch on), against real Postgres.
 *
 * Containment settings grant a capability, so only an execution group supplies
 * them; every other stored group's row may only restrict. While reviewed
 * groups run, a stored member that is not admitted is not a refusal (it waits
 * in the review list), but it is not an execution group either: the group's
 * row must still restrict it, or isolating the device would drop the
 * narrowing the group's policy sets.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies } from '../../db/schema';
import { executionGroupsForDevice, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resolveContainmentPolicy } from '../../services/featureConfigResolver';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const WIDE = { version: 1, extraAllow: [{ cidr: '192.0.2.0/24', proto: 'tcp', ports: [443], label: 'EDR console' }], defaultTtlHours: 24 };
const NARROW = { version: 1, extraAllow: [] };

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const orgId = org.id;
  const waiting = (await createDevice({ orgId, siteId: site.id, hostname: 'pos-1' })).id;
  const admitted = (await createDevice({ orgId, siteId: site.id, hostname: 'pos-2' })).id;
  const outside = (await createDevice({ orgId, siteId: site.id, hostname: 'office-1' })).id;
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (${orgId}::uuid, ${`rg-${randomUUID().slice(0, 8)}`}, 'dynamic',
            ${JSON.stringify({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] })}::jsonb,
            '{hostname}'::text[], 1, 1)
    RETURNING id
  `);
  const groupId = row!.id;
  for (const deviceId of [waiting, admitted]) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by) VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, 'dynamic_rule')
    `);
  }
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${admitted}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
  const policy = async (name: string, level: 'organization' | 'device_group', targetId: string, inlineSettings: unknown) => {
    const [p] = await db.insert(configurationPolicies).values({ orgId, name, status: 'active' }).returning({ id: configurationPolicies.id });
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: p!.id, featureType: 'containment', inlineSettings });
    await db.insert(configPolicyAssignments).values({ configPolicyId: p!.id, level, targetId, priority: 0 });
    return p!.id;
  };
  const policies = await asSystem(async () => ({
    org: await policy('org containment', 'organization', orgId, WIDE),
    group: await policy('reviewed group containment', 'device_group', groupId, NARROW),
  }));
  return { groupId, waiting, admitted, outside, policies };
}

describe('containment on a reviewed group\'s stored members', () => {
  it('a stored member waiting for review is restricted by the group\'s row; an admitted one takes it as its policy', async () => {
    expect(reviewedGroupsExecute()).toBe(true);
    const f = await seed();

    // The waiting device: not an execution group, not a refusal, still restricted.
    const waitingGroups = await asSystem(() => executionGroupsForDevice(f.waiting, { scope: 'device' }));
    expect(waitingGroups.notAdmittedGroupIds).toEqual([f.groupId]);
    expect(waitingGroups.executionGroupIds).toEqual([]);
    const waiting = await asSystem(() => resolveContainmentPolicy(f.waiting));
    expect(waiting.sourcePolicyId).toBe(f.policies.org);
    expect(waiting.restriction).toMatchObject({ sourcePolicyId: f.policies.group, groupId: f.groupId });
    // The group's row permits nothing extra, so the org policy's permit is narrowed away.
    expect(waiting.extraAllow).toEqual([]);

    // The admitted device: the group is an execution group and its row wins outright.
    const admitted = await asSystem(() => resolveContainmentPolicy(f.admitted));
    expect(admitted.sourcePolicyId).toBe(f.policies.group);
    expect(admitted.restriction).toBeNull();

    // A device outside the group: the org policy, unrestricted.
    const outside = await asSystem(() => resolveContainmentPolicy(f.outside));
    expect(outside.sourcePolicyId).toBe(f.policies.org);
    expect(outside.restriction).toBeNull();
    expect(outside.extraAllow).toEqual(WIDE.extraAllow);
  }, 60_000);
});
