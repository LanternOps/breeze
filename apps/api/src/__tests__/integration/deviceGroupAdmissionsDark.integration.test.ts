/**
 * Admissions are dark in #13824 wave A2a: no execution path reads them. Every
 * existing resolver answers the same devices, and the same refusals, with
 * admission rows present as with none, for reviewed groups (a hostname rule,
 * and a group referencing one) and ordinary ones (a site rule, a static
 * group). A reviewed group stays refused: an admitted device runs nothing.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveExecutionSafeGroupIds } from '../../services/executionTargetGating';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { judgeFleetFilterGroups, GROUP_CHECK_DOCUMENT_BUDGET_MS } from '../../services/flows/fleetFilterGroupGate';
import { withOwnedDeviceGroupReads } from '../../services/flows/ownedReferences';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const POLICY_REFUSED_ACTION = 'config_policy.execution_target_refused_agent_reported_fields';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const orgId = org.id;
  const siteId = site!.id;
  const d1 = (await createDevice({ orgId, siteId, hostname: 'pos-01' })).id;
  const d2 = (await createDevice({ orgId, siteId, hostname: 'pos-02' })).id;
  const d3 = (await createDevice({ orgId, siteId, hostname: 'office-03' })).id;

  const group = async (type: 'static' | 'dynamic', filter: unknown, fields: string[], members: Array<[string, 'manual' | 'dynamic_rule']>) => {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${siteId}::uuid, ${`dark-${Math.random().toString(36).slice(2, 10)}`}, ${type},
              ${filter === null ? null : JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[])
      RETURNING id
    `);
    for (const [deviceId, addedBy] of members) {
      await getTestDb().execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
        VALUES (${deviceId}::uuid, ${row!.id}::uuid, ${orgId}::uuid, ${addedBy})
      `);
    }
    return row!.id;
  };

  const hostname = await group('dynamic', all(cond('hostname', 'contains', 'pos')), ['hostname'], [[d1, 'dynamic_rule'], [d2, 'dynamic_rule']]);
  const referencing = await group('dynamic', all(cond('groupId', 'equals', hostname)), ['groupId'], [[d1, 'dynamic_rule'], [d2, 'dynamic_rule']]);
  const bySite = await group('dynamic', all(cond('siteId', 'equals', siteId)), ['siteId'], [[d1, 'dynamic_rule'], [d2, 'dynamic_rule'], [d3, 'dynamic_rule']]);
  const handPicked = await group('static', null, [], [[d1, 'manual']]);

  const admissions: Array<[string, string, 'admitted' | 'dismissed']> = [
    [hostname, d1, 'admitted'],
    [hostname, d2, 'dismissed'],
    [referencing, d1, 'admitted'],
    [bySite, d3, 'admitted'],
    // Not a member: an admission adds no one.
    [handPicked, d2, 'admitted'],
  ];
  for (const [groupId, deviceId, state] of admissions) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1)
    `);
  }
  return { orgId, devices: [d1, d2, d3], groups: { hostname, referencing, bySite, handPicked } };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

const sorted = (ids: readonly string[]) => [...ids].sort();

/** Every existing execution resolver's answer for every group (and device), normalised for comparison. */
async function resolveEverything(f: Fixture) {
  const groupIds = Object.values(f.groups);
  const ctx = orgContext(f.orgId);
  const out: Record<string, unknown> = {};
  for (const [name, groupId] of Object.entries(f.groups)) {
    const run = await withDbAccessContext(ctx, () => resolveScriptRunTargets({
      auth: { canAccessOrg: (id: string) => id === f.orgId },
      permissions: undefined,
      target: { type: 'groups', groupIds: [groupId] },
    }));
    out[`scriptRun:${name}`] = run.ok
      ? { ok: true, deviceIds: sorted(run.deviceIds), groups: run.resolvedGroups.map((g) => ({ refused: g.refused, memberCount: g.memberCount })) }
      : { ok: false, code: run.code, groups: (run.resolvedGroups ?? []).map((g) => ({ refused: g.refused })) };
    const assignment = await withDbAccessContext(ctx, () => resolveAssignmentDevices(
      { level: 'device_group', targetId: groupId, roleFilter: null, osFilter: null },
      { policyOrgId: f.orgId, policyPartnerId: null },
      { refusedGroups: 'exclude', auditAction: POLICY_REFUSED_ACTION },
    ));
    out[`assignment:${name}`] = { deviceIds: sorted(assignment.deviceIds), refused: assignment.refusedGroups.map((g) => g.reason) };
  }
  const asGroup = await withDbAccessContext(ctx, () => resolveExecutionSafeGroupIds(groupIds, { members: { scope: 'group' } }));
  out.gateGroupScope = { allowed: sorted(asGroup.allowedGroupIds), refused: asGroup.refusedGroups.map((g) => [g.id, g.reason]).sort() };
  for (const deviceId of f.devices) {
    const asDevice = await withDbAccessContext(ctx, () => resolveExecutionSafeGroupIds(groupIds, { members: { scope: 'device', deviceId } }));
    out[`gateDeviceScope:${deviceId}`] = { allowed: sorted(asDevice.allowedGroupIds), refused: asDevice.refusedGroups.map((g) => [g.id, g.reason]).sort() };
    out[`helper:${deviceId}`] = await withSystemDbAccessContext(() => resolveHelperPermissionLevelForDevice(deviceId, 'basic'));
  }
  // The flows gate as a document save runs it (validateBuiltins.ts).
  const flows = await withDbAccessContext(ctx, async () => {
    const verdicts = await withOwnedDeviceGroupReads(f.orgId, GROUP_CHECK_DOCUMENT_BUDGET_MS, (reads) => judgeFleetFilterGroups(f.orgId, groupIds, reads));
    return groupIds.map((id) => verdicts.get(id.toLowerCase())?.verdict ?? 'none');
  });
  out.flows = flows;
  return out;
}

describe('device group admissions change no execution path (dark)', () => {
  it('every resolver answers the same with admission rows present as with none', async () => {
    const f = await seed();
    const [{ count }] = await getTestDb().execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM device_group_admissions WHERE org_id = ${f.orgId}::uuid
    `) as unknown as Array<{ count: number }>;
    expect(count, 'the comparison needs admission rows present').toBe(5);
    const withAdmissions = await resolveEverything(f);
    await getTestDb().execute(sql`DELETE FROM device_group_admissions WHERE org_id = ${f.orgId}::uuid`);
    const withoutAdmissions = await resolveEverything(f);
    expect(withAdmissions).toEqual(withoutAdmissions);
  }, 60_000);

  it('a reviewed group stays refused for an admitted device, and an admission adds no member', async () => {
    const f = await seed();
    const answers = await resolveEverything(f);
    expect(answers['scriptRun:hostname']).toMatchObject({ ok: false, code: 'NO_TARGETS' });
    expect(answers['scriptRun:referencing']).toMatchObject({ ok: false, code: 'NO_TARGETS' });
    expect(answers['assignment:hostname']).toEqual({ deviceIds: [], refused: ['refused_fields'] });
    expect(answers['scriptRun:bySite']).toMatchObject({ ok: true, deviceIds: sorted(f.devices) });
    expect(answers['scriptRun:handPicked']).toMatchObject({ ok: true, deviceIds: [f.devices[0]] });
    expect(answers.flows).toEqual(['refused', 'refused', 'ok', 'ok']);
  }, 60_000);
});
