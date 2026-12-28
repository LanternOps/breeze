/**
 * Upgrade snapshot for the shared execution member reader (#13824 wave A2c).
 *
 * One fixed tenant: static, server-field (site, OS), hostname (with a pinned
 * member and a hand-added one), referencing and partner-wide groups, with
 * admission rows (admitted and dismissed, members and non-members) present.
 * Every execution caller that reads group members answers for every group,
 * and the answers are compared with FIXTURE: the answers the same callers
 * gave before they read through the shared reader. With reviewed groups not
 * running, no resolved set, refusal or warning may change, and admissions
 * change nothing.
 *
 * Reviewed groups run by default since #13824 A3a. The first test turns them
 * off (the test switch) and holds every answer to FIXTURE. The second runs
 * with the default and holds every answer to FIXTURE with SWITCH_ON_DELTA
 * applied: exactly the answers switch-on changes, each of them about a
 * reviewed group (gHost, gRefHost, pgHost) or a device a reviewed group's
 * admission reaches; no answer about an ordinary group changes. To re-record
 * the delta: RECORD_SWITCH_ON_DELTA=1 UPGRADE_SNAPSHOT_OUT=<path>.
 *
 * Execution-gated config-policy features (software policies, maintenance
 * windows: the gated.* answers) read stored groups before A3a and execution
 * groups since, so their answers move whatever the switch: GATED_RULE_DELTA
 * holds those, and both tests apply it before comparing.
 *
 * The remaining readers (#13950, the `A3c.*` answers: endpoint messages, an
 * AI agent's group scope, the heartbeat's PAM and helper, monitors, the
 * software remediate preview) read a group's execution members since A3c, so
 * their answers move whatever the switch: READER_RULE_DELTA holds those, and
 * both tests apply it. Each changed answer is about a reviewed group or a
 * device a reviewed group holds or admitted; a remediate preview is its
 * policy's coverage.
 *
 * Peripheral rules and alert-started automations (#14050, the `A3d.*`
 * answers) follow the same rule since A3d, whatever the switch:
 * A3D_RULE_DELTA holds those, and both tests apply it. Detection
 * (`A3d.alertDetection:*`) does not change, and no answer about an ordinary
 * group changes.
 *
 * Answers name the seeded devices, groups and policies, never ids, and sets
 * are sorted, so the fixture is stable across runs. To re-record (only on the
 * code before the move): RECORD_UPGRADE_SNAPSHOT=1 UPGRADE_SNAPSHOT_OUT=<path>.
 *
 * For config-policy winners the reference set is the schedule path's: the
 * devices a scheduled slot of each policy runs on, beside the event path's
 * winner per device (the parity case in automationConfigPolicyGroupTargets).
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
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

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  alertRules,
  alertTemplates,
  alerts,
  automations,
  automationRuns,
  backupConfigs,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configPolicyPatchSettings,
  configurationPolicies,
  devices,
  patchPolicies,
  softwarePolicies,
  configPolicyMonitors,
  monitorDefinitions,
  softwareComplianceStatus,
  peripheralPolicies,
} from '../../db/schema';
import { __testOnly, resolveDeviceIdsForAssignment } from '../../jobs/automationWorker';
import { resolveRingDeviceIdsWithWarnings } from '../../routes/updateRingsHelpers';
import { resolveAutomationTargetsDetailed } from '../../services/automationRuntime';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import { resolveDeploymentTargetsWithWarnings } from '../../services/deploymentTargetResolver';
import { __setReviewedGroupsExecuteForTest, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle, type RefusedExecutionGroup } from '../../services/executionTargetGating';
import {
  resolveAllBackupAssignedDevices,
  resolveAssignmentDeviceIdsForProtection,
  resolveAutomationAssignmentForDevice,
  resolveMaintenanceConfigForDevice,
  resolvePatchPolicyWinnersForDevices,
  resolveSoftwarePolicyCoverage,
  resolveSoftwarePolicyWinnerForDevice,
} from '../../services/featureConfigResolver';
import { resolveFleetFilterOnce } from '../../services/flows/builtins/fleetTargets';
import { GROUP_CHECK_DOCUMENT_BUDGET_MS, judgeFleetFilterGroups } from '../../services/flows/fleetFilterGroupGate';
import { withOwnedDeviceGroupReads } from '../../services/flows/ownedReferences';
import { resolveScriptRunTargets } from '../../services/scriptRunTargets';
import { buildPamConfigUpdate } from '../../routes/agents/helpers';
import { resolveTargetsDetailed } from '../../routes/endpointMessages/resolveTargets';
import { agentRunMatchesResourceScope } from '../../services/aiAgents/runResourceScope';
import { loadDeviceHierarchy } from '../../services/deviceHierarchy';
import { loadDevicePolicySet, withPolicySet } from '../../services/devicePolicySet';
import { resolveDeviceHelperSettings } from '../../services/helperSettings';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import { queryRemediationPreview } from '../../services/softwarePolicyRemediationPreview';
import { loadAndResolveEffectivePeripheralPolicySet } from '../../services/peripheralEffectivePolicy';
import { getApplicableRules } from '../../services/alertService';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

// The current minute: a schedule slot is accepted only near the current time.
const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Member = { device: string; addedBy: 'manual' | 'dynamic_rule'; pinned?: boolean };

/** Symbolic name of every seeded id (lowercase id → name). */
const names = new Map<string, string>();
const name = (id: string, symbol: string) => { names.set(id.toLowerCase(), symbol); return id; };

function sym(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UUID_G, (id) => names.get(id.toLowerCase()) ?? '<unnamed-id>');
  if (Array.isArray(value)) return value.map(sym);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [sym(key) as string, sym(inner)]));
  }
  return value;
}
const set = (ids: readonly string[]) => [...new Set(ids.map((id) => sym(id) as string))].sort();
const refusals = (groups: readonly RefusedExecutionGroup[]) => groups
  .map((group) => sym({ group: group.id, reason: group.reason, cause: group.causeGroupId, fields: [...group.refusedFields].sort() }))
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const sortedStrings = (values: readonly string[] | undefined) => [...(values ?? [])].map((v) => sym(v) as string).sort();

