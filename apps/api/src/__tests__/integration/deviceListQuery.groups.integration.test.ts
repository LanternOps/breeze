/**
 * Device groups in `POST /devices/query` (feature #13852 W1a), against real
 * Postgres as `breeze_app`: a group named in `scope.groupIds` or in a
 * `groupId` condition (positive or negated) must be readable by the caller,
 * else 404; its members are limited to the caller's organizations and sites.
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { deviceGroupMemberships, deviceGroups, softwareInventory, customFieldDefinitions, deviceCustomFieldValues } from '../../db/schema';
import { idsOf, insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function group(values: { orgId: string | null; partnerId?: string | null; siteId?: string | null; name: string }): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups).values(values).returning({ id: deviceGroups.id });
  return row!.id;
}

async function members(groupId: string, rows: Array<{ deviceId: string; orgId: string }>): Promise<void> {
  await getTestDb().insert(deviceGroupMemberships).values(rows.map((row) => ({ ...row, groupId })));
}

const groupCondition = (operator: 'in' | 'notIn', ids: string[]) =>
  ({ operator: 'AND', conditions: [{ field: 'groupId', operator, value: ids }] });

describe('POST /devices/query: groups', () => {
  runDb('scope.groupIds returns the group\'s members', async () => {
    const f = await seedTwoPartners();
    const [inGroup, outside] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const g = await group({ orgId: f.p1.orgA, name: 'Org group' });
    await members(g, [{ deviceId: inGroup!, orgId: f.p1.orgA }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    expect(await idsOf(await user.post(listQuery({ scope: { groupIds: [g] } })))).toEqual({ ids: [inGroup], total: 1 });
    expect(await idsOf(await user.post(listQuery({ filter: groupCondition('notIn', [g]) })))).toEqual({ ids: [outside], total: 1 });
  });

  runDb('groupId equals and notEquals take one id or several, as a scalar, a one-item list or a longer list', async () => {
    const f = await seedTwoPartners();
    const [inOne, inTwo, inNone] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const g1 = await group({ orgId: f.p1.orgA, name: 'One' });
    const g2 = await group({ orgId: f.p1.orgA, name: 'Two' });
    await members(g1, [{ deviceId: inOne!, orgId: f.p1.orgA }]);
    await members(g2, [{ deviceId: inTwo!, orgId: f.p1.orgA }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const ids = async (operator: string, value: unknown) =>
      (await idsOf(await user.post(listQuery({ filter: { operator: 'AND', conditions: [{ field: 'groupId', operator, value }] } })))).ids.sort();
    const sorted = (...list: Array<string | undefined>) => (list as string[]).sort();
    expect(await ids('equals', g1)).toEqual([inOne]);
    expect(await ids('equals', [g1])).toEqual([inOne]);
    expect(await ids('equals', [g1, g2])).toEqual(sorted(inOne, inTwo));
    expect(await ids('notEquals', g1)).toEqual(sorted(inTwo, inNone));
    expect(await ids('notEquals', [g1])).toEqual(sorted(inTwo, inNone));
    expect(await ids('notEquals', [g1, g2])).toEqual([inNone]);
  });

  runDb('an org-scoped caller reading a partner-wide group of its own partner sees only its org\'s members', async () => {
    const f = await seedTwoPartners();
    const [memberA] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [memberB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'Partner-wide' });
    await members(wide, [{ deviceId: memberA!, orgId: f.p1.orgA }, { deviceId: memberB!, orgId: f.p1.orgB }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    expect(await idsOf(await user.post(listQuery({ scope: { groupIds: [wide] } })))).toEqual({ ids: [memberA], total: 1 });
    // The partner sees both organizations' members.
    const partner = await partnerCaller(f.p1.id);
    const both = await idsOf(await partner.post(listQuery({ scope: { groupIds: [wide] } })));
    expect(new Set(both.ids)).toEqual(new Set([memberA, memberB]));
  });

  runDb('a partner caller with org access none is 404 for a partner group', async () => {
    const f = await seedTwoPartners();
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'Partner-wide' });
    const partner = await partnerCaller(f.p1.id, 'none');
    const res = await partner.post(listQuery({ scope: { groupIds: [wide] } }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
  });

  runDb('a site-restricted user naming an org-wide group is 404; a group of an allowed site is readable', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const orgWide = await group({ orgId: f.p1.orgA, name: 'Org-wide' });
    const siteGroup = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Site A1' });
    await members(siteGroup, [{ deviceId: device!, orgId: f.p1.orgA }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect((await user.post(listQuery({ scope: { groupIds: [orgWide] } }))).status).toBe(404);
    expect(await idsOf(await user.post(listQuery({ scope: { groupIds: [siteGroup] } })))).toEqual({ ids: [device], total: 1 });
  });

  runDb('a group of another partner is 404, in scope and in a filter', async () => {
    const f = await seedTwoPartners();
    const foreignOrgGroup = await group({ orgId: f.p2.orgC, name: 'Foreign org group' });
    const foreignWide = await group({ orgId: null, partnerId: f.p2.id, name: 'Foreign partner-wide' });
    const partner = await partnerCaller(f.p1.id);
    for (const g of [foreignOrgGroup, foreignWide]) {
      expect((await partner.post(listQuery({ scope: { groupIds: [g] } }))).status).toBe(404);
      expect((await partner.post(listQuery({ filter: groupCondition('in', [g]) }))).status).toBe(404);
    }
  });

  runDb('a groupId condition the caller cannot read is 404, not empty, also inside notIn and nested', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const own = await group({ orgId: f.p1.orgA, name: 'Own' });
    const sibling = await group({ orgId: f.p1.orgB, name: 'Sibling org group' });
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const notIn = await user.post(listQuery({ filter: groupCondition('notIn', [sibling]) }));
    expect(notIn.status).toBe(404);
    expect(await notIn.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
    const nested = await user.post(listQuery({ filter: { operator: 'OR', conditions: [
      { field: 'osType', operator: 'equals', value: 'linux' },
      { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [own, sibling] }] },
    ] } }));
    expect(nested.status).toBe(404);
  });

  runDb('a group id that does not exist answers exactly as an unreadable group', async () => {
    const f = await seedTwoPartners();
    const sibling = await group({ orgId: f.p1.orgB, name: 'Sibling org group' });
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const unreadable = await user.post(listQuery({ scope: { groupIds: [sibling] } }));
    const missing = await user.post(listQuery({ scope: { groupIds: ['00000000-0000-4000-8000-0000000000aa'] } }));
    expect(unreadable.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(await unreadable.json());
  });

  runDb('a site-restricted user is 404 for an org-wide group inside a negated nested condition', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const orgWide = await group({ orgId: f.p1.orgA, name: 'Org-wide' });
    const user = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const res = await user.post(listQuery({ filter: { operator: 'OR', conditions: [
      { field: 'osType', operator: 'equals', value: 'windows' },
      { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [orgWide] }] },
    ] } }));
    expect(res.status).toBe(404);
  });

  runDb('a software.* condition and a custom.* condition filter in the same request', async () => {
    const f = await seedTwoPartners();
    const [both, softwareOnly, customOnly] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    await getTestDb().insert(softwareInventory).values([
      { orgId: f.p1.orgA, deviceId: both!, name: 'Example Browser', version: '1.0' },
      { orgId: f.p1.orgA, deviceId: softwareOnly!, name: 'Example Browser', version: '1.0' },
    ]);
    const [definition] = await getTestDb().insert(customFieldDefinitions)
      .values({ orgId: f.p1.orgA, fieldKey: 'list_tier', name: 'Tier', type: 'text' }).returning();
    await getTestDb().insert(deviceCustomFieldValues).values([
      { orgId: f.p1.orgA, deviceId: both!, definitionId: definition!.id, fieldKey: 'list_tier', valueText: 'gold', source: 'manual' },
      { orgId: f.p1.orgA, deviceId: customOnly!, definitionId: definition!.id, fieldKey: 'list_tier', valueText: 'gold', source: 'manual' },
    ]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const res = await user.post(listQuery({ filter: { operator: 'AND', conditions: [
      { field: 'software.installed', operator: 'equals', value: 'Example Browser' },
      { field: 'custom.list_tier', operator: 'equals', value: 'gold' },
    ] } }));
    expect(await idsOf(res)).toEqual({ ids: [both], total: 1 });
  });
});
