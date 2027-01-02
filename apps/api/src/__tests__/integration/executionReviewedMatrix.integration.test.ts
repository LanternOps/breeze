/**
 * Behaviour matrix for reviewed groups once they run (#13824 wave A2c, Task 2).
 *
 * With reviewed groups switched on (test switch), every execution path that
 * reads group members (G1–G5 in the plan's A2b caller table) is asked about
 * one reviewed group: a dynamic group bound to site 1 whose rule keys on
 * `hostname`, a field the device reports about itself. Its devices:
 *
 *   P  stored member (the rule matches), no admission row: a proposal
 *   A  stored member, admitted
 *   N  admitted, no membership row: the rule no longer matches it
 *   X  stored member, dismissed
 *   S  admitted, but in site 2: outside the group's site
 *
 * A capability path (runs, deploys, grants) acts on the admitted devices in
 * effect, A and N only. A restrictive or protective path keeps reading stored
 * membership, so P and X stay under it (contract C5). An ordinary static group
 * holding P, X and S, with an admission row for A that is not a member, shows
 * ordinary groups unchanged: stored members, admissions aside. A partner-owned
 * reviewed group (same shape, no site) covers the partner paths.
 *
 * Expectations are written from that definition, never from what a path
 * returns. Real Postgres as `breeze_app`; BullMQ, Redis availability and the
 * event bus are mocked for the schedule slot.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
  getEventBus: () => ({ subscribe: () => () => undefined }) as never,
}));

import { FLEET_MAX_TARGETS } from '@breeze/shared';
import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  softwarePolicies,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { __testOnly, resolveDeviceIdsForAssignment } from '../../jobs/automationWorker';
import { resolveAutomationTargetsDetailed } from '../../services/automationRuntime';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { computePolicyPrecedence } from '../../services/configPolicyPrecedence';
import { resolveEffectiveConfig } from '../../services/configurationPolicy';
import { resolveDeploymentTargetsWithWarnings } from '../../services/deploymentTargetResolver';
import { __setReviewedGroupsExecuteForTest, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import {
  createSystemAuthContext,
  resolveAutomationAssignmentForDevice,
  resolveMaintenanceConfigForDevice,
  resolveSoftwarePolicyCoverage,
  resolveSoftwarePolicyWinnerForDevice,
} from '../../services/featureConfigResolver';
import { resolveFleetFilterOnce, resolveTargetsOnce } from '../../services/flows/builtins/fleetTargets';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { isDeviceInMaintenance } from '../../services/maintenanceService';
import { __resolveTargetDevices } from '../../services/policyEvaluationService';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

// The current minute: a schedule slot is accepted only near the current time.
const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Sym = 'P' | 'A' | 'N' | 'X' | 'S';
type PartnerSym = Exclude<Sym, 'S'>;

async function seed() {
  const db = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const site1 = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, siteId: string) => (await createDevice({ orgId, siteId, hostname })).id;

  // The org group's devices.
  const d: Record<Sym, string> = {
    P: await device('pos-p', site1),
    A: await device('pos-a', site1),
    N: await device('office-n', site1),
    X: await device('pos-x', site1),
    S: await device('pos-s', site2),
  };
  // The partner group's devices (site 2, so the org group's rule never explains them).
  const pd: Record<PartnerSym, string> = {
    P: await device('pos-pp', site2),
    A: await device('pos-pa', site2),
    N: await device('office-pn', site2),
    X: await device('pos-px', site2),
  };

  const member = (groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule') => db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${addedBy})
  `);
  const decide = (groupId: string, deviceId: string, state: 'admitted' | 'dismissed', kept = false) => db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);

  // The reviewed org group: site 1, hostname rule.
  const [reviewed] = await db.execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${site1}::uuid, ${`matrix-reviewed-${randomUUID().slice(0, 8)}`}, 'dynamic',
            ${JSON.stringify(all(cond('hostname', 'contains', 'pos')))}::jsonb, '{hostname}'::text[])
    RETURNING id
  `);
  const gReviewed = reviewed!.id;
  for (const deviceId of [d.P, d.A, d.X]) await member(gReviewed, deviceId, 'dynamic_rule');
  await decide(gReviewed, d.A, 'admitted');
  await decide(gReviewed, d.N, 'admitted', true);
  await decide(gReviewed, d.X, 'dismissed');
  await decide(gReviewed, d.S, 'admitted');

  // An ordinary group: static, hand-picked P, X and S; an admission row for A, who is not a member.
  const [ordinary] = await db.execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, NULL, ${`matrix-static-${randomUUID().slice(0, 8)}`}, 'static', NULL, '{}'::text[])
    RETURNING id
  `);
  const gStatic = ordinary!.id;
  for (const deviceId of [d.P, d.X, d.S]) await member(gStatic, deviceId, 'manual');
  await decide(gStatic, d.A, 'admitted');

  // The reviewed partner group: no organization, no site, hostname rule.
  const [partnerGroup] = await db.execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id,
      filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}::uuid, ${`matrix-partner-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, NULL,
      ${JSON.stringify(all(cond('hostname', 'contains', 'pos')))}::jsonb, '{hostname}'::text[], 1, 1)
    RETURNING id
  `);
  const pgReviewed = partnerGroup!.id;
  for (const deviceId of [pd.P, pd.A, pd.X]) await member(pgReviewed, deviceId, 'dynamic_rule');
  await decide(pgReviewed, pd.A, 'admitted');
  await decide(pgReviewed, pd.N, 'admitted', true);
  await decide(pgReviewed, pd.X, 'dismissed');

  // Config policies: an automation (event + schedule) and a protective event-log
  // link on the reviewed group; a broader automation on the organization; helper
  // levels on the reviewed group and on the organization.
  let priority = 0;
  const policy = async (level: 'organization' | 'device_group', targetId: string) => {
    const [row] = await db.insert(configurationPolicies)
      .values({ orgId, name: `matrix-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: row!.id, level, targetId, priority: priority++ });
    return row!.id;
  };
  const automationLink = async (policyId: string) => {
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policyId, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'on online', enabled: true, triggerType: 'event', eventType: 'device.online', actions: [], sortOrder: 0,
    });
    const [schedule] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'every minute', enabled: true, triggerType: 'schedule', cronExpression: '* * * * *', timezone: 'UTC', actions: [], sortOrder: 1,
    }).returning({ id: configPolicyAutomations.id });
    return schedule!.id;
  };
  const helperLink = async (policyId: string) => {
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policyId, featureType: 'helper', inlineSettings: { permissionLevel: 'standard' } })
      .returning({ id: configPolicyFeatureLinks.id });
    return link!.id;
  };

  const pGroup = await policy('device_group', gReviewed);
  const pGroupSchedule = await automationLink(pGroup);
  await db.insert(configPolicyFeatureLinks).values({ configPolicyId: pGroup, featureType: 'event_log' });
  const pOrg = await policy('organization', orgId);
  const pOrgSchedule = await automationLink(pOrg);
  const pHelperGroup = await policy('device_group', gReviewed);
  const helperGroupLink = await helperLink(pHelperGroup);
  const pHelperOrg = await policy('organization', orgId);
  const helperOrgLink = await helperLink(pHelperOrg);

  // Software policies (they install and remove software): on the reviewed group, on the
  // ordinary group, and a partner-wide one on the partner group.
  const softwareOn = async (owner: { orgId: string | null; partnerId: string | null }, groupId: string) => {
    const [sp] = await db.insert(softwarePolicies)
      .values({ ...owner, name: `matrix-sw-${randomUUID().slice(0, 8)}`, mode: 'audit', rules: { software: [] } })
      .returning({ id: softwarePolicies.id });
    const [cp] = await db.insert(configurationPolicies)
      .values({ ...owner, name: `matrix-sw-cp-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: cp!.id, featureType: 'software_policy', featurePolicyId: sp!.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: cp!.id, level: 'device_group', targetId: groupId, priority: priority++ });
    return sp!.id;
  };
  const software = {
    group: await softwareOn({ orgId, partnerId: null }, gReviewed),
    ordinary: await softwareOn({ orgId, partnerId: null }, gStatic),
    partner: await softwareOn({ orgId: null, partnerId }, pgReviewed),
  };

  // A config-policy maintenance window on the reviewed group (it suppresses alerting).
  const pMaintenance = await policy('device_group', gReviewed);
  const [maintenanceLink] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: pMaintenance, featureType: 'maintenance' })
    .returning({ id: configPolicyFeatureLinks.id });
  const [maintenance] = await db.insert(configPolicyMaintenanceSettings)
    .values({ featureLinkId: maintenanceLink!.id, recurrence: 'daily', durationHours: 2 })
    .returning({ id: configPolicyMaintenanceSettings.id });

  // A standalone maintenance window on the reviewed group, open now.
  await db.execute(sql`
    INSERT INTO maintenance_windows (org_id, name, start_time, end_time, target_type, group_ids, suppress_alerts, status)
    VALUES (${orgId}::uuid, 'matrix window', now() - interval '1 hour', now() + interval '1 hour', 'groups',
            ARRAY[${gReviewed}]::uuid[], true, 'active')
  `);

  return {
    partnerId, orgId, d, pd, gReviewed, gStatic, pgReviewed,
    policies: {
      group: { policyId: pGroup, scheduleId: pGroupSchedule, level: 'device_group' as const, targetId: gReviewed },
      org: { policyId: pOrg, scheduleId: pOrgSchedule, level: 'organization' as const, targetId: orgId },
    },
    helperLinks: { group: helperGroupLink, org: helperOrgLink },
    software,
    maintenanceSettingsId: maintenance!.id,
  };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});
const partnerContext = (partnerId: string, orgIds: string[]): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], currentPartnerId: partnerId, userId: null,
});
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

/** The symbols of `ids` among `devices` (an id outside them is '?'), sorted. */
function symbols(devices: Record<string, string>, ids: Iterable<string>): string[] {
  const byId = new Map(Object.entries(devices).map(([symbol, id]) => [id.toLowerCase(), symbol]));
  return [...new Set([...ids].map((id) => byId.get(id.toLowerCase()) ?? '?'))].sort();
}