async function seed() {
  names.clear();
  const db = getTestDb();
  const partner = name((await createPartner()).id, 'partner');
  const orgA = name((await createOrganization({ partnerId: partner })).id, 'orgA');
  const orgB = name((await createOrganization({ partnerId: partner })).id, 'orgB');
  const siteA1 = name((await createSite({ orgId: orgA }))!.id, 'siteA1');
  const siteA2 = name((await createSite({ orgId: orgA }))!.id, 'siteA2');
  const siteB1 = name((await createSite({ orgId: orgB }))!.id, 'siteB1');

  const device = async (orgId: string, siteId: string, hostname: string, osType: 'windows' | 'linux', status: 'online' | 'decommissioned' = 'online') => {
    const [row] = await db.insert(devices).values({
      orgId, siteId, agentId: `snapshot-${randomUUID()}`, hostname, osType, osVersion: '11',
      architecture: 'amd64', agentVersion: '2.0.0', status,
    }).returning({ id: devices.id });
    return name(row!.id, hostname);
  };
  const d = {
    posA1: await device(orgA, siteA1, 'pos-a1', 'windows'),
    posA2: await device(orgA, siteA1, 'pos-a2', 'windows'),
    officeA3: await device(orgA, siteA2, 'office-a3', 'linux'),
    kioskA4: await device(orgA, siteA2, 'kiosk-a4', 'windows'),
    officeA5: await device(orgA, siteA1, 'office-a5', 'windows'),
    retiredA6: await device(orgA, siteA2, 'retired-a6', 'windows', 'decommissioned'),
    posB1: await device(orgB, siteB1, 'pos-b1', 'windows'),
    officeB2: await device(orgB, siteB1, 'office-b2', 'linux'),
  };
  const orgOf = new Map<string, string>([
    ...[d.posA1, d.posA2, d.officeA3, d.kioskA4, d.officeA5, d.retiredA6].map((id) => [id, orgA] as const),
    ...[d.posB1, d.officeB2].map((id) => [id, orgB] as const),
  ]);

  const addMembers = async (groupId: string, members: Member[]) => {
    for (const m of members) {
      await db.execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
        VALUES (${m.device}::uuid, ${groupId}::uuid, ${orgOf.get(m.device)!}::uuid, ${m.addedBy}, ${m.pinned ?? false})
      `);
    }
  };
  const orgGroup = async (symbol: string, opts: { type: 'static' | 'dynamic'; siteId?: string; filter?: unknown; fields?: string[]; members: Member[] }) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgA}::uuid, ${opts.siteId ?? null}, ${`snapshot-${symbol}`}, ${opts.type},
              ${opts.filter === undefined ? null : JSON.stringify(opts.filter)}::jsonb, ${`{${(opts.fields ?? []).join(',')}}`}::text[])
      RETURNING id
    `);
    name(row!.id, symbol);
    await addMembers(row!.id, opts.members);
    return row!.id;
  };
  const partnerGroup = async (symbol: string, filter: unknown, fields: string[], members: Member[]) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id,
        filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
      VALUES (NULL, ${partner}::uuid, ${`snapshot-${symbol}`}, 'dynamic', NULL, NULL,
        ${JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[], 1, 1)
      RETURNING id
    `);
    name(row!.id, symbol);
    await addMembers(row!.id, members);
    return row!.id;
  };
  const rule = (deviceId: string): Member => ({ device: deviceId, addedBy: 'dynamic_rule' });
  const manual = (deviceId: string): Member => ({ device: deviceId, addedBy: 'manual' });

  const g = {
    // Hand-picked, a decommissioned device among them.
    gStatic: await orgGroup('gStatic', { type: 'static', members: [manual(d.posA1), manual(d.officeA3), manual(d.retiredA6)] }),
    // Hand-picked and bound to a site.
    gStaticSite: await orgGroup('gStaticSite', { type: 'static', siteId: siteA1, members: [manual(d.posA1), manual(d.officeA5)] }),
    // Server-controlled fields: accepted as execution targets.
    gSite: await orgGroup('gSite', {
      type: 'dynamic', filter: all(cond('siteId', 'equals', siteA2)), fields: ['siteId'],
      members: [rule(d.officeA3), rule(d.kioskA4), rule(d.retiredA6)],
    }),
    gOs: await orgGroup('gOs', {
      type: 'dynamic', filter: all(cond('osType', 'equals', 'linux')), fields: ['osType'], members: [rule(d.officeA3)],
    }),
  };
  // A field the device reports about itself (reviewed): a pinned member and a hand-added one beside the rule's.
  const gHost = await orgGroup('gHost', {
    type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'],
    members: [rule(d.posA1), rule(d.posA2), { device: d.kioskA4, addedBy: 'manual', pinned: true }, manual(d.officeA5)],
  });
  const groups = {
    ...g,
    gHost,
    // Rules referencing the hostname group (reviewed through it) and the site group (accepted).
    gRefHost: await orgGroup('gRefHost', {
      type: 'dynamic', filter: all(cond('groupId', 'equals', gHost)), fields: ['groupId'],
      members: [rule(d.posA1), rule(d.posA2), rule(d.kioskA4), rule(d.officeA5)],
    }),
    gRefSite: await orgGroup('gRefSite', {
      type: 'dynamic', filter: all(cond('groupId', 'equals', g.gSite)), fields: ['groupId'],
      members: [rule(d.officeA3), rule(d.kioskA4), rule(d.retiredA6)],
    }),
  };
  const orgGroupIds = Object.values(groups);
  const pg = {
    pgOs: await partnerGroup('pgOs', all(cond('osType', 'equals', 'windows')), ['osType'], [rule(d.posA1), rule(d.posB1)]),
    pgHost: await partnerGroup('pgHost', all(cond('hostname', 'contains', 'pos')), ['hostname'], [rule(d.posA2), rule(d.posB1)]),
  };
  const everyGroup = { ...groups, ...pg };

  // Admissions present while reviewed groups do not run: none of them may change an answer.
  const admissions: Array<[string, string, 'admitted' | 'dismissed']> = [
    [groups.gHost, d.posA1, 'admitted'],
    [groups.gHost, d.posA2, 'dismissed'],
    [groups.gHost, d.officeA3, 'admitted'], // not a member
    [groups.gRefHost, d.posA1, 'admitted'],
    [groups.gSite, d.kioskA4, 'admitted'],
    [groups.gStatic, d.posA2, 'admitted'], // not a member
    [pg.pgHost, d.posB1, 'admitted'],
    [pg.pgHost, d.officeB2, 'admitted'], // not a member
  ];
  for (const [groupId, deviceId, state] of admissions) {
    await db.execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgOf.get(deviceId)!}::uuid, ${state}, 1)
    `);
  }

  // Config-policy automations, one assignment each, distinct priorities so every winner is decided.
  type Level = 'partner' | 'organization' | 'site' | 'device_group';
  let priority = 0;
  const owner = (ownedBy: 'org' | 'partner') => (ownedBy === 'org' ? { orgId: orgA, partnerId: null } : { orgId: null, partnerId: partner });
  const automationPolicy = async (symbol: string, ownedBy: 'org' | 'partner', level: Level, targetId: string) => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ ...owner(ownedBy), name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, symbol);
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'on online', enabled: true, triggerType: 'event', eventType: 'device.online', actions: [], sortOrder: 0,
    });
    const [schedule] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'every minute', enabled: true, triggerType: 'schedule', cronExpression: '* * * * *', timezone: 'UTC', actions: [], sortOrder: 1,
    }).returning({ id: configPolicyAutomations.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
    return { symbol, policyId: policy!.id, scheduleId: schedule!.id, level, targetId, ownedBy };
  };
  const automationPolicies = [
    await automationPolicy('autoPartner', 'partner', 'partner', partner),
    await automationPolicy('autoOrgA', 'org', 'organization', orgA),
    await automationPolicy('autoSiteA1', 'org', 'site', siteA1),
    await automationPolicy('autoStatic', 'org', 'device_group', groups.gStatic),
    await automationPolicy('autoSite', 'org', 'device_group', groups.gSite),
    await automationPolicy('autoHost', 'org', 'device_group', groups.gHost),
    await automationPolicy('autoRefHost', 'partner', 'device_group', groups.gRefHost),
    await automationPolicy('autoRefSite', 'org', 'device_group', groups.gRefSite),
    await automationPolicy('autoPgOs', 'partner', 'device_group', pg.pgOs),
    await automationPolicy('autoPgHost', 'partner', 'device_group', pg.pgHost),
  ];

  // Patch policies (protective: refused groups resolve), each with its own ring.
  const patchPolicy = async (symbol: string, level: Level, targetId: string) => {
    const [ring] = await db.insert(patchPolicies)
      .values({ partnerId: partner, kind: 'ring', name: `snapshot-ring-${symbol}` })
      .returning({ id: patchPolicies.id });
    name(ring!.id, `ring:${symbol}`);
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: orgA, name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, symbol);
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyPatchSettings).values({
      featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime: '04:41', rebootPolicy: 'never',
    });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
    return ring!.id;
  };
  const rings = [
    await patchPolicy('patchOrgA', 'organization', orgA),
    await patchPolicy('patchHost', 'device_group', groups.gHost),
    await patchPolicy('patchRefHost', 'device_group', groups.gRefHost),
    await patchPolicy('patchSite', 'device_group', groups.gSite),
    await patchPolicy('patchStatic', 'device_group', groups.gStatic),
  ];

  // Backup policies.
  const [backupConfig] = await db.insert(backupConfigs).values({
    orgId: orgA, name: 'snapshot-backup', type: 'file', provider: 'local', providerConfig: { path: '/tmp/snapshot' },
  }).returning({ id: backupConfigs.id });
  name(backupConfig!.id, 'backupConfig');
  const backupPolicy = async (symbol: string, level: Level, targetId: string) => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: orgA, name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, symbol);
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'backup' })
      .returning({ id: configPolicyFeatureLinks.id });
    name(link!.id, `link:${symbol}`);
    await db.insert(configPolicyBackupSettings).values({
      featureLinkId: link!.id, orgId: orgA, schedule: { frequency: 'daily', time: '03:00' }, retention: {},
      paths: [], backupMode: 'file', targets: {}, destinationConfigId: backupConfig!.id,
    });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
  };
  await backupPolicy('backupOrgA', 'organization', orgA);
  await backupPolicy('backupHost', 'device_group', groups.gHost);
  await backupPolicy('backupSite', 'device_group', groups.gSite);
  await backupPolicy('backupStatic', 'device_group', groups.gStatic);

  // Software policies (execution-gated: they install and remove software), one config policy each.
  const softwarePolicy = async (symbol: string, ownedBy: 'org' | 'partner', level: Level, targetId: string) => {
    const [sp] = await db.insert(softwarePolicies)
      .values({ ...owner(ownedBy), name: `snapshot-${symbol}`, mode: 'audit', rules: { software: [] } })
      .returning({ id: softwarePolicies.id });
    name(sp!.id, symbol);
    const [policy] = await db.insert(configurationPolicies)
      .values({ ...owner(ownedBy), name: `snapshot-cp-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, `cp:${symbol}`);
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'software_policy', featurePolicyId: sp!.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
    return sp!.id;
  };
  const softwarePolicyIds = [
    await softwarePolicy('swOrgA', 'org', 'organization', orgA),
    await softwarePolicy('swHost', 'org', 'device_group', groups.gHost),
    await softwarePolicy('swRefHost', 'org', 'device_group', groups.gRefHost),
    await softwarePolicy('swSite', 'org', 'device_group', groups.gSite),
    await softwarePolicy('swStatic', 'org', 'device_group', groups.gStatic),
    await softwarePolicy('swPgHost', 'partner', 'device_group', pg.pgHost),
  ];

  // Config-policy maintenance windows (execution-gated: they suppress alerting).
  const maintenancePolicy = async (symbol: string, level: Level, targetId: string) => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: orgA, name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'maintenance' })
      .returning({ id: configPolicyFeatureLinks.id });
    const [settings] = await db.insert(configPolicyMaintenanceSettings)
      .values({ featureLinkId: link!.id, recurrence: 'daily', durationHours: 2 })
      .returning({ id: configPolicyMaintenanceSettings.id });
    name(settings!.id, symbol);
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
  };
  await maintenancePolicy('maintOrgA', 'organization', orgA);
  await maintenancePolicy('maintHost', 'device_group', groups.gHost);
  await maintenancePolicy('maintSite', 'device_group', groups.gSite);

  // #13950: the remaining readers. Heartbeat-delivered execution-gated features
  // (PAM, helper) on the organization and the reviewed group; a monitor that
  // runs a script and one that only detects, attached on the organization, the
  // ordinary site group and the reviewed group; a compliance row with an
  // unauthorized title on every device under every software policy.
  const [monScript] = await db.insert(monitorDefinitions).values({
    orgId: orgA, name: 'snapshot-monScript', kind: 'script', severity: 'medium',
    condition: { scriptId: randomUUID(), intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true },
  }).returning({ id: monitorDefinitions.id });
  const [monDetect] = await db.insert(monitorDefinitions).values({
    orgId: orgA, name: 'snapshot-monDetect', kind: 'cpu', severity: 'medium', condition: { threshold: 90, durationMinutes: 5 },
  }).returning({ id: monitorDefinitions.id });
  const monitors = { script: monScript!.id, detect: monDetect!.id };
  const remainingPolicy = async (symbol: string, level: Level, targetId: string, gated: boolean | null) => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: orgA, name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, symbol);
    if (gated !== null) {
      await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'pam', inlineSettings: { uacInterceptionEnabled: gated } });
      await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'helper', inlineSettings: { enabled: gated } });
    }
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'monitors' })
      .returning({ id: configPolicyFeatureLinks.id });
    for (const monitorId of Object.values(monitors)) await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
  };
  await remainingPolicy('remOrgA', 'organization', orgA, false);
  await remainingPolicy('remSite', 'device_group', groups.gSite, null);
  await remainingPolicy('remHost', 'device_group', groups.gHost, true);
  for (const softwarePolicyId of softwarePolicyIds) {
    for (const deviceId of Object.values(d)) {
      await db.insert(softwareComplianceStatus).values({
        deviceId, policyId: softwarePolicyId, status: 'violation', lastChecked: new Date(),
        violations: [{ type: 'unauthorized', severity: 'medium', detectedAt: new Date().toISOString(), software: { name: 'Snapshot Tool', version: '1' } }],
      });
    }
  }

  // #14050: peripheral rules on the organization, the partner, ordinary, reviewed and
  // referencing groups, and a peripheral_control link through the reviewed group; alert
  // rules on every org group and on the organization, with one standalone automation
  // started by their alerts.
  const peripheral = async (symbol: string, ownedBy: 'org' | 'partner', deviceClass: 'storage' | 'all_usb' | 'bluetooth' | 'thunderbolt',
    action: 'block' | 'allow', target: { type: 'organization' } | { type: 'group'; groupId: string }) => {
    const [row] = await db.insert(peripheralPolicies).values({
      ...owner(ownedBy), name: `snapshot-${symbol}`, deviceClass, action, targetType: target.type,
      targetIds: target.type === 'group' ? { groupIds: [target.groupId] } : {}, exceptions: [],
    }).returning({ id: peripheralPolicies.id });
    return name(row!.id, symbol);
  };
  await peripheral('periphOrgStorageBlock', 'org', 'storage', 'block', { type: 'organization' });
  await peripheral('periphPartnerStorageBlock', 'partner', 'storage', 'block', { type: 'organization' });
  await peripheral('periphHostStorageAllow', 'org', 'storage', 'allow', { type: 'group', groupId: groups.gHost });
  await peripheral('periphPgHostStorageAllow', 'partner', 'storage', 'allow', { type: 'group', groupId: pg.pgHost });
  await peripheral('periphOrgBtBlock', 'org', 'bluetooth', 'block', { type: 'organization' });
  await peripheral('periphRefHostBtAllow', 'org', 'bluetooth', 'allow', { type: 'group', groupId: groups.gRefHost });
  await peripheral('periphOrgTbBlock', 'org', 'thunderbolt', 'block', { type: 'organization' });
  await peripheral('periphStaticTbAllow', 'org', 'thunderbolt', 'allow', { type: 'group', groupId: groups.gStatic });
  await peripheral('periphSiteTbBlock', 'org', 'thunderbolt', 'block', { type: 'group', groupId: groups.gSite });
  const linkedUsbBlock = await peripheral('periphLinkedUsbBlock', 'org', 'all_usb', 'block', { type: 'organization' });
  const linkedUsbAllow = await peripheral('periphLinkedUsbAllow', 'org', 'all_usb', 'allow', { type: 'organization' });
  for (const [symbol, level, targetId, peripheralPolicyId] of [
    ['periphLinkOrgA', 'organization', orgA, linkedUsbBlock],
    ['periphLinkHost', 'device_group', groups.gHost, linkedUsbAllow],
  ] as const) {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: orgA, name: `snapshot-${symbol}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    name(policy!.id, symbol);
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'peripheral_control', featurePolicyId: peripheralPolicyId });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: priority++ });
  }

  const [alertTemplate] = await db.insert(alertTemplates).values({
    orgId: orgA, name: 'snapshot-alert-template', conditions: {}, severity: 'high', titleTemplate: 'High', messageTemplate: 'High',
  }).returning({ id: alertTemplates.id });
  const alertRuleIds: Record<string, string> = {};
  for (const [symbol, targetType, targetId] of [
    ...Object.entries(groups).map(([groupSymbol, groupId]) => [`alertRule:${groupSymbol}`, 'group', groupId] as const),
    ['alertRule:orgA', 'org', orgA] as const,
  ]) {
    const [rule] = await db.insert(alertRules).values({ orgId: orgA, templateId: alertTemplate!.id, name: `snapshot-${symbol}`, targetType, targetId })
      .returning({ id: alertRules.id });
    alertRuleIds[symbol] = name(rule!.id, symbol);
  }
  const [alertAutomation] = await db.insert(automations).values({
    orgId: orgA, name: 'snapshot-alert-automation', enabled: true, trigger: { type: 'event', eventType: 'alert.triggered' },
    conditions: {}, actions: [{ type: 'execute_command', command: 'snapshot' }], onFailure: 'stop',
  }).returning({ id: automations.id });

  return {
    partner, orgA, orgB, devices: d, groups, orgGroupIds, pg, everyGroup, automationPolicies, rings, softwarePolicyIds, monitors,
    admissionCount: admissions.length, alertRuleIds, alertAutomationId: alertAutomation!.id,
  };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});
