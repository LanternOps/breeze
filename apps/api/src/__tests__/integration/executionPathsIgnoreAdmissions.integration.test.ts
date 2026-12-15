/**
 * Reviewed groups run by default since #13824 A3a; the first two tests turn
 * them off (the test switch) to pin the answer of an install that has not
 * reached that release, and the third runs with the default.
 *
 * Admissions are dark while reviewed groups do not run (#13824 waves A2a, A2b):
 * no execution path acts on them. Every resolver answers the same devices, and
 * the same refusals, with admission rows present as with none, for reviewed
 * groups (a hostname rule, and a group referencing one) and ordinary ones (a
 * site rule, a static group). A reviewed group stays refused: an admitted
 * device runs nothing. That includes the device-scope callers A2b moves onto
 * the shared member reader (config-policy automation winner, effective
 * configuration, helper level, standalone maintenance windows) and the
 * auto-remediation policy targets; with the test switch on the device-scope
 * ones see the admission, which shows the move reads it.
 */
import './setup';

import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveExecutionSafeGroupIds } from '../../services/executionTargetGating';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { judgeFleetFilterGroups, GROUP_CHECK_DOCUMENT_BUDGET_MS } from '../../services/flows/fleetFilterGroupGate';
import { withOwnedDeviceGroupReads } from '../../services/flows/ownedReferences';
import { createSystemAuthContext, resolveAutomationAssignmentForDevice, resolveSecurityAgentsLinkForDevice } from '../../services/featureConfigResolver';
import { computePolicyPrecedence } from '../../services/configPolicyPrecedence';
import { resolveEffectiveConfig } from '../../services/configurationPolicy';
import { __resolveTargetDevices } from '../../services/policyEvaluationService';
import { isDeviceInMaintenance } from '../../services/maintenanceService';
import { __setReviewedGroupsExecuteForTest, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { configPolicyAssignments, configPolicyAutomations, configPolicyFeatureLinks, configurationPolicies } from '../../db/schema';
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
  // A config-policy automation on the hostname group and a broader one on the organization.
  const automationPolicy = async (level: 'organization' | 'device_group', targetId: string) => {
    const [policy] = await getTestDb().insert(configurationPolicies)
      .values({ orgId, name: `dark-${Math.random().toString(36).slice(2, 10)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    await getTestDb().insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'on online', enabled: true, triggerType: 'event', eventType: 'device.online', actions: [], sortOrder: 0,
    });
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
    return policy!.id;
  };
  const hostnamePolicy = await automationPolicy('device_group', hostname);
  const orgPolicy = await automationPolicy('organization', orgId);
  // A standalone maintenance window on the hostname group, open now.
  await getTestDb().execute(sql`
    INSERT INTO maintenance_windows (org_id, name, start_time, end_time, target_type, group_ids, suppress_alerts, status)
    VALUES (${orgId}::uuid, 'dark window', now() - interval '1 hour', now() + interval '1 hour', 'groups', ARRAY[${hostname}]::uuid[], true, 'active')
  `);
  return { orgId, devices: [d1, d2, d3], groups: { hostname, referencing, bySite, handPicked }, policies: { hostnamePolicy, orgPolicy } };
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
    out[`automation:${deviceId}`] = (await withDbAccessContext(ctx, () => resolveAutomationAssignmentForDevice(deviceId)))?.configPolicyId ?? null;
    out[`maintenance:${deviceId}`] = (await isDeviceInMaintenance(deviceId)).active;
    const effective = await withSystemDbAccessContext(() => resolveEffectiveConfig(deviceId, createSystemAuthContext()));
    out[`effectiveAutomation:${deviceId}`] = effective?.features.automation?.sourcePolicyId ?? null;
    out[`securityAgents:${deviceId}`] = (await withDbAccessContext(ctx, () => resolveSecurityAgentsLinkForDevice(deviceId)))?.linkId ?? null;
  }
  for (const [name, policyId] of Object.entries(f.policies)) {
    out[`precedence:${name}`] = await withSystemDbAccessContext(() => computePolicyPrecedence(createSystemAuthContext(), policyId));
  }
  // An auto-remediation policy targeting each group (the policy-evaluation groups branch).
  for (const [name, groupId] of Object.entries(f.groups)) {
    const targets = await withSystemDbAccessContext(() => __resolveTargetDevices(
      { orgId: f.orgId, partnerId: null, targets: { groupIds: [groupId] } } as never,
      { auditRefusedGroups: false },
    ));
    out[`remediation:${name}`] = sorted(targets.map((t) => t.id));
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
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('every resolver answers the same with admission rows present as with none', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const f = await seed();
    const [present] = await getTestDb().execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM device_group_admissions WHERE org_id = ${f.orgId}::uuid
    `);
    expect(present?.count, 'the comparison needs admission rows present').toBe(5);
    const withAdmissions = await resolveEverything(f);
    await getTestDb().execute(sql`DELETE FROM device_group_admissions WHERE org_id = ${f.orgId}::uuid`);
    const withoutAdmissions = await resolveEverything(f);
    expect(withAdmissions).toEqual(withoutAdmissions);
  }, 60_000);

  it('a reviewed group stays refused for an admitted device, and an admission adds no member', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const f = await seed();
    const answers = await resolveEverything(f);
    expect(answers['scriptRun:hostname']).toMatchObject({ ok: false, code: 'NO_TARGETS' });
    expect(answers['scriptRun:referencing']).toMatchObject({ ok: false, code: 'NO_TARGETS' });
    expect(answers['assignment:hostname']).toEqual({ deviceIds: [], refused: ['refused_fields'] });
    expect(answers['scriptRun:bySite']).toMatchObject({ ok: true, deviceIds: sorted(f.devices) });
    expect(answers['scriptRun:handPicked']).toMatchObject({ ok: true, deviceIds: [f.devices[0]] });
    expect(answers.flows).toEqual(['refused', 'refused', 'ok', 'ok']);
    // The moved device-scope callers: the hostname group's automation and window reach no one.
    for (const deviceId of f.devices) {
      expect(answers[`automation:${deviceId}`]).toBe(f.policies.orgPolicy);
      expect(answers[`effectiveAutomation:${deviceId}`]).toBe(f.policies.orgPolicy);
      expect(answers[`maintenance:${deviceId}`]).toBe(false);
    }
    expect(answers['remediation:hostname']).toEqual([]);
    expect(answers['remediation:bySite']).toEqual(sorted(f.devices));
  }, 60_000);

  it('with reviewed groups on (the default), the moved device-scope callers act on the admission only', async () => {
    const f = await seed();
    expect(reviewedGroupsExecute()).toBe(true);
    {
      const answers = await resolveEverything(f);
      const [d1, d2, d3] = f.devices;
      // d1 is admitted to the hostname group; d2 was dismissed; d3 is not a member.
      expect(answers[`automation:${d1}`]).toBe(f.policies.hostnamePolicy);
      expect(answers[`effectiveAutomation:${d1}`]).toBe(f.policies.hostnamePolicy);
      expect(answers[`effectiveAutomation:${d2}`]).toBe(f.policies.orgPolicy);
      expect(answers['remediation:hostname']).toEqual([d1]);
      expect(answers[`automation:${d2}`]).toBe(f.policies.orgPolicy);
      expect(answers[`automation:${d3}`]).toBe(f.policies.orgPolicy);
      expect(answers[`maintenance:${d1}`]).toBe(true);
      expect(answers[`maintenance:${d2}`]).toBe(false);
    }
  }, 60_000);
});