/** The devices of `devices` for which `check` holds, as symbols. */
async function deviceScope(devices: Record<string, string>, check: (deviceId: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const [symbol, id] of Object.entries(devices)) if (await check(id)) out.push(symbol);
  return out.sort();
}

async function setHelperLevels(f: Fixture, levels: { group: string; org: string }) {
  for (const [link, level] of [[f.helperLinks.group, levels.group], [f.helperLinks.org, levels.org]] as const) {
    await getTestDb().execute(sql`
      UPDATE config_policy_feature_links SET inline_settings = ${JSON.stringify({ permissionLevel: level })}::jsonb
      WHERE id = ${link}::uuid
    `);
  }
}

/** The devices one scheduled slot of the policy's automation runs on. */
async function scheduledSlot(policy: Fixture['policies']['group' | 'org']): Promise<string[]> {
  queueAdds.length = 0;
  const data = {
    type: 'trigger-config-policy-schedule' as const,
    configPolicyAutomationId: policy.scheduleId,
    configPolicyAutomationName: 'scheduled',
    assignmentTargets: [{ level: policy.level, targetId: policy.targetId }],
    policyId: policy.policyId,
    policyName: 'scheduled',
    configPolicyId: policy.policyId,
    slotKey: SLOT_KEY,
    scanAt: SCAN_DATE.toISOString(),
  } as never;
  await asSystem(() => processAtScanTime(__testOnly.processTriggerConfigPolicySchedule, data));
  const runIds = queueAdds.filter((add) => add.name === 'execute-config-policy-run').map((add) => String(add.data.runId));
  if (runIds.length === 0) return [];
  const runs = await getTestDb().select({ targetDeviceIds: automationRuns.targetDeviceIds }).from(automationRuns)
    .where(sql`${automationRuns.id} = ANY(${`{${runIds.join(',')}}`}::uuid[])`);
  return runs.flatMap((run) => (run.targetDeviceIds ?? []) as string[]);
}