const partnerContext = (partnerId: string, orgIds: string[]): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], currentPartnerId: partnerId, userId: null,
});
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

type ScriptRun = Awaited<ReturnType<typeof resolveScriptRunTargets>>;
const scriptRunAnswer = (run: ScriptRun) => sym(run.ok
  ? {
    ok: true,
    deviceIds: set(run.deviceIds),
    groups: run.resolvedGroups.map((group) => ({ group: group.id, memberCount: group.memberCount, refused: group.refused })),
    warnings: sortedStrings(run.warnings),
  }
  : {
    ok: false,
    code: run.code,
    groups: (run.resolvedGroups ?? []).map((group) => ({ group: group.id, memberCount: group.memberCount, refused: group.refused })),
    warnings: sortedStrings(run.warnings),
  });

/** The schedule path: the devices one scheduled slot of the policy's automation runs on. */
async function scheduledSlot(policy: Seeded['automationPolicies'][number]) {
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
  const result = await asSystem(() => processAtScanTime(__testOnly.processTriggerConfigPolicySchedule, data)) as
    { devicesQueued?: number; skipped?: string };
  const runIds = queueAdds.filter((add) => add.name === 'execute-config-policy-run').map((add) => String(add.data.runId));
  const runs = runIds.length === 0 ? [] : await getTestDb().select({ targetDeviceIds: automationRuns.targetDeviceIds }).from(automationRuns)
    .where(sql`${automationRuns.id} = ANY(${`{${runIds.join(',')}}`}::uuid[])`);
  return {
    devicesQueued: result.devicesQueued ?? 0,
    skipped: result.skipped ?? null,
    deviceIds: set(runs.flatMap((run) => (run.targetDeviceIds ?? []) as string[])),
  };
}

/** Every execution caller's answer for every seeded group, symbolic. */
async function answerEverything(f: Seeded): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const deviceIds = Object.values(f.devices);
  const orgADevices = deviceIds.filter((id) => !['pos-b1', 'office-b2'].includes(sym(id) as string));

  // G1g: the automation worker's group assignment (schedule path), org-owned and partner-owned policy.
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    out[`G1g.assignment.orgPolicy:${symbol}`] = set(await asSystem(() => resolveDeviceIdsForAssignment('device_group', groupId, f.orgA, null)));
    out[`G1g.assignment.partnerPolicy:${symbol}`] = set(await asSystem(() => resolveDeviceIdsForAssignment('device_group', groupId, null, f.partner)));
  }
  // G1g: config-policy assignment expansion, every mode, both owners.
  const modes = {
    exclude: { refusedGroups: 'exclude', auditAction: 'snapshot.exclude' },
    resolveAudited: { refusedGroups: 'resolve', auditAction: 'snapshot.resolve' },
    resolveSilent: { refusedGroups: 'resolve', auditAction: null },
  } as const;
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    for (const [mode, options] of Object.entries(modes)) {
      for (const [scopeName, scope] of [['orgPolicy', { policyOrgId: f.orgA, policyPartnerId: null }], ['partnerPolicy', { policyOrgId: null, policyPartnerId: f.partner }]] as const) {
        const expanded = await asSystem(() => resolveAssignmentDevices(
          { level: 'device_group', targetId: groupId, roleFilter: null, osFilter: null }, scope, options,
        ));
        out[`G1g.expand.${mode}.${scopeName}:${symbol}`] = { deviceIds: set(expanded.deviceIds), refused: refusals(expanded.refusedGroups) };
      }
    }
  }
  // G1g through the update-ring count (exclude mode over each ring's assignments).
  for (const ringId of f.rings) {
    const ring = await asSystem(() => resolveRingDeviceIdsWithWarnings(ringId));
    out[`G1g.ring:${sym(ringId)}`] = { deviceIds: set(ring.deviceIds), warnings: sortedStrings(ring.warnings) };
  }

  // G1 config-policy winners: the schedule path per policy, the event path's winner per device.
  for (const policy of f.automationPolicies) {
    out[`G1.schedule:${policy.symbol}`] = await scheduledSlot(policy);
  }
  for (const deviceId of deviceIds) {
    const winner = await asSystem(() => resolveAutomationAssignmentForDevice(deviceId));
    out[`G1.event:${sym(deviceId)}`] = winner ? sym(winner.configPolicyId) : null;
  }

  // G3: deployment targets (groups), each group alone, the org groups together, and per device.
  const deployCtx = orgContext(f.orgA);
  const deploy = (targetConfig: unknown, onlyDeviceId?: string) => withDbAccessContext(deployCtx, () => resolveDeploymentTargetsWithWarnings({
    orgId: f.orgA, targetConfig: targetConfig as never, ...(onlyDeviceId === undefined ? {} : { onlyDeviceId }),
  }));
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    const r = await deploy({ type: 'groups', groupIds: [groupId] });
    out[`G3.deploy:${symbol}`] = { deviceIds: set(r.deviceIds), warnings: sortedStrings(r.warnings), refused: refusals(r.refusedGroups) };
  }
  {
    const r = await deploy({ type: 'groups', groupIds: f.orgGroupIds });
    out['G3.deploy:allOrgGroups'] = { deviceIds: set(r.deviceIds), warnings: sortedStrings(r.warnings), refused: refusals(r.refusedGroups) };
  }
  for (const [symbol, groupId] of Object.entries(f.groups)) {
    const perDevice: Record<string, string[]> = {};
    for (const deviceId of orgADevices) {
      perDevice[sym(deviceId) as string] = set((await deploy({ type: 'groups', groupIds: [groupId] }, deviceId)).deviceIds);
    }
    out[`G3.deploy.onlyDevice:${symbol}`] = perDevice;
  }
  for (const symbol of ['gSite', 'gHost', 'gRefSite'] as const) {
    const r = await deploy({ type: 'filter', filter: all(cond('groupId', 'equals', f.groups[symbol])) });
    out[`G3.deploy.filter:${symbol}`] = { deviceIds: set(r.deviceIds), warnings: sortedStrings(r.warnings) };
  }

  // G3: script runs. Organization caller: each org group, all of them, and a partner group (refused).
  const orgCaller = { auth: { canAccessOrg: (id: string) => id === f.orgA }, permissions: undefined };
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    out[`G3.script.org:${symbol}`] = scriptRunAnswer(await withDbAccessContext(deployCtx, () => resolveScriptRunTargets({
      ...orgCaller, target: { type: 'groups', groupIds: [groupId] },
    })));
  }
  out['G3.script.org:allOrgGroups'] = scriptRunAnswer(await withDbAccessContext(deployCtx, () => resolveScriptRunTargets({
    ...orgCaller, target: { type: 'groups', groupIds: f.orgGroupIds },
  })));
  // Partner caller with access to every organization: partner groups, alone and mixed with org groups.
  const partnerCaller = {
    auth: { canAccessOrg: (id: string) => id === f.orgA || id === f.orgB },
    permissions: undefined,
    partnerGroups: { kind: 'allowed' as const, partnerId: f.partner },
  };
  const partnerTargets: Record<string, string[]> = {
    pgOs: [f.pg.pgOs],
    pgHost: [f.pg.pgHost],
    bothPartnerGroups: [f.pg.pgOs, f.pg.pgHost],
    mixed: [f.pg.pgOs, f.pg.pgHost, f.groups.gStatic, f.groups.gHost, f.groups.gSite],
  };
  for (const [label, groupIds] of Object.entries(partnerTargets)) {
    out[`G3.script.partner:${label}`] = scriptRunAnswer(await withDbAccessContext(partnerContext(f.partner, [f.orgA, f.orgB]), () =>
      resolveScriptRunTargets({ ...partnerCaller, target: { type: 'groups', groupIds } })));
  }

  // G3: automation runtime groups targets: partner-wide automation (partner groups), org automation (org groups).
  const automationAnswer = (r: Awaited<ReturnType<typeof resolveAutomationTargetsDetailed>>) =>
    ({ deviceIds: set(r.deviceIds), warnings: sortedStrings(r.warnings), problems: sortedStrings(r.problems) });
  const partnerAutomation = (groupIds: string[]) => ({ orgId: null, partnerId: f.partner, conditions: { type: 'groups', groupIds }, trigger: { type: 'manual' } }) as never;
  const orgAutomation = (groupIds: string[]) => ({ orgId: f.orgA, partnerId: null, conditions: { type: 'groups', groupIds }, trigger: { type: 'manual' } }) as never;
  for (const [label, groupIds] of Object.entries({ ...partnerTargets, orgGroup: [f.groups.gStatic] })) {
    out[`G3.automation.partnerWide:${label}`] = automationAnswer(await asSystem(() => resolveAutomationTargetsDetailed(partnerAutomation(groupIds))));
    const perDevice: Record<string, unknown> = {};
    for (const deviceId of [f.devices.posA1, f.devices.posA2, f.devices.posB1, f.devices.officeB2]) {
      const orgId = deviceId === f.devices.posB1 || deviceId === f.devices.officeB2 ? f.orgB : f.orgA;
      perDevice[sym(deviceId) as string] = automationAnswer(await asSystem(() =>
        resolveAutomationTargetsDetailed(partnerAutomation(groupIds), { onlyDevice: { deviceId, orgId } })));
    }
    out[`G3.automation.partnerWide.onlyDevice:${label}`] = perDevice;
  }
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    out[`G3.automation.org:${symbol}`] = automationAnswer(await asSystem(() => resolveAutomationTargetsDetailed(orgAutomation([groupId]))));
  }

  // G5: the flows gate at save, and the fleet filter at run.
  const allGroupIds = Object.values(f.everyGroup);
  const verdicts = await withDbAccessContext(deployCtx, () => withOwnedDeviceGroupReads(
    f.orgA, GROUP_CHECK_DOCUMENT_BUDGET_MS, (reads) => judgeFleetFilterGroups(f.orgA, allGroupIds, reads),
  ));
  out['G5.save'] = Object.fromEntries(Object.entries(f.everyGroup)
    .map(([symbol, groupId]) => [symbol, verdicts.get(groupId.toLowerCase())?.verdict ?? 'none']));
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    const r = await runOutsideDbContext(() => resolveFleetFilterOnce({ orgId: f.orgA, partnerId: f.partner }, { groupId } as never, 500, { orgId: f.orgA, partnerId: f.partner }));
    out[`G5.run:${symbol}`] = { count: r.count, deviceIds: set(r.deviceIds), problems: sortedStrings(r.problems) };
  }

  // Protective reads: stored members whatever the verdict.
  for (const [symbol, groupId] of Object.entries(f.everyGroup)) {
    out[`protective.assignmentDeviceIds:${symbol}`] = set(await asSystem(() => resolveAssignmentDeviceIdsForProtection('device_group', groupId)));
  }
  const patchWinners = await asSystem(() => resolvePatchPolicyWinnersForDevices(deviceIds));
  out['protective.patchWinners'] = Object.fromEntries(deviceIds.map((id) => {
    const winner = patchWinners.get(id);
    return [sym(id), winner ? sym({ policy: winner.configPolicyId, ring: winner.featurePolicyId, level: winner.assignmentLevel }) : null];
  }).sort(([a], [b]) => String(a).localeCompare(String(b))));
  const backups = await asSystem(() => resolveAllBackupAssignedDevices(f.orgA));
  out['protective.backupAssigned'] = Object.fromEntries(backups
    .map((row) => [sym(row.deviceId) as string, sym({ link: row.featureLinkId, config: row.configId })] as const)
    .sort(([a], [b]) => a.localeCompare(b)));

  // Execution-gated config-policy features: software policy device sets and winners, maintenance winners.
  for (const softwarePolicyId of f.softwarePolicyIds) {
    const coverage = await asSystem(() => resolveSoftwarePolicyCoverage(softwarePolicyId));
    out[`gated.softwareCoverage:${sym(softwarePolicyId)}`] = {
      candidates: set(coverage.candidateDeviceIds), appliesTo: set(coverage.appliesToDeviceIds),
    };
  }
  const softwareWinners: Record<string, unknown> = {};
  const maintenanceWinners: Record<string, unknown> = {};
  for (const deviceId of [...deviceIds].sort((a, b) => String(sym(a)).localeCompare(String(sym(b))))) {
    const software = await asSystem(() => resolveSoftwarePolicyWinnerForDevice(deviceId));
    softwareWinners[sym(deviceId) as string] = software ? sym({ policy: software.featurePolicyId, level: software.assignmentLevel }) : null;
    const maintenance = await asSystem(() => resolveMaintenanceConfigForDevice(deviceId));
    maintenanceWinners[sym(deviceId) as string] = maintenance ? sym(maintenance.id) : null;
  }
  out['gated.softwareWinners'] = softwareWinners;
  out['gated.maintenanceWinners'] = maintenanceWinners;
  Object.assign(out, await answerRemainingReaders(f, orgADevices));
  Object.assign(out, await answerPeripheralAndAlertAutomations(f, deviceIds, orgADevices));
  return out;
}

