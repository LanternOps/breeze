/**
 * Integration test — #13824 A2c (G5): a reviewed group named by
 * `fleetFilter.groupId` (a group whose rules key on a field the device reports
 * about itself) runs, once reviewed groups run, on the devices a person
 * admitted to it, read through the shared member reader; until then it is
 * refused as before. Real Postgres, as the unprivileged `breeze_app` role.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { FLEET_MAX_TARGETS } from '@breeze/shared';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { resolveFleetFilterOnce } from '../../services/flows/builtins/fleetTargets';
import { validateBuiltinStep } from '../../services/flows/validateBuiltins';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const GROUP_REFUSED_PROBLEM =
  'The device group this filter names is defined by field(s) a device reports about itself, or by rules or members that cannot be checked; a script cannot be targeted by it.';

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

async function seed() {
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const siteId = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const otherSiteId = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, site = siteId) => (await createDevice({ orgId, siteId: site, hostname })).id;

  const admitted = await device('pos-01');
  const proposed = await device('pos-02');
  const dismissed = await device('pos-03');
  // Admitted while its name matched; the rule no longer matches it.
  const renamed = await device('office-04');
  // Admitted, in another site of the org: not in the group's site.
  const otherSite = await device('pos-05', otherSiteId);
  // Pinned, never admitted: a pin is not an admission.
  const pinned = await device('office-06');

  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`reviewed-${randomUUID().slice(0, 8)}`}, 'dynamic',
            ${JSON.stringify(all(cond('hostname', 'contains', 'pos')))}::jsonb, '{hostname}'::text[])
    RETURNING id
  `);
  const groupId = row!.id;
  const member = (deviceId: string, isPinned = false) => getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${isPinned ? 'manual' : 'dynamic_rule'}, ${isPinned})
  `);
  for (const deviceId of [admitted, proposed, dismissed]) await member(deviceId);
  await member(pinned, true);

  const decide = (deviceId: string, state: 'admitted' | 'dismissed') => getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1)
  `);
  await decide(admitted, 'admitted');
  await decide(dismissed, 'dismissed');
  await decide(renamed, 'admitted');
  await decide(otherSite, 'admitted');

  return { partnerId, orgId, groupId, devices: { admitted, proposed, dismissed, renamed, otherSite, pinned } };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

describe('a reviewed group named by a fleetFilter (#13824 A2c, real Postgres)', () => {
  let f: Fixture;

  beforeEach(async () => {
    __setReviewedGroupsExecuteForTest(null);
    if (!process.env.DATABASE_URL) return;
    f = await seed();
  });
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  const resolve = () => resolveFleetFilterOnce({ orgId: f.orgId, partnerId: f.partnerId }, { groupId: f.groupId }, FLEET_MAX_TARGETS, { orgId: f.orgId, partnerId: f.partnerId });
  const saveIssues = async () => (await validateBuiltinStep(
    { id: 's1', tool: 'run_script_on_targets', input: { scriptId: randomUUID(), fleetFilter: { groupId: f.groupId } }, approval: 'default', onFailure: 'stop', timeoutSec: 60 } as never,
    0, { owner: { orgId: f.orgId, partnerId: f.partnerId }, catalog: new Map() },
  )).filter((i) => i.pointer === '/steps/0/input/fleetFilter/groupId').map((i) => i.code);

  runDb('while reviewed groups do not run, the group is refused at resolve and at save, as before', async () => {
    __setReviewedGroupsExecuteForTest(false);
    expect(await resolve()).toEqual({ count: 0, deviceIds: [], problems: [GROUP_REFUSED_PROBLEM] });
    expect(await saveIssues()).toEqual(['input_invalid']);
  });

  runDb('once reviewed groups run, it selects exactly the admitted devices in the group\'s site', async () => {
    __setReviewedGroupsExecuteForTest(true);
    const expected = [f.devices.admitted, f.devices.renamed].sort();
    // Not the proposed, dismissed or pinned member, nor the admitted device in another site.
    expect(await resolve()).toEqual({ count: 2, deviceIds: expected, problems: [] });
    expect(await saveIssues()).toEqual([]);
  });
});