/**
 * One capability caller: the devices it acts on for the reviewed group, as
 * symbols. `partner`: the partner group (no site, so no site row). `ordinary`:
 * the same caller for the static group, when the caller takes a group.
 */
interface CapabilityCaller {
  name: string;
  partner?: boolean;
  run: (f: Fixture) => Promise<string[]>;
  ordinary?: (f: Fixture) => Promise<string[]>;
}

const orgScopes = (f: Fixture) => ({
  orgPolicy: { policyOrgId: f.orgId, policyPartnerId: null },
  partnerPolicy: { policyOrgId: null, policyPartnerId: f.partnerId },
});
const expandExclude = (f: Fixture, groupId: string, owner: 'orgPolicy' | 'partnerPolicy') => asSystem(() => resolveAssignmentDevices(
  { level: 'device_group', targetId: groupId, roleFilter: null, osFilter: null },
  orgScopes(f)[owner],
  { refusedGroups: 'exclude', auditAction: 'matrix.exclude' },
));
const deploy = (f: Fixture, groupId: string, onlyDeviceId?: string) => withDbAccessContext(orgContext(f.orgId), () => resolveDeploymentTargetsWithWarnings({
  orgId: f.orgId, targetConfig: { type: 'groups', groupIds: [groupId] } as never, ...(onlyDeviceId === undefined ? {} : { onlyDeviceId }),
}));
const orgScriptRun = (f: Fixture, groupId: string) => withDbAccessContext(orgContext(f.orgId), () => resolveScriptRunTargets({
  auth: { canAccessOrg: (id: string) => id === f.orgId }, permissions: undefined, target: { type: 'groups', groupIds: [groupId] },
}));
const orgAutomation = (f: Fixture, groupId: string) => ({ orgId: f.orgId, partnerId: null, conditions: { type: 'groups', groupIds: [groupId] }, trigger: { type: 'manual' } }) as never;
const partnerAutomation = (f: Fixture) => ({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [f.pgReviewed] }, trigger: { type: 'manual' } }) as never;
const remediation = (f: Fixture, groupId: string, deviceIds?: string[]) => asSystem(() => __resolveTargetDevices(
  { orgId: f.orgId, partnerId: null, targets: { groupIds: [groupId] } } as never,
  { auditRefusedGroups: false, ...(deviceIds ? { deviceIds } : {}) },
));
const fleetFilter = (f: Fixture, groupId: string) => runOutsideDbContext(() => resolveFleetFilterOnce(
  { orgId: f.orgId, partnerId: f.partnerId }, { groupId } as never, FLEET_MAX_TARGETS, { orgId: f.orgId, partnerId: f.partnerId },
));