/**
 * #14050: each device's peripheral rule per class; per alert rule, the devices
 * detection raises its alert for (stored members, unchanged) and those a
 * standalone automation started by that alert acts on.
 */
async function answerPeripheralAndAlertAutomations(f: Seeded, deviceIds: string[], orgADevices: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const bySymbol = (ids: string[]) => [...ids].sort((a, b) => String(sym(a)).localeCompare(String(sym(b))));
  const peripheral: Record<string, unknown> = {};
  for (const deviceId of bySymbol(deviceIds)) {
    const resolved = await loadAndResolveEffectivePeripheralPolicySet(deviceId);
    peripheral[sym(deviceId) as string] = Object.fromEntries(['all_usb', 'bluetooth', 'storage', 'thunderbolt']
      .map((c) => [c, sym(resolved?.effectivePolicies.find((p) => p.effectiveClass === c)?.policyId ?? null)]));
  }
  out['A3d.peripheral'] = peripheral;

  // Alerts only where detection raises them: the devices whose applicable rules include the rule.
  const detects = new Map<string, Set<string>>();
  for (const deviceId of orgADevices) {
    detects.set(deviceId, new Set((await asSystem(() => getApplicableRules(deviceId))).map((applicable) => applicable.rule.id)));
  }
  for (const [symbol, ruleId] of Object.entries(f.alertRuleIds)) {
    const detected = bySymbol(orgADevices).filter((deviceId) => detects.get(deviceId)!.has(ruleId));
    out[`A3d.alertDetection:${symbol.slice('alertRule:'.length)}`] = set(detected);
    const acting: string[] = [];
    for (const deviceId of detected) {
      const [alert] = await getTestDb().insert(alerts).values({
        ruleId, deviceId, orgId: f.orgA, severity: 'high', title: 'High', message: 'High', status: 'active',
      }).returning({ id: alerts.id });
      const result = await runOutsideDbContext(() => __testOnly.processTriggerEvent({
        type: 'trigger-event', automationId: f.alertAutomationId, eventType: 'alert.triggered', eventId: randomUUID(),
        eventOrgId: f.orgA, eventTimestamp: new Date().toISOString(), eventPayload: { deviceId, alertId: alert!.id, severity: 'high' },
      })) as { runId?: string };
      if (result.runId) acting.push(deviceId);
    }
    out[`A3d.alertAutomation:${symbol.slice('alertRule:'.length)}`] = set(acting);
  }
  return out;
}

/** #13950: the remaining readers of a group's members, per group or per device. */
async function answerRemainingReaders(f: Seeded, orgADevices: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const inOrg = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withDbAccessContext(orgContext(f.orgA), fn));
  const byDevice = async (fn: (deviceId: string) => Promise<unknown>) => {
    const answers: Record<string, unknown> = {};
    for (const deviceId of [...orgADevices].sort((a, b) => String(sym(a)).localeCompare(String(sym(b))))) {
      answers[sym(deviceId) as string] = await fn(deviceId);
    }
    return answers;
  };
  const orgGroups = Object.entries(f.groups);

  // Endpoint messages sent to each org group.
  const messageAuth = { scope: 'organization' as const, orgId: f.orgA, accessibleOrgIds: [f.orgA], canAccessOrg: (id: string) => id === f.orgA };
  for (const [symbol, groupId] of orgGroups) {
    const r = await inOrg(() => resolveTargetsDetailed(messageAuth, { deviceGroupIds: [groupId] }));
    out[`A3c.messages:${symbol}`] = set(r.groups.flatMap((g) => g.deviceIds));
  }
  // An AI agent scoped to each org group: the devices a run may act on.
  for (const [symbol, groupId] of orgGroups) {
    out[`A3c.agentScope:${symbol}`] = set((await Promise.all(orgADevices.map(async (id) =>
      ((await agentRunMatchesResourceScope({ deviceGroupIds: [groupId] } as never, f.orgA, id)) ? [id] : [])))).flat());
  }
  // Heartbeat PAM and helper: from the beat's policy set and without one.
  const beatOpts = (deviceId: string) => inOrg(async () => {
    const hierarchy = await loadDeviceHierarchy(deviceId);
    return hierarchy ? withPolicySet(await loadDevicePolicySet(hierarchy), hierarchy) : undefined;
  });
  out['A3c.heartbeat.pam.set'] = await byDevice(async (id) => {
    const opts = await beatOpts(id);
    return (await inOrg(() => buildPamConfigUpdate(id, { ...opts, orgId: f.orgA, skipCacheWrite: true }))).uacInterceptionEnabled;
  });
  out['A3c.heartbeat.pam.read'] = await byDevice(async (id) =>
    (await inOrg(() => buildPamConfigUpdate(id, { orgId: f.orgA, skipCacheWrite: true }))).uacInterceptionEnabled);
  out['A3c.heartbeat.helper.set'] = await byDevice(async (id) => {
    const opts = await beatOpts(id);
    return (await inOrg(() => resolveDeviceHelperSettings(id, opts)))?.enabled ?? null;
  });
  out['A3c.heartbeat.helper.read'] = await byDevice(async (id) => (await inOrg(() => resolveDeviceHelperSettings(id)))?.enabled ?? null);
  // Monitors: the policy each device's monitor comes from.
  for (const [label, monitorId] of Object.entries(f.monitors)) {
    out[`A3c.monitors.${label}`] = await byDevice(async (id) => {
      const resolution = await asSystem(() => resolveMonitorsForDevice(id));
      if (resolution.kind !== 'resolved') return 'missing';
      const monitor = resolution.monitors.find((m) => m.monitorId === monitorId);
      return monitor ? sym(monitor.sourcePolicyId) : null;
    });
  }
  // The software policy remediate preview (the manual remediation selection).
  for (const softwarePolicyId of f.softwarePolicyIds) {
    const preview = await asSystem(() => queryRemediationPreview({ policyId: softwarePolicyId, orgCondition: undefined, siteAllowedDeviceIds: null }));
    out[`A3c.remediation:${sym(softwarePolicyId)}`] = set(preview.deviceIds);
  }
  return out;
}

