/**
 * Reviewed groups run on their admitted devices (#13824 A3a, switch on): a
 * config-policy schedule on a reviewed group records what it did not run on,
 * a slot with no admitted device is skipped with its reason, a script run is
 * refused at submit, a deployment runs on the admitted devices, nothing of it
 * is audited as a refused execution target, and the patch scheduler and the
 * per-device patch winner agree on an admitted device the rule no longer
 * matches. Real Postgres, as `breeze_app`.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queueAdds } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }>,
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  patchPolicies,
} from '../../db/schema';
import { __testOnly } from '../../jobs/automationWorker';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveDeploymentTargetsWithWarnings } from '../../services/deploymentTargetResolver';
import { reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import {
  resolveAutomationAssignmentForDevice,
  resolvePatchConfigPolicyForDevice,
  resolvePatchPolicyWinnersForDevices,
} from '../../services/featureConfigResolver';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const sorted = (ids: readonly string[]) => [...ids].sort();

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const orgId = org.id;
  const devices: string[] = [];
  for (let i = 1; i <= 5; i += 1) devices.push((await createDevice({ orgId, siteId: site.id, hostname: `pos-${i}` })).id);
  const office = (await createDevice({ orgId, siteId: site.id, hostname: 'office-1' })).id;

  const group = async (filter: unknown, fields: string[], members: string[]) => {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
      VALUES (${orgId}::uuid, ${`rg-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[], 1, 1)
      RETURNING id
    `);
    for (const deviceId of members) {
      await getTestDb().execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by) VALUES (${deviceId}::uuid, ${row!.id}::uuid, ${orgId}::uuid, 'dynamic_rule')
      `);
    }
    return row!.id;
  };
  const hostRule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] };
  const reviewed = await group(hostRule, ['hostname'], devices);
  const noneAdmitted = await group(hostRule, ['hostname'], devices);
  const admit = async (groupId: string, deviceId: string) => getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
  await admit(reviewed, devices[0]!);
  await admit(reviewed, devices[1]!);
  // Admitted, and the rule no longer matches it: no membership row.
  await admit(reviewed, office);

  const schedulePolicy = async (groupId: string, level: 'device_group' | 'organization' = 'device_group', priority = 0) => {
    const [policy] = await db.insert(configurationPolicies).values({ orgId, name: `rg-auto-${randomUUID().slice(0, 6)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    const [schedule] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'every minute', enabled: true, triggerType: 'schedule', cronExpression: '* * * * *', timezone: 'UTC', actions: [], sortOrder: 0,
    }).returning({ id: configPolicyAutomations.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId: groupId, priority });
    return { policyId: policy!.id, scheduleId: schedule!.id, groupId };
  };
  const patchPolicy = async (level: 'organization' | 'device_group', targetId: string, priority: number) => {
    const [ring] = await db.insert(patchPolicies).values({ partnerId: partner.id, kind: 'ring', name: `rg-ring-${randomUUID().slice(0, 6)}` })
      .returning({ id: patchPolicies.id });
    const [policy] = await db.insert(configurationPolicies).values({ orgId, name: `rg-patch-${randomUUID().slice(0, 6)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyPatchSettings).values({
      featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime: '04:41', rebootPolicy: 'never',
    });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority });
    return policy!.id;
  };

  const seeded = await asSystem(async () => ({
    onReviewed: await schedulePolicy(reviewed),
    onNoneAdmitted: await schedulePolicy(noneAdmitted),
    onOrg: await schedulePolicy(orgId, 'organization', 5),
    patchOrg: await patchPolicy('organization', orgId, 1),
    patchReviewed: await patchPolicy('device_group', reviewed, 0),
  }));
  return { partnerId: partner.id, orgId, devices, office, reviewed, noneAdmitted, ...seeded };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function scheduledSlot(
  policy: Fixture['onReviewed'],
  targets: Array<{ level: string; targetId: string }> = [{ level: 'device_group', targetId: policy.groupId }],
) {
  queueAdds.length = 0;
  const data = {
    type: 'trigger-config-policy-schedule' as const,
    configPolicyAutomationId: policy.scheduleId,
    configPolicyAutomationName: 'scheduled',
    assignmentTargets: targets,
    policyId: policy.policyId,
    policyName: 'scheduled',
    configPolicyId: policy.policyId,
    slotKey: SLOT_KEY,
    scanAt: SCAN_DATE.toISOString(),
  } as never;
  const result = await asSystem(() => processAtScanTime(__testOnly.processTriggerConfigPolicySchedule, data)) as { devicesQueued?: number; skipped?: string };
  const runs = await getTestDb().select({
    status: automationRuns.status, skipReason: automationRuns.skipReason, devicesNotAdmitted: automationRuns.devicesNotAdmitted,
    targetDeviceIds: automationRuns.targetDeviceIds,
  }).from(automationRuns).where(sql`${automationRuns.configPolicyId} = ${policy.policyId}::uuid`);
  return { result, runs };
}

async function refusalAuditRows(orgId: string): Promise<Array<{ action: string; details: unknown }>> {
  return getTestDb().execute<{ action: string; details: unknown }>(sql`
    SELECT action, details FROM audit_logs WHERE org_id = ${orgId}::uuid AND action LIKE '%execution_target_refused%'
  `) as never;
}

let f: Fixture;
beforeEach(async () => {
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
});

describe('reviewed groups run on their admitted devices', () => {
  it('the switch is on', () => {
    expect(reviewedGroupsExecute()).toBe(true);
  });

  it('a config-policy schedule on a reviewed group with 2 of 5 admitted runs on 2 and records devicesNotAdmitted 3', async () => {
    const { result, runs } = await scheduledSlot(f.onReviewed);
    expect(result.skipped).toBeUndefined();
    expect(runs).toHaveLength(1);
    // The admitted device the rule no longer matches runs too: a person admitted it.
    expect(sorted((runs[0]!.targetDeviceIds ?? []) as string[])).toEqual(sorted([f.devices[0]!, f.devices[1]!, f.office]));
    expect(runs[0]).toMatchObject({ status: 'running', devicesNotAdmitted: 3, skipReason: null });
  });

  it('with none admitted writes skipped/no_admitted_members with the proposal count', async () => {
    const { result, runs } = await scheduledSlot(f.onNoneAdmitted);
    expect(result.skipped).toBe('no_admitted_members');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped', skipReason: 'no_admitted_members', devicesNotAdmitted: 5 });
  });

  it('a slot whose other target resolves nothing either is skipped as having no target devices, with the not-admitted count', async () => {
    const emptySite = (await createSite({ orgId: f.orgId }))!;
    await asSystem(() => db.insert(configPolicyAssignments).values({ configPolicyId: f.onNoneAdmitted.policyId, level: 'site', targetId: emptySite.id, priority: 3 }));
    const { result, runs } = await scheduledSlot(f.onNoneAdmitted, [
      { level: 'device_group', targetId: f.noneAdmitted },
      { level: 'site', targetId: emptySite.id },
    ]);
    expect(result.skipped).toBe('no_target_devices');
    expect(runs[0]).toMatchObject({ status: 'skipped', skipReason: 'no_target_devices', devicesNotAdmitted: 5 });
  });

  it('a script run to a reviewed group with none admitted is refused at submit', async () => {
    const run = await withDbAccessContext(orgContext(f.orgId), () => resolveScriptRunTargets({
      auth: { canAccessOrg: (id: string) => id === f.orgId }, permissions: undefined, target: { type: 'groups', groupIds: [f.noneAdmitted] },
    }));
    expect(run).toMatchObject({ ok: false, code: 'NO_TARGETS' });
  });

  it('a deployment runs on admitted members only', async () => {
    const { deviceIds } = await withDbAccessContext(orgContext(f.orgId), () => resolveDeploymentTargetsWithWarnings({
      orgId: f.orgId, targetConfig: { type: 'groups', groupIds: [f.reviewed] } as never,
    }));
    expect(sorted(deviceIds)).toEqual(sorted([f.devices[0]!, f.devices[1]!, f.office]));
  });

  it('an execution-gated policy feature applies to admitted devices and the broader assignment decides for the rest', async () => {
    const winner = (deviceId: string) => asSystem(() => resolveAutomationAssignmentForDevice(deviceId));
    // Admitted (and no longer matched by the rule): the reviewed group's policy.
    expect((await winner(f.office))?.configPolicyId).toBe(f.onReviewed.policyId);
    // Admitted and a stored member: the reviewed group's policy.
    expect((await winner(f.devices[0]!))?.configPolicyId).toBe(f.onReviewed.policyId);
    // A stored member of both reviewed groups, admitted to neither: the organization's policy.
    expect((await winner(f.devices[2]!))?.configPolicyId).toBe(f.onOrg.policyId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([...await refusalAuditRows(f.orgId)]).toEqual([]);
  });

  it('a run on a reviewed group writes no execution_target_refused_* audit row', async () => {
    await scheduledSlot(f.onReviewed);
    await scheduledSlot(f.onNoneAdmitted);
    await withDbAccessContext(orgContext(f.orgId), () => resolveDeploymentTargetsWithWarnings({
      orgId: f.orgId, targetConfig: { type: 'groups', groupIds: [f.reviewed, f.noneAdmitted] } as never,
    }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([...await refusalAuditRows(f.orgId)]).toEqual([]);
  });

  it('the patch scheduler and the per-device patch winner agree on an admitted device the rule no longer matches', async () => {
    // The scheduler's protective expansion of the reviewed group's patch assignment reaches it...
    const expanded = await asSystem(() => resolveAssignmentDevices(
      { level: 'device_group', targetId: f.reviewed, roleFilter: null, osFilter: null },
      { policyOrgId: f.orgId, policyPartnerId: null },
      { refusedGroups: 'resolve', auditAction: null },
    ));
    expect(expanded.deviceIds).toContain(f.office);
    // ...and the winner, batched and per device, is that policy (a group assignment beats the organization's).
    const winners = await asSystem(() => resolvePatchPolicyWinnersForDevices([f.office, f.devices[2]!]));
    expect(winners.get(f.office)?.configPolicyId).toBe(f.patchReviewed);
    const perDevice = await asSystem(() => resolvePatchConfigPolicyForDevice(f.office));
    expect(perDevice?.configPolicyId).toBe(f.patchReviewed);
    // A stored member that no person admitted stays under the group's patch policy (protective).
    expect(winners.get(f.devices[2]!)?.configPolicyId).toBe(f.patchReviewed);
  });
});