const CAPABILITY_CALLERS: CapabilityCaller[] = [
  // G1g: the automation worker's group assignment (the schedule path's device set).
  {
    name: 'G1g resolveDeviceIdsForAssignment, org-owned policy',
    run: async (f) => symbols(f.d, await asSystem(() => resolveDeviceIdsForAssignment('device_group', f.gReviewed, f.orgId, null))),
    ordinary: async (f) => symbols(f.d, await asSystem(() => resolveDeviceIdsForAssignment('device_group', f.gStatic, f.orgId, null))),
  },
  {
    name: 'G1g resolveDeviceIdsForAssignment, partner-owned policy on the org group',
    run: async (f) => symbols(f.d, await asSystem(() => resolveDeviceIdsForAssignment('device_group', f.gReviewed, null, f.partnerId))),
    ordinary: async (f) => symbols(f.d, await asSystem(() => resolveDeviceIdsForAssignment('device_group', f.gStatic, null, f.partnerId))),
  },
  {
    name: 'G1g resolveDeviceIdsForAssignment, partner-owned policy on the partner group',
    partner: true,
    run: async (f) => symbols(f.pd, await asSystem(() => resolveDeviceIdsForAssignment('device_group', f.pgReviewed, null, f.partnerId))),
  },
  // G1g: config-policy assignment expansion, capability mode (update-ring counts, compliance).
  {
    name: 'G1g resolveAssignmentDevices exclude (capability), org-owned policy',
    run: async (f) => symbols(f.d, (await expandExclude(f, f.gReviewed, 'orgPolicy')).deviceIds),
    ordinary: async (f) => symbols(f.d, (await expandExclude(f, f.gStatic, 'orgPolicy')).deviceIds),
  },
  {
    name: 'G1g resolveAssignmentDevices exclude (capability), partner-owned policy',
    run: async (f) => symbols(f.d, (await expandExclude(f, f.gReviewed, 'partnerPolicy')).deviceIds),
    ordinary: async (f) => symbols(f.d, (await expandExclude(f, f.gStatic, 'partnerPolicy')).deviceIds),
  },
  {
    name: 'G1g resolveAssignmentDevices exclude (capability), partner group',
    partner: true,
    run: async (f) => symbols(f.pd, (await expandExclude(f, f.pgReviewed, 'partnerPolicy')).deviceIds),
  },
  // G1d: the event path's winner (device scope).
  {
    name: 'G1d resolveAutomationAssignmentForDevice (device scope)',
    run: (f) => deviceScope(f.d, async (id) =>
      (await asSystem(() => resolveAutomationAssignmentForDevice(id)))?.configPolicyId === f.policies.group.policyId),
  },
  // G2: effective configuration, an execution-gated row (automation).
  {
    name: 'G2 resolveEffectiveConfig automation source (device scope)',
    run: (f) => deviceScope(f.d, async (id) =>
      (await asSystem(() => resolveEffectiveConfig(id, createSystemAuthContext())))?.features.automation?.sourcePolicyId === f.policies.group.policyId),
  },
  // G2: auto-remediation policy targets, group scope and the membership check (device scope).
  {
    name: 'G2 __resolveTargetDevices (policy evaluation groups target)',
    run: async (f) => symbols(f.d, (await remediation(f, f.gReviewed)).map((t) => t.id)),
    ordinary: async (f) => symbols(f.d, (await remediation(f, f.gStatic)).map((t) => t.id)),
  },
  {
    name: 'G2 __resolveTargetDevices membership check (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await remediation(f, f.gReviewed, [id])).some((t) => t.id === id)),
    ordinary: (f) => deviceScope(f.d, async (id) => (await remediation(f, f.gStatic, [id])).some((t) => t.id === id)),
  },
  // G4: a standalone maintenance window on the group (device scope).
  {
    name: 'G4 isDeviceInMaintenance, window on the group (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await isDeviceInMaintenance(id)).active),
  },
  // Config-policy software policy: the compliance worker's device set and the per-device winner.
  {
    name: 'software policy resolveSoftwarePolicyCoverage (compliance worker device set), org group',
    run: async (f) => symbols(f.d, (await asSystem(() => resolveSoftwarePolicyCoverage(f.software.group))).appliesToDeviceIds),
    ordinary: async (f) => symbols(f.d, (await asSystem(() => resolveSoftwarePolicyCoverage(f.software.ordinary))).appliesToDeviceIds),
  },
  {
    name: 'software policy resolveSoftwarePolicyCoverage, partner-wide policy on the partner group',
    partner: true,
    run: async (f) => symbols(f.pd, (await asSystem(() => resolveSoftwarePolicyCoverage(f.software.partner))).appliesToDeviceIds),
  },
  {
    name: 'software policy resolveSoftwarePolicyWinnerForDevice (device scope)',
    run: (f) => deviceScope(f.d, async (id) =>
      (await asSystem(() => resolveSoftwarePolicyWinnerForDevice(id)))?.featurePolicyId === f.software.group),
  },
  {
    name: 'software policy resolveSoftwarePolicyWinnerForDevice, partner group (device scope)',
    partner: true,
    run: (f) => deviceScope(f.pd, async (id) =>
      (await asSystem(() => resolveSoftwarePolicyWinnerForDevice(id)))?.featurePolicyId === f.software.partner),
  },
  // Config-policy maintenance window on the group (device scope).
  {
    name: 'G4 resolveMaintenanceConfigForDevice, config-policy window on the group (device scope)',
    run: (f) => deviceScope(f.d, async (id) =>
      (await asSystem(() => resolveMaintenanceConfigForDevice(id)))?.id === f.maintenanceSettingsId),
  },
  // G4: the helper level as a grant (group row more permissive than the organization's).
  {
    name: 'G4 resolveHelperPermissionLevelForDevice, group grants extended (device scope)',
    run: async (f) => {
      await setHelperLevels(f, { group: 'extended', org: 'basic' });
      return deviceScope(f.d, async (id) => (await asSystem(() => resolveHelperPermissionLevelForDevice(id, 'standard'))) === 'extended');
    },
  },
  // G3: deployment targets, group scope and one device (device scope).
  {
    name: 'G3 resolveDeploymentTargetsWithWarnings groups',
    run: async (f) => symbols(f.d, (await deploy(f, f.gReviewed)).deviceIds),
    ordinary: async (f) => symbols(f.d, (await deploy(f, f.gStatic)).deviceIds),
  },
  {
    name: 'G3 resolveDeploymentTargetsWithWarnings groups, onlyDeviceId (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await deploy(f, f.gReviewed, id)).deviceIds.includes(id)),
    ordinary: (f) => deviceScope(f.d, async (id) => (await deploy(f, f.gStatic, id)).deviceIds.includes(id)),
  },
  // G3: script runs, an org group and a partner group.
  {
    name: 'G3 resolveScriptRunTargets org group',
    run: async (f) => {
      const run = await orgScriptRun(f, f.gReviewed);
      return run.ok ? symbols(f.d, run.deviceIds) : [];
    },
    ordinary: async (f) => {
      const run = await orgScriptRun(f, f.gStatic);
      return run.ok ? symbols(f.d, run.deviceIds) : [];
    },
  },
  {
    name: 'G3 resolveScriptRunTargets partner group',
    partner: true,
    run: async (f) => {
      const run = await withDbAccessContext(partnerContext(f.partnerId, [f.orgId]), () => resolveScriptRunTargets({
        auth: { canAccessOrg: (id: string) => id === f.orgId },
        permissions: undefined,
        partnerGroups: { kind: 'allowed' as const, partnerId: f.partnerId },
        target: { type: 'groups', groupIds: [f.pgReviewed] },
      }));
      return run.ok ? symbols(f.pd, run.deviceIds) : [];
    },
  },
  // G3: automation runtime groups targets, partner-wide (partner group) and org.
  {
    name: 'G3 resolveAutomationTargetsDetailed partner-wide groups target',
    partner: true,
    run: async (f) => symbols(f.pd, (await asSystem(() => resolveAutomationTargetsDetailed(partnerAutomation(f)))).deviceIds),
  },
  {
    name: 'G3 resolveAutomationTargetsDetailed partner-wide groups target, onlyDevice (device scope)',
    partner: true,
    run: (f) => deviceScope(f.pd, async (id) => (await asSystem(() => resolveAutomationTargetsDetailed(
      partnerAutomation(f), { onlyDevice: { deviceId: id, orgId: f.orgId } },
    ))).deviceIds.includes(id)),
  },
  {
    name: 'G3 resolveAutomationTargetsDetailed org groups target',
    run: async (f) => symbols(f.d, (await asSystem(() => resolveAutomationTargetsDetailed(orgAutomation(f, f.gReviewed)))).deviceIds),
    ordinary: async (f) => symbols(f.d, (await asSystem(() => resolveAutomationTargetsDetailed(orgAutomation(f, f.gStatic)))).deviceIds),
  },
  {
    name: 'G3 resolveAutomationTargetsDetailed org groups target, onlyDevice (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await asSystem(() => resolveAutomationTargetsDetailed(
      orgAutomation(f, f.gReviewed), { onlyDevice: { deviceId: id, orgId: f.orgId } },
    ))).deviceIds.includes(id)),
    ordinary: (f) => deviceScope(f.d, async (id) => (await asSystem(() => resolveAutomationTargetsDetailed(
      orgAutomation(f, f.gStatic), { onlyDevice: { deviceId: id, orgId: f.orgId } },
    ))).deviceIds.includes(id)),
  },
  // G5: a flow's fleetFilter naming the group (the live predicate for an ordinary group).
  {
    name: 'G5 resolveFleetFilterOnce fleetFilter.groupId',
    run: async (f) => symbols(f.d, (await fleetFilter(f, f.gReviewed)).deviceIds),
    ordinary: async (f) => symbols(f.d, (await fleetFilter(f, f.gStatic)).deviceIds),
  },
];