// Recorded on the code before the callers read through the shared reader (c06c39cf00).
const FIXTURE: Record<string, unknown> = {
  "G1g.assignment.orgPolicy:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "G1g.assignment.partnerPolicy:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "G1g.assignment.orgPolicy:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "G1g.assignment.partnerPolicy:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "G1g.assignment.orgPolicy:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "G1g.assignment.partnerPolicy:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "G1g.assignment.orgPolicy:gOs": [
    "office-a3"
  ],
  "G1g.assignment.partnerPolicy:gOs": [
    "office-a3"
  ],
  "G1g.assignment.orgPolicy:gHost": [],
  "G1g.assignment.partnerPolicy:gHost": [],
  "G1g.assignment.orgPolicy:gRefHost": [],
  "G1g.assignment.partnerPolicy:gRefHost": [],
  "G1g.assignment.orgPolicy:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "G1g.assignment.partnerPolicy:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "G1g.assignment.orgPolicy:pgOs": [
    "pos-a1"
  ],
  "G1g.assignment.partnerPolicy:pgOs": [
    "pos-a1",
    "pos-b1"
  ],
  "G1g.assignment.orgPolicy:pgHost": [],
  "G1g.assignment.partnerPolicy:pgHost": [],
  "G1g.expand.exclude.orgPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.exclude.partnerPolicy:gHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.orgPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.partnerPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveSilent.orgPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gRefHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.exclude.partnerPolicy:gRefHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.orgPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": [
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.partnerPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": [
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveSilent.orgPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:pgOs": {
    "deviceIds": [
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:pgOs": {
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:pgOs": {
    "deviceIds": [
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:pgOs": {
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:pgOs": {
    "deviceIds": [
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:pgOs": {
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:pgHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "pgHost",
        "reason": "refused_fields",
        "cause": "pgHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.exclude.partnerPolicy:pgHost": {
    "deviceIds": [],
    "refused": [
      {
        "group": "pgHost",
        "reason": "refused_fields",
        "cause": "pgHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.orgPolicy:pgHost": {
    "deviceIds": [
      "pos-a2"
    ],
    "refused": [
      {
        "group": "pgHost",
        "reason": "refused_fields",
        "cause": "pgHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveAudited.partnerPolicy:pgHost": {
    "deviceIds": [
      "pos-a2",
      "pos-b1"
    ],
    "refused": [
      {
        "group": "pgHost",
        "reason": "refused_fields",
        "cause": "pgHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G1g.expand.resolveSilent.orgPolicy:pgHost": {
    "deviceIds": [
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:pgHost": {
    "deviceIds": [
      "pos-a2",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.ring:ring:patchOrgA": {
    "deviceIds": [],
    "warnings": []
  },
  "G1g.ring:ring:patchHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G1g.ring:ring:patchRefHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G1g.ring:ring:patchSite": {
    "deviceIds": [
      "office-a3",
      "retired-a6"
    ],
    "warnings": []
  },
  "G1g.ring:ring:patchStatic": {
    "deviceIds": [],
    "warnings": []
  },
  "G1.schedule:autoPartner": {
    "devicesQueued": 1,
    "skipped": null,
    "deviceIds": [
      "office-b2"
    ]
  },
  "G1.schedule:autoOrgA": {
    "devicesQueued": 0,
    "skipped": "no_winning_devices",
    "deviceIds": []
  },
  "G1.schedule:autoSiteA1": {
    "devicesQueued": 2,
    "skipped": null,
    "deviceIds": [
      "office-a5",
      "pos-a2"
    ]
  },
  "G1.schedule:autoStatic": {
    "devicesQueued": 3,
    "skipped": null,
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ]
  },
  "G1.schedule:autoSite": {
    "devicesQueued": 1,
    "skipped": null,
    "deviceIds": [
      "kiosk-a4"
    ]
  },
  "G1.schedule:autoHost": {
    "devicesQueued": 0,
    "skipped": "no_target_devices",
    "deviceIds": []
  },
  "G1.schedule:autoRefHost": {
    "devicesQueued": 0,
    "skipped": "no_target_devices",
    "deviceIds": []
  },
  "G1.schedule:autoRefSite": {
    "devicesQueued": 0,
    "skipped": "no_winning_devices",
    "deviceIds": []
  },
  "G1.schedule:autoPgOs": {
    "devicesQueued": 1,
    "skipped": null,
    "deviceIds": [
      "pos-b1"
    ]
  },
  "G1.schedule:autoPgHost": {
    "devicesQueued": 0,
    "skipped": "no_target_devices",
    "deviceIds": []
  },
  "G1.event:pos-a1": "autoStatic",
  "G1.event:pos-a2": "autoSiteA1",
  "G1.event:office-a3": "autoStatic",
  "G1.event:kiosk-a4": "autoSite",
  "G1.event:office-a5": "autoSiteA1",
  "G1.event:retired-a6": "autoStatic",
  "G1.event:pos-b1": "autoPgOs",
  "G1.event:office-b2": "autoPartner",
  "G3.deploy:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G3.deploy:gRefHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "refused": [
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G3.deploy:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:pgOs": {
    "deviceIds": [],
    "warnings": [
      "Partner-wide device groups cannot be used as a target here (pgOs)"
    ],
    "refused": []
  },
  "G3.deploy:pgHost": {
    "deviceIds": [],
    "warnings": [
      "Partner-wide device groups cannot be used as a target here (pgHost)"
    ],
    "refused": []
  },
  "G3.deploy:allOrgGroups": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "retired-a6"
    ],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only.",
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "refused": [
      {
        "group": "gHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      },
      {
        "group": "gRefHost",
        "reason": "refused_fields",
        "cause": "gHost",
        "fields": [
          "hostname"
        ]
      }
    ]
  },
  "G3.deploy.onlyDevice:gStatic": {
    "pos-a1": [
      "pos-a1"
    ],
    "pos-a2": [],
    "office-a3": [
      "office-a3"
    ],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": [
      "retired-a6"
    ]
  },
  "G3.deploy.onlyDevice:gStaticSite": {
    "pos-a1": [
      "pos-a1"
    ],
    "pos-a2": [],
    "office-a3": [],
    "kiosk-a4": [],
    "office-a5": [
      "office-a5"
    ],
    "retired-a6": []
  },
  "G3.deploy.onlyDevice:gSite": {
    "pos-a1": [],
    "pos-a2": [],
    "office-a3": [
      "office-a3"
    ],
    "kiosk-a4": [
      "kiosk-a4"
    ],
    "office-a5": [],
    "retired-a6": [
      "retired-a6"
    ]
  },
  "G3.deploy.onlyDevice:gOs": {
    "pos-a1": [],
    "pos-a2": [],
    "office-a3": [
      "office-a3"
    ],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": []
  },
  "G3.deploy.onlyDevice:gHost": {
    "pos-a1": [],
    "pos-a2": [],
    "office-a3": [],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": []
  },
  "G3.deploy.onlyDevice:gRefHost": {
    "pos-a1": [],
    "pos-a2": [],
    "office-a3": [],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": []
  },
  "G3.deploy.onlyDevice:gRefSite": {
    "pos-a1": [],
    "pos-a2": [],
    "office-a3": [
      "office-a3"
    ],
    "kiosk-a4": [
      "kiosk-a4"
    ],
    "office-a5": [],
    "retired-a6": [
      "retired-a6"
    ]
  },
  "G3.deploy.filter:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": []
  },
  "G3.deploy.filter:gHost": {
    "deviceIds": [],
    "warnings": [
      "This inline filter target was refused because device group gHost, which it references, was refused: its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.deploy.filter:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": []
  },
  "G3.script.org:gStatic": {
    "ok": true,
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "gStatic",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gStaticSite": {
    "ok": true,
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "groups": [
      {
        "group": "gStaticSite",
        "memberCount": 2,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gSite": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "gSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gOs": {
    "ok": true,
    "deviceIds": [
      "office-a3"
    ],
    "groups": [
      {
        "group": "gOs",
        "memberCount": 1,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gHost": {
    "ok": false,
    "code": "NO_TARGETS",
    "groups": [
      {
        "group": "gHost",
        "memberCount": 0,
        "refused": true
      }
    ],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.script.org:gRefHost": {
    "ok": false,
    "code": "NO_TARGETS",
    "groups": [
      {
        "group": "gRefHost",
        "memberCount": 0,
        "refused": true
      }
    ],
    "warnings": [
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.script.org:gRefSite": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "gRefSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:pgOs": {
    "ok": false,
    "code": "PARTNER_GROUP_TARGET_UNSUPPORTED",
    "groups": [],
    "warnings": []
  },
  "G3.script.org:pgHost": {
    "ok": false,
    "code": "PARTNER_GROUP_TARGET_UNSUPPORTED",
    "groups": [],
    "warnings": []
  },
  "G3.script.org:allOrgGroups": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "gStatic",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gStaticSite",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "gSite",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gOs",
        "memberCount": 1,
        "refused": false
      },
      {
        "group": "gHost",
        "memberCount": 0,
        "refused": true
      },
      {
        "group": "gRefHost",
        "memberCount": 0,
        "refused": true
      },
      {
        "group": "gRefSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only.",
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.script.partner:pgOs": {
    "ok": true,
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "groups": [
      {
        "group": "pgOs",
        "memberCount": 2,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.partner:pgHost": {
    "ok": false,
    "code": "NO_TARGETS",
    "groups": [
      {
        "group": "pgHost",
        "memberCount": 0,
        "refused": true
      }
    ],
    "warnings": [
      "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.script.partner:bothPartnerGroups": {
    "ok": true,
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "groups": [
      {
        "group": "pgOs",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "pgHost",
        "memberCount": 0,
        "refused": true
      }
    ],
    "warnings": [
      "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.script.partner:mixed": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "pos-a1",
      "pos-b1",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "pgOs",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "pgHost",
        "memberCount": 0,
        "refused": true
      },
      {
        "group": "gStatic",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gHost",
        "memberCount": 0,
        "refused": true
      },
      {
        "group": "gSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only.",
      "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ]
  },
  "G3.automation.partnerWide:pgOs": {
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.partnerWide.onlyDevice:pgOs": {
    "pos-a1": {
      "deviceIds": [
        "pos-a1"
      ],
      "warnings": [],
      "problems": []
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [],
      "problems": []
    },
    "pos-b1": {
      "deviceIds": [
        "pos-b1"
      ],
      "warnings": [],
      "problems": []
    },
    "office-b2": {
      "deviceIds": [],
      "warnings": [],
      "problems": []
    }
  },
  "G3.automation.partnerWide:pgHost": {
    "deviceIds": [],
    "warnings": [
      "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "problems": [
      "Every target device group was refused as an execution target; nothing was run"
    ]
  },
  "G3.automation.partnerWide.onlyDevice:pgHost": {
    "pos-a1": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": [
        "Every target device group was refused as an execution target; nothing was run"
      ]
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": [
        "Every target device group was refused as an execution target; nothing was run"
      ]
    },
    "pos-b1": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": [
        "Every target device group was refused as an execution target; nothing was run"
      ]
    },
    "office-b2": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": [
        "Every target device group was refused as an execution target; nothing was run"
      ]
    }
  },
  "G3.automation.partnerWide:bothPartnerGroups": {
    "deviceIds": [
      "pos-a1",
      "pos-b1"
    ],
    "warnings": [
      "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "problems": []
  },
  "G3.automation.partnerWide.onlyDevice:bothPartnerGroups": {
    "pos-a1": {
      "deviceIds": [
        "pos-a1"
      ],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": []
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": []
    },
    "pos-b1": {
      "deviceIds": [
        "pos-b1"
      ],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": []
    },
    "office-b2": {
      "deviceIds": [],
      "warnings": [
        "Device group pgHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
      ],
      "problems": []
    }
  },
  "G3.automation.partnerWide:mixed": {
    "deviceIds": [],
    "warnings": [],
    "problems": [
      "Target device group(s) gStatic, gHost, gSite no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
    ]
  },
  "G3.automation.partnerWide.onlyDevice:mixed": {
    "pos-a1": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic, gHost, gSite no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic, gHost, gSite no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "pos-b1": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic, gHost, gSite no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "office-b2": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic, gHost, gSite no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    }
  },
  "G3.automation.partnerWide:orgGroup": {
    "deviceIds": [],
    "warnings": [],
    "problems": [
      "Target device group(s) gStatic no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
    ]
  },
  "G3.automation.partnerWide.onlyDevice:orgGroup": {
    "pos-a1": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "pos-b1": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    },
    "office-b2": {
      "deviceIds": [],
      "warnings": [],
      "problems": [
        "Target device group(s) gStatic no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations"
      ]
    }
  },
  "G3.automation.org:gStatic": {
    "deviceIds": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:gStaticSite": {
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:gSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:gOs": {
    "deviceIds": [
      "office-a3"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:gHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gHost was excluded from this execution target because its rules match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "problems": [
      "Every target device group was refused as an execution target; nothing was run"
    ]
  },
  "G3.automation.org:gRefHost": {
    "deviceIds": [],
    "warnings": [
      "Device group gRefHost was excluded from this execution target because the rules of device group gHost, which its rules reference, match on agent-reported field(s) (hostname) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only."
    ],
    "problems": [
      "Every target device group was refused as an execution target; nothing was run"
    ]
  },
  "G3.automation.org:gRefSite": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:pgOs": {
    "deviceIds": [],
    "warnings": [],
    "problems": [
      "Target device group(s) pgOs no longer exist or are not in this automation's organization"
    ]
  },
  "G3.automation.org:pgHost": {
    "deviceIds": [],
    "warnings": [],
    "problems": [
      "Target device group(s) pgHost no longer exist or are not in this automation's organization"
    ]
  },
  "G5.save": {
    "gStatic": "ok",
    "gStaticSite": "ok",
    "gSite": "ok",
    "gOs": "ok",
    "gHost": "refused",
    "gRefHost": "refused",
    "gRefSite": "ok",
    "pgOs": "missing",
    "pgHost": "missing"
  },
  "G5.run:gStatic": {
    "count": 2,
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "problems": []
  },
  "G5.run:gStaticSite": {
    "count": 2,
    "deviceIds": [
      "office-a5",
      "pos-a1"
    ],
    "problems": []
  },
  "G5.run:gSite": {
    "count": 2,
    "deviceIds": [
      "kiosk-a4",
      "office-a3"
    ],
    "problems": []
  },
  "G5.run:gOs": {
    "count": 1,
    "deviceIds": [
      "office-a3"
    ],
    "problems": []
  },
  "G5.run:gHost": {
    "count": 0,
    "deviceIds": [],
    "problems": [
      "The device group this filter names is defined by field(s) a device reports about itself, or by rules or members that cannot be checked; a script cannot be targeted by it."
    ]
  },
  "G5.run:gRefHost": {
    "count": 0,
    "deviceIds": [],
    "problems": [
      "The device group this filter names is defined by field(s) a device reports about itself, or by rules or members that cannot be checked; a script cannot be targeted by it."
    ]
  },
  "G5.run:gRefSite": {
    "count": 2,
    "deviceIds": [
      "kiosk-a4",
      "office-a3"
    ],
    "problems": []
  },
  "G5.run:pgOs": {
    "count": 0,
    "deviceIds": [],
    "problems": [
      "The device group this filter names is not available to this flow run."
    ]
  },
  "G5.run:pgHost": {
    "count": 0,
    "deviceIds": [],
    "problems": [
      "The device group this filter names is not available to this flow run."
    ]
  },
  "protective.assignmentDeviceIds:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "protective.assignmentDeviceIds:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "protective.assignmentDeviceIds:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "protective.assignmentDeviceIds:gOs": [
    "office-a3"
  ],
  "protective.assignmentDeviceIds:gHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "protective.assignmentDeviceIds:gRefHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "protective.assignmentDeviceIds:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "protective.assignmentDeviceIds:pgOs": [
    "pos-a1",
    "pos-b1"
  ],
  "protective.assignmentDeviceIds:pgHost": [
    "pos-a2",
    "pos-b1"
  ],
  "protective.patchWinners": {
    "kiosk-a4": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "office-a3": {
      "policy": "patchSite",
      "ring": "ring:patchSite",
      "level": "device_group"
    },
    "office-a5": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "office-b2": null,
    "pos-a1": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "pos-a2": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "pos-b1": null,
    "retired-a6": {
      "policy": "patchSite",
      "ring": "ring:patchSite",
      "level": "device_group"
    }
  },
  "protective.backupAssigned": {
    "kiosk-a4": {
      "link": "link:backupHost",
      "config": "backupConfig"
    },
    "office-a3": {
      "link": "link:backupSite",
      "config": "backupConfig"
    },
    "office-a5": {
      "link": "link:backupHost",
      "config": "backupConfig"
    },
    "pos-a1": {
      "link": "link:backupHost",
      "config": "backupConfig"
    },
    "pos-a2": {
      "link": "link:backupHost",
      "config": "backupConfig"
    }
  },
  // Execution-gated config-policy features, recorded on the code before they read execution groups (2d80bce269):
  // the software policy and maintenance resolvers read stored groups whatever the switch.
  "gated.maintenanceWinners": {
    "kiosk-a4": "maintHost",
    "office-a3": "maintSite",
    "office-a5": "maintHost",
    "office-b2": null,
    "pos-a1": "maintHost",
    "pos-a2": "maintHost",
    "pos-b1": null,
    "retired-a6": "maintSite"
  },
  "gated.softwareCoverage:swHost": {
    "candidates": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "appliesTo": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ]
  },
  "gated.softwareCoverage:swOrgA": {
    "candidates": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2",
      "retired-a6"
    ],
    "appliesTo": []
  },
  "gated.softwareCoverage:swPgHost": {
    "candidates": [
      "pos-a2",
      "pos-b1"
    ],
    "appliesTo": [
      "pos-b1"
    ]
  },
  "gated.softwareCoverage:swRefHost": {
    "candidates": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "appliesTo": []
  },
  "gated.softwareCoverage:swSite": {
    "candidates": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "appliesTo": [
      "office-a3",
      "retired-a6"
    ]
  },
  "gated.softwareCoverage:swStatic": {
    "candidates": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "appliesTo": []
  },
  "gated.softwareWinners": {
    "kiosk-a4": {
      "policy": "swHost",
      "level": "device_group"
    },
    "office-a3": {
      "policy": "swSite",
      "level": "device_group"
    },
    "office-a5": {
      "policy": "swHost",
      "level": "device_group"
    },
    "office-b2": null,
    "pos-a1": {
      "policy": "swHost",
      "level": "device_group"
    },
    "pos-a2": {
      "policy": "swHost",
      "level": "device_group"
    },
    "pos-b1": {
      "policy": "swPgHost",
      "level": "device_group"
    },
    "retired-a6": {
      "policy": "swSite",
      "level": "device_group"
    }
  },
  // #13950: the remaining readers, recorded on the code before they read through the shared reader (490a0807d0).
  "A3c.messages:gStatic": [
    "office-a3",
    "pos-a1"
  ],
  "A3c.messages:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "A3c.messages:gSite": [
    "kiosk-a4",
    "office-a3"
  ],
  "A3c.messages:gOs": [
    "office-a3"
  ],
  "A3c.messages:gHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3c.messages:gRefHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3c.messages:gRefSite": [
    "kiosk-a4",
    "office-a3"
  ],
  "A3c.agentScope:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "A3c.agentScope:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "A3c.agentScope:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3c.agentScope:gOs": [
    "office-a3"
  ],
  "A3c.agentScope:gHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3c.agentScope:gRefHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3c.agentScope:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3c.heartbeat.pam.set": {
    "kiosk-a4": true,
    "office-a3": false,
    "office-a5": true,
    "pos-a1": true,
    "pos-a2": true,
    "retired-a6": false
  },
  "A3c.heartbeat.pam.read": {
    "kiosk-a4": true,
    "office-a3": false,
    "office-a5": true,
    "pos-a1": true,
    "pos-a2": true,
    "retired-a6": false
  },
  "A3c.heartbeat.helper.set": {
    "kiosk-a4": true,
    "office-a3": false,
    "office-a5": true,
    "pos-a1": true,
    "pos-a2": true,
    "retired-a6": false
  },
  "A3c.heartbeat.helper.read": {
    "kiosk-a4": true,
    "office-a3": false,
    "office-a5": true,
    "pos-a1": true,
    "pos-a2": true,
    "retired-a6": false
  },
  "A3c.monitors.script": {
    "kiosk-a4": "remSite",
    "office-a3": "remSite",
    "office-a5": "remHost",
    "pos-a1": "remHost",
    "pos-a2": "remHost",
    "retired-a6": "remSite"
  },
  "A3c.monitors.detect": {
    "kiosk-a4": "remSite",
    "office-a3": "remSite",
    "office-a5": "remHost",
    "pos-a1": "remHost",
    "pos-a2": "remHost",
    "retired-a6": "remSite"
  },
  "A3c.remediation:swOrgA": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  "A3c.remediation:swHost": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  "A3c.remediation:swRefHost": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  "A3c.remediation:swSite": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  "A3c.remediation:swStatic": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  "A3c.remediation:swPgHost": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "office-b2",
    "pos-a1",
    "pos-a2",
    "pos-b1",
    "retired-a6"
  ],
  // #14050, recorded on the code before peripheral rules and alert-started automations followed the reviewed-group rule (origin/main 1da8bb66e2).
  "A3d.peripheral": {
    "kiosk-a4": {
      "all_usb": "periphLinkedUsbAllow",
      "bluetooth": "periphRefHostBtAllow",
      "storage": "periphHostStorageAllow",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a3": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a5": {
      "all_usb": "periphLinkedUsbAllow",
      "bluetooth": "periphRefHostBtAllow",
      "storage": "periphHostStorageAllow",
      "thunderbolt": "periphOrgTbBlock"
    },
    "office-b2": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPartnerStorageBlock",
      "thunderbolt": null
    },
    "pos-a1": {
      "all_usb": "periphLinkedUsbAllow",
      "bluetooth": "periphRefHostBtAllow",
      "storage": "periphHostStorageAllow",
      "thunderbolt": "periphStaticTbAllow"
    },
    "pos-a2": {
      "all_usb": "periphLinkedUsbAllow",
      "bluetooth": "periphRefHostBtAllow",
      "storage": "periphHostStorageAllow",
      "thunderbolt": "periphOrgTbBlock"
    },
    "pos-b1": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPgHostStorageAllow",
      "thunderbolt": null
    },
    "retired-a6": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    }
  },
  "A3d.alertDetection:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "A3d.alertAutomation:gStatic": [
    "office-a3",
    "pos-a1",
    "retired-a6"
  ],
  "A3d.alertDetection:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "A3d.alertAutomation:gStaticSite": [
    "office-a5",
    "pos-a1"
  ],
  "A3d.alertDetection:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3d.alertAutomation:gSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3d.alertDetection:gOs": [
    "office-a3"
  ],
  "A3d.alertAutomation:gOs": [
    "office-a3"
  ],
  "A3d.alertDetection:gHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3d.alertAutomation:gHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3d.alertDetection:gRefHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3d.alertAutomation:gRefHost": [
    "kiosk-a4",
    "office-a5",
    "pos-a1",
    "pos-a2"
  ],
  "A3d.alertDetection:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3d.alertAutomation:gRefSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3d.alertDetection:orgA": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "pos-a1",
    "pos-a2",
    "retired-a6"
  ],
  "A3d.alertAutomation:orgA": [
    "kiosk-a4",
    "office-a3",
    "office-a5",
    "pos-a1",
    "pos-a2",
    "retired-a6"
  ]
};

beforeEach(() => {
  queueAdds.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
});

// The answers that change because execution-gated config-policy features (software
// policies, maintenance windows) take a device_group assignment only from the groups
// the device executes in (#13824 A3a), whatever the switch: with reviewed groups not
// running, gHost, gRefHost and pgHost are refused and reach nobody, so their software
// policies cover nobody and their devices fall to the next-ranked assignment
// (gSite, gStatic, the organization). Recorded on that code and reviewed key by key.
const GATED_RULE_DELTA: Record<string, unknown> = {
  "gated.maintenanceWinners": {
    "kiosk-a4": "maintSite",
    "office-a3": "maintSite",
    "office-a5": "maintOrgA",
    "office-b2": null,
    "pos-a1": "maintOrgA",
    "pos-a2": "maintOrgA",
    "pos-b1": null,
    "retired-a6": "maintSite"
  },
  "gated.softwareCoverage:swHost": {
    "candidates": [],
    "appliesTo": []
  },
  "gated.softwareCoverage:swOrgA": {
    "candidates": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2",
      "retired-a6"
    ],
    "appliesTo": [
      "office-a5",
      "pos-a2"
    ]
  },
  "gated.softwareCoverage:swPgHost": {
    "candidates": [],
    "appliesTo": []
  },
  "gated.softwareCoverage:swRefHost": {
    "candidates": [],
    "appliesTo": []
  },
  "gated.softwareCoverage:swSite": {
    "candidates": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "appliesTo": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ]
  },
  "gated.softwareCoverage:swStatic": {
    "candidates": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "appliesTo": [
      "pos-a1"
    ]
  },
  "gated.softwareWinners": {
    "kiosk-a4": {
      "policy": "swSite",
      "level": "device_group"
    },
    "office-a3": {
      "policy": "swSite",
      "level": "device_group"
    },
    "office-a5": {
      "policy": "swOrgA",
      "level": "organization"
    },
    "office-b2": null,
    "pos-a1": {
      "policy": "swStatic",
      "level": "device_group"
    },
    "pos-a2": {
      "policy": "swOrgA",
      "level": "organization"
    },
    "pos-b1": null,
    "retired-a6": {
      "policy": "swSite",
      "level": "device_group"
    }
  }
};