let f: Fixture;

beforeEach(async () => {
  queueAdds.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('reviewed groups once they run: every capability path acts on the admitted devices in effect (#13824 A2c)', () => {
  it('the test switch is on for every case', () => {
    expect(reviewedGroupsExecute()).toBe(true);
  });

  for (const caller of CAPABILITY_CALLERS) {
    describe(caller.name, () => {
      it('a proposed-only device is excluded', async () => {
        expect(await caller.run(f)).not.toContain('P');
      });
      it('an admitted device the rule no longer matches is included', async () => {
        expect(await caller.run(f)).toContain('N');
      });
      it('a dismissed device is excluded', async () => {
        expect(await caller.run(f)).not.toContain('X');
      });
      if (caller.partner) {
        // A partner group has no site; its counterpart, a device outside the
        // group's partner, cannot hold an admission (owner integrity refuses it).
        it('a partner group has no site: it runs on exactly the admitted devices', async () => {
          expect(await caller.run(f)).toEqual(['A', 'N']);
        });
      } else {
        it('a device outside the group\'s site is excluded', async () => {
          expect(await caller.run(f)).not.toContain('S');
        });
        it('runs on exactly the admitted devices in effect', async () => {
          expect(await caller.run(f)).toEqual(['A', 'N']);
        });
      }
      if (caller.ordinary) {
        const ordinary = caller.ordinary;
        it('an ordinary group runs on its stored members, an admission row adding no one', async () => {
          expect(await ordinary(f)).toEqual(['P', 'S', 'X']);
        });
      }
    });
  }
});

describe('a partner group between a confirmed exit from review and its evaluation runs on nobody (#13824 C7)', () => {
  // The state a confirmed save leaves until the queued evaluation finalizes:
  // the new rule (no device-reported field) is stored, the stored field list
  // is the union with the old rule's fields, the save settled the revision,
  // and the admissions ended. The group reads as reviewed with no admitted
  // device. If the evaluation never completes, it stays so.
  beforeEach(async () => {
    await getTestDb().execute(sql`
      UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('osType', 'equals', 'linux')))}::jsonb,
        filter_fields_used = '{hostname,osType}'::text[], filter_revision = 2, review_settled_revision = 2
      WHERE id = ${f.pgReviewed}::uuid
    `);
    await getTestDb().execute(sql`DELETE FROM device_group_admissions WHERE group_id = ${f.pgReviewed}::uuid`);
  });

  for (const caller of CAPABILITY_CALLERS.filter((c) => c.partner)) {
    it(`${caller.name}: no device`, async () => {
      expect(await caller.run(f)).toEqual([]);
    });
  }
  it('the protective expansion keeps its stored members under it', async () => {
    const expanded = await asSystem(() => resolveAssignmentDevices(
      { level: 'device_group', targetId: f.pgReviewed, roleFilter: null, osFilter: null },
      orgScopes(f).partnerPolicy,
      { refusedGroups: 'resolve', auditAction: 'matrix.resolve' },
    ));
    expect(symbols(f.pd, expanded.deviceIds)).toEqual(['A', 'P', 'X']);
  });
});

describe('reviewed groups once they run: restrictive and protective paths keep stored membership (#13824 A2c)', () => {
  const expandResolve = (groupId: string, owner: 'orgPolicy' | 'partnerPolicy') => asSystem(() => resolveAssignmentDevices(
    { level: 'device_group', targetId: groupId, roleFilter: null, osFilter: null },
    orgScopes(f)[owner],
    { refusedGroups: 'resolve', auditAction: 'matrix.resolve' },
  ));

  describe('G1g resolveAssignmentDevices resolve (protective: patch scheduling)', () => {
    for (const owner of ['orgPolicy', 'partnerPolicy'] as const) {
      it(`an unadmitted member stays under a restrictive policy's stored-membership rule (${owner})`, async () => {
        const reached = symbols(f.d, (await expandResolve(f.gReviewed, owner)).deviceIds);
        expect(reached).toContain('P');
        expect(reached).toContain('X');
      });
      it(`an admitted device the rule no longer matches is included (${owner})`, async () => {
        expect(symbols(f.d, (await expandResolve(f.gReviewed, owner)).deviceIds)).toContain('N');
      });
      it(`a device outside the group's site is excluded (${owner})`, async () => {
        expect(symbols(f.d, (await expandResolve(f.gReviewed, owner)).deviceIds)).not.toContain('S');
      });
      it(`covers exactly the stored members and the admitted devices in effect (${owner})`, async () => {
        const expanded = await expandResolve(f.gReviewed, owner);
        expect(symbols(f.d, expanded.deviceIds)).toEqual(['A', 'N', 'P', 'X']);
        // While reviewed groups run, a reviewed group is no refusal to audit.
        expect(expanded.refusedGroups).toEqual([]);
      });
    }
    it('an unadmitted member of the partner group stays under it', async () => {
      expect(symbols(f.pd, (await expandResolve(f.pgReviewed, 'partnerPolicy')).deviceIds)).toEqual(['A', 'N', 'P', 'X']);
    });
  });

  describe('G2 resolveEffectiveConfig protective row (event_log on the reviewed group)', () => {
    // C5: a protective row matches the device's stored groups only.
    const gets = () => deviceScope(f.d, async (id) =>
      (await asSystem(() => resolveEffectiveConfig(id, createSystemAuthContext())))?.features.event_log?.sourcePolicyId === f.policies.group.policyId);
    it('an unadmitted member stays under a restrictive policy\'s stored-membership rule', async () => {
      const covered = await gets();
      expect(covered).toContain('P');
      expect(covered).toContain('X');
    });
    it('a device outside the group\'s site is excluded', async () => {
      expect(await gets()).not.toContain('S');
    });
    it('applies to exactly the stored members: an admission without a membership row adds no protective row', async () => {
      expect(await gets()).toEqual(['A', 'P', 'X']);
    });
  });

  describe('G4 resolveHelperPermissionLevelForDevice ceiling (group row stricter than the organization\'s)', () => {
    const basicDevices = async () => {
      await setHelperLevels(f, { group: 'basic', org: 'extended' });
      return deviceScope(f.d, async (id) => (await asSystem(() => resolveHelperPermissionLevelForDevice(id, 'standard'))) === 'basic');
    };
    it('an unadmitted member stays under a restrictive policy\'s stored-membership rule', async () => {
      const capped = await basicDevices();
      expect(capped).toContain('P');
      expect(capped).toContain('X');
    });
    it('an admitted device the rule no longer matches is included', async () => {
      expect(await basicDevices()).toContain('N');
    });
    it('a device outside the group\'s site is excluded', async () => {
      expect(await basicDevices()).not.toContain('S');
    });
  });

  describe('G2 computePolicyPrecedence reach of the group policy (per device, through the caller\'s device ceiling)', () => {
    const reached = () => deviceScope(f.d, async (id) => {
      const auth = { ...createSystemAuthContext(), allowedDeviceIds: [id] } as AuthContext;
      const precedence = await asSystem(() => computePolicyPrecedence(auth, f.policies.group.policyId));
      if (!precedence || precedence.capped) throw new Error('precedence capped or unreadable');
      return (precedence.features.automation?.reached ?? 0) > 0;
    });
    it('an admitted device the rule no longer matches is included', async () => {
      expect(await reached()).toContain('N');
    });
    it('an unadmitted member stays under a restrictive policy\'s stored-membership rule', async () => {
      const devices = await reached();
      expect(devices).toContain('P');
      expect(devices).toContain('X');
    });
    it('a device outside the group\'s site is excluded', async () => {
      expect(await reached()).not.toContain('S');
    });
  });
});

describe('G1g schedule slot and event path agree with reviewed groups running (#13824 A2c)', () => {
  it('for every device, the automation the schedule slot runs equals the one the event path chooses', async () => {
    const everyDevice = { ...f.d, pP: f.pd.P, pA: f.pd.A, pN: f.pd.N, pX: f.pd.X };
    const scheduleWinner = new Map<string, string | null>(Object.values(everyDevice).map((id) => [id, null]));
    for (const policy of [f.policies.group, f.policies.org]) {
      for (const deviceId of await scheduledSlot(policy)) {
        expect(scheduleWinner.get(deviceId), `device ${deviceId} queued by two slots`).toBeNull();
        scheduleWinner.set(deviceId, policy.policyId);
      }
    }
    const eventWinner = new Map<string, string | null>();
    for (const deviceId of Object.values(everyDevice)) {
      eventWinner.set(deviceId, (await asSystem(() => resolveAutomationAssignmentForDevice(deviceId)))?.configPolicyId ?? null);
    }
    expect(Object.fromEntries(scheduleWinner)).toEqual(Object.fromEntries(eventWinner));

    // From the seed: the reviewed group's automation wins on A and N; the organization's everywhere else.
    const won = (policyId: string) => symbols(everyDevice, [...eventWinner].filter(([, p]) => p === policyId).map(([id]) => id));
    expect(won(f.policies.group.policyId)).toEqual(['A', 'N']);
    expect(won(f.policies.org.policyId)).toEqual(['P', 'S', 'X', 'pA', 'pN', 'pP', 'pX']);
  }, 60_000);
});

describe('G5 a legacy group condition naming a reviewed group stays refused with reviewed groups running (#13824 A2c)', () => {
  for (const operator of ['is', 'is_not'] as const) {
    it(`a legacy "group ${operator}" condition resolves no device and names a problem`, async () => {
      const resolved = await resolveTargetsOnce(
        { orgId: f.orgId, partnerId: f.partnerId },
        { conditions: [{ type: 'group', operator, value: f.gReviewed }] },
        { orgId: f.orgId, partnerId: f.partnerId },
      );
      expect(resolved.deviceIds).toEqual([]);
      expect(resolved.problems.length).toBeGreaterThan(0);
    });
  }
});