// The answers switch-on changes (#13824 A3a), recorded on the switch-on code and reviewed key by key.
// The gated.* entries are relative to FIXTURE with GATED_RULE_DELTA applied.
/**
 * #13950: the remaining readers that act on a group's devices read its
 * execution members since A3c, whatever the switch: a reviewed group reaches
 * its admitted devices only while reviewed groups run and nobody while they do
 * not, a refused group nobody. The remediate preview also selects only devices
 * its policy covers now, so every `A3c.remediation:*` answer is the policy's
 * coverage (asserted below). Applied in both tests, like GATED_RULE_DELTA.
 */
const READER_RULE_DELTA: Record<string, unknown> = {
  "A3c.agentScope:gHost": [],
  "A3c.agentScope:gRefHost": [],
  "A3c.heartbeat.helper.read": {
    "kiosk-a4": false,
    "office-a3": false,
    "office-a5": false,
    "pos-a1": false,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.helper.set": {
    "kiosk-a4": false,
    "office-a3": false,
    "office-a5": false,
    "pos-a1": false,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.pam.read": {
    "kiosk-a4": false,
    "office-a3": false,
    "office-a5": false,
    "pos-a1": false,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.pam.set": {
    "kiosk-a4": false,
    "office-a3": false,
    "office-a5": false,
    "pos-a1": false,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.messages:gHost": [],
  "A3c.messages:gRefHost": [],
  "A3c.monitors.script": {
    "kiosk-a4": "remSite",
    "office-a3": "remSite",
    "office-a5": "remOrgA",
    "pos-a1": "remOrgA",
    "pos-a2": "remOrgA",
    "retired-a6": "remSite"
  },
  "A3c.remediation:swHost": [],
  "A3c.remediation:swOrgA": [
    "office-a5",
    "pos-a2"
  ],
  "A3c.remediation:swPgHost": [],
  "A3c.remediation:swRefHost": [],
  "A3c.remediation:swSite": [
    "kiosk-a4",
    "office-a3",
    "retired-a6"
  ],
  "A3c.remediation:swStatic": [
    "pos-a1"
  ]
};

/**
 * #14050: peripheral rules and alert-started automations, whatever the switch.
 * A reviewed group the device is not admitted to, or a refused group (with
 * reviewed groups not running every reviewed group is refused), gives a
 * peripheral rule only where it is at least as strict as the rule without the
 * group, and an automation started by its alert rule acts on no device that
 * does not run in the group.
 * Detection (`A3d.alertDetection:*`) is unchanged, and no answer about an
 * ordinary group changes (asserted below). Applied in both tests.
 */
const A3D_RULE_DELTA: Record<string, unknown> = {
  "A3d.alertAutomation:gHost": [],
  "A3d.alertAutomation:gRefHost": [],
  "A3d.peripheral": {
    "kiosk-a4": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a3": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a5": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphOrgTbBlock"
    },
    "office-b2": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPartnerStorageBlock",
      "thunderbolt": null
    },
    "pos-a1": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphStaticTbAllow"
    },
    "pos-a2": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphOrgTbBlock"
    },
    "pos-b1": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPartnerStorageBlock",
      "thunderbolt": null
    },
    "retired-a6": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    }
  }
};

const SWITCH_ON_DELTA: Record<string, unknown> = {
  "G1.event:office-b2": "autoPgHost",
  "G1.schedule:autoHost": {
    "devicesQueued": 0,
    "skipped": "no_winning_devices",
    "deviceIds": []
  },
  "G1.schedule:autoPartner": {
    "devicesQueued": 0,
    "skipped": "no_winning_devices",
    "deviceIds": []
  },
  "G1.schedule:autoPgHost": {
    "devicesQueued": 1,
    "skipped": null,
    "deviceIds": [
      "office-b2"
    ]
  },
  "G1.schedule:autoRefHost": {
    "devicesQueued": 0,
    "skipped": "no_winning_devices",
    "deviceIds": []
  },
  "G1g.assignment.orgPolicy:gHost": [
    "office-a3",
    "pos-a1"
  ],
  "G1g.assignment.orgPolicy:gRefHost": [
    "pos-a1"
  ],
  "G1g.assignment.partnerPolicy:gHost": [
    "office-a3",
    "pos-a1"
  ],
  "G1g.assignment.partnerPolicy:gRefHost": [
    "pos-a1"
  ],
  "G1g.assignment.partnerPolicy:pgHost": [
    "office-b2",
    "pos-b1"
  ],
  "G1g.expand.exclude.orgPolicy:gHost": {
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:gRefHost": {
    "deviceIds": [
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.orgPolicy:pgHost": {
    "deviceIds": [],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gHost": {
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:gRefHost": {
    "deviceIds": [
      "pos-a1"
    ],
    "refused": []
  },
  "G1g.expand.exclude.partnerPolicy:pgHost": {
    "deviceIds": [
      "office-b2",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.orgPolicy:pgHost": {
    "deviceIds": [
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:gRefHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveAudited.partnerPolicy:pgHost": {
    "deviceIds": [
      "office-b2",
      "pos-a2",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.orgPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:gHost": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "pos-a2"
    ],
    "refused": []
  },
  "G1g.expand.resolveSilent.partnerPolicy:pgHost": {
    "deviceIds": [
      "office-b2",
      "pos-a2",
      "pos-b1"
    ],
    "refused": []
  },
  "G1g.ring:ring:patchHost": {
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "warnings": []
  },
  "G1g.ring:ring:patchRefHost": {
    "deviceIds": [],
    "warnings": []
  },
  "G1g.ring:ring:patchSite": {
    "deviceIds": [
      "retired-a6"
    ],
    "warnings": []
  },
  "G3.automation.org:gHost": {
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.org:gRefHost": {
    "deviceIds": [
      "pos-a1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.partnerWide.onlyDevice:bothPartnerGroups": {
    "pos-a1": {
      "deviceIds": [
        "pos-a1"
      ],
      "warnings": [],
      "problems": []
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [],
      "problems": []
    },
    "pos-b1": {
      "deviceIds": [
        "pos-b1"
      ],
      "warnings": [],
      "problems": []
    },
    "office-b2": {
      "deviceIds": [
        "office-b2"
      ],
      "warnings": [],
      "problems": []
    }
  },
  "G3.automation.partnerWide.onlyDevice:pgHost": {
    "pos-a1": {
      "deviceIds": [],
      "warnings": [],
      "problems": []
    },
    "pos-a2": {
      "deviceIds": [],
      "warnings": [],
      "problems": []
    },
    "pos-b1": {
      "deviceIds": [
        "pos-b1"
      ],
      "warnings": [],
      "problems": []
    },
    "office-b2": {
      "deviceIds": [
        "office-b2"
      ],
      "warnings": [],
      "problems": []
    }
  },
  "G3.automation.partnerWide:bothPartnerGroups": {
    "deviceIds": [
      "office-b2",
      "pos-a1",
      "pos-b1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.automation.partnerWide:pgHost": {
    "deviceIds": [
      "office-b2",
      "pos-b1"
    ],
    "warnings": [],
    "problems": []
  },
  "G3.deploy.onlyDevice:gHost": {
    "pos-a1": [
      "pos-a1"
    ],
    "pos-a2": [],
    "office-a3": [
      "office-a3"
    ],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": []
  },
  "G3.deploy.onlyDevice:gRefHost": {
    "pos-a1": [
      "pos-a1"
    ],
    "pos-a2": [],
    "office-a3": [],
    "kiosk-a4": [],
    "office-a5": [],
    "retired-a6": []
  },
  "G3.deploy:allOrgGroups": {
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "retired-a6"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gHost": {
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.deploy:gRefHost": {
    "deviceIds": [
      "pos-a1"
    ],
    "warnings": [],
    "refused": []
  },
  "G3.script.org:allOrgGroups": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-a5",
      "pos-a1",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "gStatic",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gStaticSite",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "gSite",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gOs",
        "memberCount": 1,
        "refused": false
      },
      {
        "group": "gHost",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "gRefHost",
        "memberCount": 1,
        "refused": false
      },
      {
        "group": "gRefSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gHost": {
    "ok": true,
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "groups": [
      {
        "group": "gHost",
        "memberCount": 2,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.org:gRefHost": {
    "ok": true,
    "deviceIds": [
      "pos-a1"
    ],
    "groups": [
      {
        "group": "gRefHost",
        "memberCount": 1,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.partner:bothPartnerGroups": {
    "ok": true,
    "deviceIds": [
      "office-b2",
      "pos-a1",
      "pos-b1"
    ],
    "groups": [
      {
        "group": "pgOs",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "pgHost",
        "memberCount": 2,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.partner:mixed": {
    "ok": true,
    "deviceIds": [
      "kiosk-a4",
      "office-a3",
      "office-b2",
      "pos-a1",
      "pos-b1",
      "retired-a6"
    ],
    "groups": [
      {
        "group": "pgOs",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "pgHost",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "gStatic",
        "memberCount": 3,
        "refused": false
      },
      {
        "group": "gHost",
        "memberCount": 2,
        "refused": false
      },
      {
        "group": "gSite",
        "memberCount": 3,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G3.script.partner:pgHost": {
    "ok": true,
    "deviceIds": [
      "office-b2",
      "pos-b1"
    ],
    "groups": [
      {
        "group": "pgHost",
        "memberCount": 2,
        "refused": false
      }
    ],
    "warnings": []
  },
  "G5.run:gHost": {
    "count": 2,
    "deviceIds": [
      "office-a3",
      "pos-a1"
    ],
    "problems": []
  },
  "G5.run:gRefHost": {
    "count": 1,
    "deviceIds": [
      "pos-a1"
    ],
    "problems": []
  },
  "G5.save": {
    "gStatic": "ok",
    "gStaticSite": "ok",
    "gSite": "ok",
    "gOs": "ok",
    "gHost": "ok",
    "gRefHost": "ok",
    "gRefSite": "ok",
    "pgOs": "missing",
    "pgHost": "missing"
  },
  "protective.patchWinners": {
    "kiosk-a4": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "office-a3": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "office-a5": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "office-b2": null,
    "pos-a1": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "pos-a2": {
      "policy": "patchHost",
      "ring": "ring:patchHost",
      "level": "device_group"
    },
    "pos-b1": null,
    "retired-a6": {
      "policy": "patchSite",
      "ring": "ring:patchSite",
      "level": "device_group"
    }
  },

  "gated.maintenanceWinners": {
    "kiosk-a4": "maintSite",
    "office-a3": "maintHost",
    "office-a5": "maintOrgA",
    "office-b2": null,
    "pos-a1": "maintHost",
    "pos-a2": "maintOrgA",
    "pos-b1": null,
    "retired-a6": "maintSite"
  },
  "gated.softwareCoverage:swHost": {
    "candidates": [
      "office-a3",
      "pos-a1"
    ],
    "appliesTo": [
      "office-a3",
      "pos-a1"
    ]
  },
  "gated.softwareCoverage:swPgHost": {
    "candidates": [
      "office-b2",
      "pos-b1"
    ],
    "appliesTo": [
      "office-b2",
      "pos-b1"
    ]
  },
  "gated.softwareCoverage:swRefHost": {
    "candidates": [
      "pos-a1"
    ],
    "appliesTo": []
  },
  "gated.softwareCoverage:swSite": {
    "candidates": [
      "kiosk-a4",
      "office-a3",
      "retired-a6"
    ],
    "appliesTo": [
      "kiosk-a4",
      "retired-a6"
    ]
  },
  "gated.softwareCoverage:swStatic": {
    "candidates": [
      "office-a3",
      "pos-a1",
      "retired-a6"
    ],
    "appliesTo": []
  },
  "gated.softwareWinners": {
    "kiosk-a4": {
      "policy": "swSite",
      "level": "device_group"
    },
    "office-a3": {
      "policy": "swHost",
      "level": "device_group"
    },
    "office-a5": {
      "policy": "swOrgA",
      "level": "organization"
    },
    "office-b2": {
      "policy": "swPgHost",
      "level": "device_group"
    },
    "pos-a1": {
      "policy": "swHost",
      "level": "device_group"
    },
    "pos-a2": {
      "policy": "swOrgA",
      "level": "organization"
    },
    "pos-b1": {
      "policy": "swPgHost",
      "level": "device_group"
    },
    "retired-a6": {
      "policy": "swSite",
      "level": "device_group"
    }
  },
  // #13950: the remaining readers, with reviewed groups running.
  "A3c.agentScope:gHost": [
    "office-a3",
    "pos-a1"
  ],
  "A3c.agentScope:gRefHost": [
    "pos-a1"
  ],
  "A3c.heartbeat.helper.read": {
    "kiosk-a4": false,
    "office-a3": true,
    "office-a5": false,
    "pos-a1": true,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.helper.set": {
    "kiosk-a4": false,
    "office-a3": true,
    "office-a5": false,
    "pos-a1": true,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.pam.read": {
    "kiosk-a4": false,
    "office-a3": true,
    "office-a5": false,
    "pos-a1": true,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.heartbeat.pam.set": {
    "kiosk-a4": false,
    "office-a3": true,
    "office-a5": false,
    "pos-a1": true,
    "pos-a2": false,
    "retired-a6": false
  },
  "A3c.messages:gHost": [
    "office-a3",
    "pos-a1"
  ],
  "A3c.messages:gRefHost": [
    "pos-a1"
  ],
  "A3c.monitors.script": {
    "kiosk-a4": "remSite",
    "office-a3": "remSite",
    "office-a5": "remOrgA",
    "pos-a1": "remHost",
    "pos-a2": "remOrgA",
    "retired-a6": "remSite"
  },
  "A3c.remediation:swHost": [
    "office-a3",
    "pos-a1"
  ],
  "A3c.remediation:swPgHost": [
    "office-b2",
    "pos-b1"
  ],
  "A3c.remediation:swSite": [
    "kiosk-a4",
    "retired-a6"
  ],
  "A3c.remediation:swStatic": [],
  // #14050: pos-a1 is admitted to gHost (and gRefHost) and pos-b1 to pgHost: their groups' peripheral rules and alert-started automations apply to them.
  "A3d.alertAutomation:gHost": [
    "pos-a1"
  ],
  "A3d.alertAutomation:gRefHost": [
    "pos-a1"
  ],
  "A3d.peripheral": {
    "kiosk-a4": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a3": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    },
    "office-a5": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphOrgTbBlock"
    },
    "office-b2": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPartnerStorageBlock",
      "thunderbolt": null
    },
    "pos-a1": {
      "all_usb": "periphLinkedUsbAllow",
      "bluetooth": "periphRefHostBtAllow",
      "storage": "periphHostStorageAllow",
      "thunderbolt": "periphStaticTbAllow"
    },
    "pos-a2": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphOrgTbBlock"
    },
    "pos-b1": {
      "all_usb": null,
      "bluetooth": null,
      "storage": "periphPgHostStorageAllow",
      "thunderbolt": null
    },
    "retired-a6": {
      "all_usb": "periphLinkedUsbBlock",
      "bluetooth": "periphOrgBtBlock",
      "storage": "periphOrgStorageBlock",
      "thunderbolt": "periphSiteTbBlock"
    }
  }
};

/** A key names a reviewed group (gHost, gRefHost through it, pgHost), or a set that holds one. */
const NAMES_REVIEWED_GROUP = /gHost|gRefHost|pgHost|allOrgGroups|bothPartnerGroups|:mixed$|patchHost|patchRefHost|autoHost|autoRefHost|autoPgHost|swHost|swRefHost|swPgHost/;
/** The other changed answers, each reached through an admission to a reviewed group. */
const REACHED_THROUGH_ADMISSION: Record<string, string> = {
  'G1.event:office-b2': 'office-b2 is admitted to pgHost (not a member): pgHost\'s policy is now its closest automation',
  'G1.schedule:autoPartner': 'office-b2 now runs pgHost\'s policy, so the partner-level slot has no winning device',
  'G1g.ring:ring:patchSite': 'office-a3 is admitted to gHost: gHost\'s patch policy outranks gSite\'s for it',
  'protective.patchWinners': 'office-a3 is admitted to gHost: its patch winner is gHost\'s policy, as the scheduler reaches it',
  'G5.save': 'a flow\'s fleet filter may name a reviewed group (gHost, gRefHost)',
  'gated.maintenanceWinners': 'office-a3 and pos-a1 are admitted to gHost: gHost\'s window is now their closest',
  'gated.softwareCoverage:swSite': 'office-a3 is admitted to gHost: gHost\'s software policy outranks gSite\'s for it',
  'gated.softwareCoverage:swStatic': 'pos-a1 is admitted to gHost: gHost\'s software policy outranks gStatic\'s for it',
  'gated.softwareWinners': 'office-a3, pos-a1 (gHost), office-b2 and pos-b1 (pgHost) are admitted: the reviewed group\'s policy wins them',
  'A3c.heartbeat.pam.set': 'pos-a1 and office-a3 are admitted to gHost: gHost\'s PAM policy applies to them; its other members fall to the organization\'s',
  'A3c.heartbeat.pam.read': 'as A3c.heartbeat.pam.set, read without the beat\'s policy set',
  'A3c.heartbeat.helper.set': 'pos-a1 and office-a3 are admitted to gHost: gHost\'s helper policy applies to them',
  'A3c.heartbeat.helper.read': 'as A3c.heartbeat.helper.set, read without the beat\'s policy set',
  'A3c.monitors.script': 'pos-a1 is admitted to gHost: gHost\'s script monitor runs on it; its unadmitted members fall to the organization\'s',
  'A3c.remediation:swSite': 'office-a3 is admitted to gHost: gHost\'s software policy covers it, so swSite\'s remediation does not select it',
  'A3c.remediation:swStatic': 'pos-a1 is admitted to gHost: gHost\'s software policy covers it, so swStatic\'s remediation does not select it',
  'A3d.peripheral': 'pos-a1 is admitted to gHost and gRefHost, pos-b1 to pgHost: those groups\' peripheral rules apply to them in full',
};

/**
 * #13950: the devices a reviewed group holds (stored members of gHost, gRefHost,
 * pgHost) or a person admitted to one. A per-device answer of a remaining reader
 * may change only for these devices: no answer changes for a device reached
 * only through ordinary groups.
 */
const REVIEWED_REACH = new Set(['pos-a1', 'pos-a2', 'kiosk-a4', 'office-a5', 'office-a3', 'pos-b1', 'office-b2']);

/** The per-device answers of `key` that differ between `a` and `b`. */
function changedDevices(a: unknown, b: unknown): string[] {
  const left = (a ?? {}) as Record<string, unknown>;
  const right = (b ?? {}) as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((device) => JSON.stringify(left[device]) !== JSON.stringify(right[device]));
}

/** The peripheral policies that reach devices through a reviewed group (gHost, gRefHost, pgHost, and the link on gHost). */
const REVIEWED_PERIPHERAL_RULES = new Set(['periphHostStorageAllow', 'periphRefHostBtAllow', 'periphPgHostStorageAllow', 'periphLinkedUsbAllow']);

/**
 * #14050 invariants: detection is unchanged; an alert-started automation acts
 * on a subset of what detection raises, changed only for a reviewed group; a
 * device's peripheral rule changes only for a device a reviewed group holds or
 * admitted, and only where a reviewed group's rule is involved.
 */
function expectPeripheralAndAlertInvariants(answers: Record<string, unknown>): void {
  for (const key of Object.keys(FIXTURE).filter((k) => k.startsWith('A3d.alertDetection:'))) {
    expect(answers[key], `${key}: detection is unchanged`).toEqual(FIXTURE[key]);
    const automationKey = key.replace('alertDetection', 'alertAutomation');
    const acting = answers[automationKey] as string[];
    for (const device of acting) expect(FIXTURE[key] as string[], `${automationKey} acts only where detection raises the alert`).toContain(device);
    if (JSON.stringify(acting) !== JSON.stringify(FIXTURE[automationKey])) {
      expect(NAMES_REVIEWED_GROUP.test(automationKey), `${automationKey} changed: it must be about a reviewed group`).toBe(true);
    }
  }
  const before = FIXTURE['A3d.peripheral'] as Record<string, Record<string, string | null>>;
  const after = answers['A3d.peripheral'] as Record<string, Record<string, string | null>>;
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  for (const device of Object.keys(before)) {
    for (const deviceClass of Object.keys(before[device]!)) {
      const was = before[device]![deviceClass] ?? null;
      const is = after[device]![deviceClass] ?? null;
      if (was === is) continue;
      expect(REVIEWED_REACH.has(device), `A3d.peripheral changed for ${device}, which no reviewed group holds or admitted`).toBe(true);
      expect(REVIEWED_PERIPHERAL_RULES.has(String(was)) || REVIEWED_PERIPHERAL_RULES.has(String(is)),
        `A3d.peripheral ${device} ${deviceClass}: ${was} -> ${is} involves no reviewed group's rule`).toBe(true);
    }
  }
}

/** #13950 invariants of the remaining readers, for one run's answers against the baseline before them. */
function expectRemainingReaderInvariants(answers: Record<string, unknown>, before: Record<string, unknown>): void {
  for (const key of Object.keys(answers).filter((k) => k.startsWith('A3c.'))) {
    if (key.startsWith('A3c.remediation:')) {
      // The remediate preview selects exactly the devices the policy covers now (every device has a row).
      const policy = key.slice('A3c.remediation:'.length);
      expect(answers[key], `${key} is the policy's coverage`).toEqual((answers[`gated.softwareCoverage:${policy}`] as { appliesTo: string[] }).appliesTo);
      continue;
    }
    if (JSON.stringify(answers[key]) === JSON.stringify(before[key])) continue;
    if (Array.isArray(answers[key])) {
      expect(NAMES_REVIEWED_GROUP.test(key), `${key} changed: it must be about a reviewed group`).toBe(true);
    } else {
      for (const device of changedDevices(answers[key], before[key])) {
        expect(REVIEWED_REACH.has(device), `${key} changed for ${device}, which no reviewed group holds or admitted`).toBe(true);
      }
    }
  }
}

describe('execution callers resolve the same devices across the shared member reader upgrade', () => {
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('with reviewed groups not running, every caller answers as recorded before the upgrade, admissions present', async () => {
    __setReviewedGroupsExecuteForTest(false);
    expect(reviewedGroupsExecute(), 'the snapshot holds only while reviewed groups do not run').toBe(false);
    const f = await seed();
    const [present] = await getTestDb().execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM device_group_admissions
    `);
    expect(present?.count, 'the snapshot needs admission rows present').toBe(f.admissionCount);

    const answers = await answerEverything(f);
    expect(JSON.stringify(answers), 'every id in an answer is a seeded one').not.toContain('<unnamed-id>');

    if (process.env.RECORD_UPGRADE_SNAPSHOT === '1') {
      const outPath = process.env.UPGRADE_SNAPSHOT_OUT;
      if (!outPath) throw new Error('UPGRADE_SNAPSHOT_OUT names the file the recorded answers are written to');
      writeFileSync(outPath, `${JSON.stringify(answers, null, 2)}\n`);
      return;
    }
    expect(Object.keys(answers).sort()).toEqual(Object.keys(FIXTURE).sort());
    for (const changed of Object.keys(GATED_RULE_DELTA)) {
      expect(changed.startsWith('gated.'), `${changed} is an execution-gated config-policy answer`).toBe(true);
    }
    for (const changed of Object.keys(READER_RULE_DELTA)) {
      expect(changed.startsWith('A3c.'), `${changed} is a remaining reader's answer`).toBe(true);
    }
    for (const changed of Object.keys(A3D_RULE_DELTA)) {
      expect(changed.startsWith('A3d.'), `${changed} is a peripheral or alert-started automation answer`).toBe(true);
    }
    expectRemainingReaderInvariants(answers, FIXTURE);
    expectPeripheralAndAlertInvariants(answers);
    expect(answers).toEqual({ ...FIXTURE, ...GATED_RULE_DELTA, ...READER_RULE_DELTA, ...A3D_RULE_DELTA });
  }, 180_000);

  it('with reviewed groups running (the default), exactly the recorded answers change, each about a reviewed group', async () => {
    expect(reviewedGroupsExecute()).toBe(true);
    const f = await seed();
    const answers = await answerEverything(f);
    expect(JSON.stringify(answers), 'every id in an answer is a seeded one').not.toContain('<unnamed-id>');
    const baseline = { ...FIXTURE, ...GATED_RULE_DELTA, ...READER_RULE_DELTA, ...A3D_RULE_DELTA };
    const delta = Object.fromEntries(Object.keys({ ...baseline, ...answers })
      .filter((k) => JSON.stringify(answers[k]) !== JSON.stringify(baseline[k]))
      .sort()
      .map((k) => [k, answers[k] ?? null]));

    if (process.env.RECORD_SWITCH_ON_DELTA === '1') {
      const outPath = process.env.UPGRADE_SNAPSHOT_OUT;
      if (!outPath) throw new Error('UPGRADE_SNAPSHOT_OUT names the file the recorded delta is written to');
      writeFileSync(outPath, `${JSON.stringify(delta, null, 2)}\n`);
      return;
    }
    expect(Object.keys(answers).sort()).toEqual(Object.keys(FIXTURE).sort());
    for (const changed of Object.keys(SWITCH_ON_DELTA)) {
      expect(NAMES_REVIEWED_GROUP.test(changed) || changed in REACHED_THROUGH_ADMISSION, `${changed} is about a reviewed group`).toBe(true);
    }
    expectRemainingReaderInvariants(answers, FIXTURE);
    expectPeripheralAndAlertInvariants(answers);
    expect(delta).toEqual(SWITCH_ON_DELTA);
    expect(answers).toEqual({ ...baseline, ...SWITCH_ON_DELTA });
  }, 180_000);
});
