/**
 * The remaining readers of a group's members, with reviewed groups running
 * (#13824 A3c, #13950). Same shape as `executionReviewedMatrix`: one reviewed
 * group, a dynamic group bound to site 1 whose rule keys on `hostname`, a
 * field the device reports about itself. Its devices:
 *
 *   P  stored member (the rule matches), no admission row: a proposal
 *   A  stored member, admitted
 *   N  admitted, no membership row: the rule no longer matches it
 *   X  stored member, dismissed
 *   S  admitted, but in site 2: outside the group's site
 *
 * A path that acts on a group's devices (sends to them, runs on them,
 * delivers a capability, uninstalls from them) reaches the admitted devices in
 * effect, A and N. An ordinary static group (P, X and S, with an admission row
 * for A, who is not a member) reaches its stored members. A refused group (a
 * reference cycle under a hostname rule, holding P, A and C, a device in no
 * other group) reaches nobody. A
 * path that only shows, counts or protects keeps the stored members, so P and
 * X stay under it.
 *
 * Expectations are written from that definition, never from what a path
 * returns. Real Postgres as `breeze_app`.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
  getEventBus: () => ({ subscribe: () => () => undefined }) as never,
}));

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMonitors,
  configPolicyOnedriveSettings,
  configurationPolicies,
  monitorDefinitions,
  softwareComplianceStatus,
  softwarePolicies,
} from '../../db/schema';
import { resolveTargetDeviceIds as resolveBackupSlaTargets } from '../../jobs/backupSlaWorker';
import { resolvePeripheralPolicyStandaloneDeviceIds } from '../../jobs/peripheralJobs';
import {
  buildPamConfigUpdate,
  loadOnedriveHelperConfigPlan,
  resolveSoftwarePolicyServiceWatches,
} from '../../routes/agents/helpers';
import { resolveTargetsDetailed } from '../../routes/endpointMessages/resolveTargets';
import { agentRunMatchesResourceScope } from '../../services/aiAgents/runResourceScope';
import { evaluateAgentTriggerFilters } from '../../services/aiAgents/runService';
import { loadDeviceHierarchy } from '../../services/deviceHierarchy';
import { loadDevicePolicySet, withPolicySet, type DevicePolicySetOpts } from '../../services/devicePolicySet';
import { __setReviewedGroupsExecuteForTest, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { resolveDeviceHelperSettings } from '../../services/helperSettings';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import { resolveOemUpdatesLinksForDevices } from '../../services/oemUpdates/resolver';
import { queryRemediationPreview } from '../../services/softwarePolicyRemediationPreview';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Sym = 'P' | 'A' | 'N' | 'X' | 'S';

async function seed() {
  const db = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const site1 = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, siteId: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const d: Record<Sym, string> = {
    P: await device('pos-p', site1),
    A: await device('pos-a', site1),
    N: await device('office-n', site1),
    X: await device('pos-x', site1),
    S: await device('pos-s', site2),
  };

  const member = (groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule') => db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${addedBy})
  `);
  const decide = (groupId: string, deviceId: string, state: 'admitted' | 'dismissed', kept = false) => db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);
  const group = async (label: string, opts: { siteId?: string; type: 'static' | 'dynamic'; filter?: unknown; fields: string[] }) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${opts.siteId ?? null}, ${`remaining-${label}-${randomUUID().slice(0, 8)}`}, ${opts.type},
              ${opts.filter === undefined ? null : JSON.stringify(opts.filter)}::jsonb, ${`{${opts.fields.join(',')}}`}::text[])
      RETURNING id
    `);
    return row!.id;
  };

  const gReviewed = await group('reviewed', { siteId: site1, type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  for (const deviceId of [d.P, d.A, d.X]) await member(gReviewed, deviceId, 'dynamic_rule');
  await decide(gReviewed, d.A, 'admitted');
  await decide(gReviewed, d.N, 'admitted', true);
  await decide(gReviewed, d.X, 'dismissed');
  await decide(gReviewed, d.S, 'admitted');

  const gStatic = await group('static', { type: 'static', fields: [] });
  for (const deviceId of [d.P, d.X, d.S]) await member(gStatic, deviceId, 'manual');
  await decide(gStatic, d.A, 'admitted');

  // A hard refusal: a reference cycle under a hostname rule. Its stored members are P and A.
  const gCycle = await group('cycle', { type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  const gCycleRef = await group('cycle-ref', { type: 'dynamic', filter: all(cond('groupId', 'equals', gCycle)), fields: ['groupId'] });
  await db.execute(sql`
    UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('hostname', 'contains', 'pos'), cond('groupId', 'equals', gCycleRef)))}::jsonb,
      filter_fields_used = '{hostname,groupId}' WHERE id = ${gCycle}::uuid
  `);
  for (const deviceId of [d.P, d.A]) await member(gCycle, deviceId, 'dynamic_rule');
  // A device stored in the refused group only.
  const cycleOnly = await device('pos-c', site1);
  await member(gCycle, cycleOnly, 'dynamic_rule');

  let priority = 0;
  const policy = async (level: 'organization' | 'device_group', targetId: string) => {
    const [row] = await db.insert(configurationPolicies)
      .values({ orgId, name: `remaining-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    await db.insert(configPolicyAssignments).values({ configPolicyId: row!.id, level, targetId, priority: priority++ });
    return row!.id;
  };
  const link = async (policyId: string, featureType: string, inlineSettings: Record<string, unknown> | null = null) => {
    const [row] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policyId, featureType: featureType as never, inlineSettings })
      .returning({ id: configPolicyFeatureLinks.id });
    return row!.id;
  };

  // Heartbeat-delivered execution-gated features: the reviewed group's policy turns each on, the organization's off.
  const onGroup = await policy('device_group', gReviewed);
  const onOrg = await policy('organization', orgId);
  await link(onGroup, 'pam', { uacInterceptionEnabled: true });
  await link(onOrg, 'pam', { uacInterceptionEnabled: false });
  await link(onGroup, 'helper', { enabled: true });
  await link(onOrg, 'helper', { enabled: false });
  for (const [policyId, filesOnDemand] of [[onGroup, false], [onOrg, true]] as const) {
    const featureLinkId = await link(policyId, 'onedrive_helper');
    await db.insert(configPolicyOnedriveSettings).values({ featureLinkId, orgId, filesOnDemand });
  }

  // Vendor updates (protective) on the reviewed group.
  await link(onGroup, 'oem_updates', {});

  // A partner-wide reviewed group (no organization, no site, hostname rule) and partner-owned PAM and helper on it.
  const pd: Record<'P' | 'A' | 'N' | 'X', string> = {
    P: await device('pos-pp', site2), A: await device('pos-pa', site2), N: await device('office-pn', site2), X: await device('pos-px', site2),
  };
  const [partnerGroup] = await db.execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}::uuid, ${`remaining-partner-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL,
      ${JSON.stringify(all(cond('hostname', 'contains', 'pos')))}::jsonb, '{hostname}'::text[], 1, 1)
    RETURNING id
  `);
  const pgReviewed = partnerGroup!.id;
  for (const deviceId of [pd.P, pd.A, pd.X]) await member(pgReviewed, deviceId, 'dynamic_rule');
  await decide(pgReviewed, pd.A, 'admitted');
  await decide(pgReviewed, pd.N, 'admitted', true);
  await decide(pgReviewed, pd.X, 'dismissed');
  const [partnerPolicy] = await db.insert(configurationPolicies)
    .values({ orgId: null, partnerId, name: `remaining-partner-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await db.insert(configPolicyAssignments).values({ configPolicyId: partnerPolicy!.id, level: 'device_group', targetId: pgReviewed, priority: priority++ });
  await link(partnerPolicy!.id, 'pam', { uacInterceptionEnabled: true });
  await link(partnerPolicy!.id, 'helper', { enabled: true });

  // Monitors. One that runs a script on the device, one whose alert runs a response, one that only detects.
  const monitor = async (label: string, kind: 'script' | 'cpu', responses: Array<Record<string, unknown>> = []) => {
    const [row] = await db.insert(monitorDefinitions).values({
      orgId, name: `remaining-${label}`, kind, severity: 'medium', responses,
      condition: kind === 'script'
        ? { scriptId: randomUUID(), intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true }
        : { threshold: 90, durationMinutes: 5 },
    }).returning({ id: monitorDefinitions.id });
    return row!.id;
  };
  const monitors = {
    script: await monitor('script', 'script'),
    responding: await monitor('responding', 'cpu', [{ type: 'run_script', scriptId: randomUUID(), whenOffline: 'queue' }]),
    detecting: await monitor('detecting', 'cpu'),
  };
  const attach = async (policyId: string, monitorIds: string[]) => {
    const featureLinkId = await link(policyId, 'monitors');
    for (const monitorId of monitorIds) await db.insert(configPolicyMonitors).values({ featureLinkId, monitorId });
  };
  await attach(onGroup, Object.values(monitors));
  // The next assignment that applies: the organization's policy attaches the acting monitors too.
  await attach(onOrg, [monitors.script, monitors.responding]);
  // The refused group's policy attaches all three.
  const onCycle = await policy('device_group', gCycle);
  await attach(onCycle, Object.values(monitors));
  // Replace inheritance: a script monitor attached by a replacing policy on the reviewed group and by
  // a replacing policy on the organization. The closest replacing policy shadows the farther one.
  const replaced = await monitor('replaced', 'script');
  for (const [level, targetId] of [['device_group', gReviewed], ['organization', orgId]] as const) {
    const featureLinkId = await link(await policy(level, targetId), 'monitors', { inheritance: 'replace' });
    await db.insert(configPolicyMonitors).values({ featureLinkId, monitorId: replaced });
  }

  // Software policies (they install and remove software), on the reviewed, the ordinary and the refused group.
  const software = async (groupId: string) => {
    const [sp] = await db.insert(softwarePolicies)
      .values({ orgId, name: `remaining-sw-${randomUUID().slice(0, 8)}`, mode: 'blocklist', rules: { software: [] } })
      .returning({ id: softwarePolicies.id });
    const cp = await policy('device_group', groupId);
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: cp, featureType: 'software_policy', featurePolicyId: sp!.id });
    // A compliance row on every device: an unauthorized title and a derived service watch.
    for (const deviceId of Object.values(d)) {
      await db.insert(softwareComplianceStatus).values({
        deviceId, policyId: sp!.id, status: 'violation', lastChecked: new Date(),
        violations: [{ type: 'unauthorized', severity: 'medium', detectedAt: new Date().toISOString(), software: { name: 'Remote Tool', version: '1.0' } }],
        serviceWatches: [{ name: 'RemoteToolSvc' }],
      });
    }
    return sp!.id;
  };
  const softwareIds = { reviewed: await software(gReviewed), ordinary: await software(gStatic), refused: await software(gCycle) };

  return { partnerId, orgId, d, pd, cycleOnly, gReviewed, gStatic, gCycle, pgReviewed, monitors, replaced, softwareIds, onGroup };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

// As the agent heartbeat's context: the device's org, and its partner for partner-wide rows.
const orgContext = (orgId: string, partnerId?: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
  ...(partnerId ? { currentPartnerId: partnerId } : {}),
});
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const inOrg = <T>(f: Fixture, fn: () => Promise<T>) => runOutsideDbContext(() => withDbAccessContext(orgContext(f.orgId, f.partnerId), fn));

function symbols(devices: Record<string, string>, ids: Iterable<string>): string[] {
  const byId = new Map(Object.entries(devices).map(([symbol, id]) => [id.toLowerCase(), symbol]));
  return [...new Set([...ids].map((id) => byId.get(id.toLowerCase()) ?? '?'))].sort();
}
async function deviceScope(devices: Record<string, string>, check: (deviceId: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const [symbol, id] of Object.entries(devices)) if (await check(id)) out.push(symbol);
  return out.sort();
}

/** The heartbeat's options for one device: its hierarchy and policy set, loaded as the beat loads them. */
async function beatOptions(f: Fixture, deviceId: string): Promise<DevicePolicySetOpts> {
  return inOrg(f, async () => {
    const hierarchy = await loadDeviceHierarchy(deviceId);
    if (!hierarchy) throw new Error('no hierarchy');
    return withPolicySet(await loadDevicePolicySet(hierarchy), hierarchy)!;
  });
}

const messageAuth = (f: Fixture) => ({
  scope: 'organization' as const, orgId: f.orgId, accessibleOrgIds: [f.orgId], canAccessOrg: (id: string) => id === f.orgId,
});
const messageTargets = (f: Fixture, groupId: string) => inOrg(f, () => resolveTargetsDetailed(messageAuth(f), { deviceGroupIds: [groupId] }));
const messageDevices = async (f: Fixture, groupId: string) =>
  symbols(f.d, (await messageTargets(f, groupId)).groups.flatMap((group) => group.deviceIds));

const monitorLevel = async (deviceId: string, monitorId: string) => {
  const resolution = await asSystem(() => resolveMonitorsForDevice(deviceId));
  if (resolution.kind !== 'resolved') throw new Error('device missing');
  return resolution.monitors.find((m) => m.monitorId === monitorId)?.sourceLevel ?? null;
};
const remediationPreview = async (f: Fixture, policyId: string) =>
  symbols(f.d, (await asSystem(() => queryRemediationPreview({ policyId, orgCondition: undefined, siteAllowedDeviceIds: null }))).deviceIds);

const agentScope = (f: Fixture, groupId: string, deviceId: string) =>
  agentRunMatchesResourceScope({ deviceGroupIds: [groupId] } as never, f.orgId, deviceId);
const agentAlertTrigger = (f: Fixture, groupId: string, deviceId: string) => asSystem(() => evaluateAgentTriggerFilters(
  { alertSeverities: ['high'], deviceGroupIds: [groupId] } as never,
  { severity: 'high', ruleId: null, siteId: null, deviceTags: [] } as never,
  deviceId, f.orgId,
));

/** One path that acts on a group's devices: the devices it reaches through the reviewed group, as symbols. */
interface ActingReader {
  name: string;
  run: (f: Fixture) => Promise<string[]>;
  /** The same reader for the ordinary group. */
  ordinary?: (f: Fixture) => Promise<string[]>;
  /** The same reader for the refused group. */
  refused?: (f: Fixture) => Promise<string[]>;
}

const ACTING_READERS: ActingReader[] = [
  {
    name: 'endpoint messages: a send to a group',
    run: (f) => messageDevices(f, f.gReviewed),
    ordinary: (f) => messageDevices(f, f.gStatic),
    refused: (f) => messageDevices(f, f.gCycle),
  },
  {
    name: 'monitors: a script monitor assigned to the group (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await monitorLevel(id, f.monitors.script)) === 'device_group'),
  },
  {
    name: 'monitors: a monitor whose alert runs a response, assigned to the group (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await monitorLevel(id, f.monitors.responding)) === 'device_group'),
  },
  {
    name: 'heartbeat PAM from the beat\'s policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) => {
      const opts = await beatOptions(f, id);
      return (await inOrg(f, () => buildPamConfigUpdate(id, { ...opts, orgId: f.orgId, skipCacheWrite: true }))).uacInterceptionEnabled;
    }),
  },
  {
    name: 'heartbeat PAM without a policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) =>
      (await inOrg(f, () => buildPamConfigUpdate(id, { orgId: f.orgId, skipCacheWrite: true }))).uacInterceptionEnabled),
  },
  {
    name: 'heartbeat helper settings from the beat\'s policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) => {
      const opts = await beatOptions(f, id);
      return (await inOrg(f, () => resolveDeviceHelperSettings(id, opts)))?.enabled === true;
    }),
  },
  {
    name: 'heartbeat helper settings without a policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await inOrg(f, () => resolveDeviceHelperSettings(id)))?.enabled === true),
  },
  {
    name: 'heartbeat OneDrive from the beat\'s policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) => {
      const opts = await beatOptions(f, id);
      return (await inOrg(f, () => loadOnedriveHelperConfigPlan(id, opts)))?.base.filesOnDemand === false;
    }),
  },
  {
    name: 'heartbeat OneDrive without a policy set (device scope)',
    run: (f) => deviceScope(f.d, async (id) => (await inOrg(f, () => loadOnedriveHelperConfigPlan(id)))?.base.filesOnDemand === false),
  },
  {
    name: 'AI agent run resource scope by group (device scope)',
    run: (f) => deviceScope(f.d, (id) => agentScope(f, f.gReviewed, id)),
    ordinary: (f) => deviceScope(f.d, (id) => agentScope(f, f.gStatic, id)),
    refused: (f) => deviceScope(f.d, (id) => agentScope(f, f.gCycle, id)),
  },
  {
    name: 'AI agent alert trigger filter by group (device scope)',
    run: (f) => deviceScope(f.d, (id) => agentAlertTrigger(f, f.gReviewed, id)),
    ordinary: (f) => deviceScope(f.d, (id) => agentAlertTrigger(f, f.gStatic, id)),
    refused: (f) => deviceScope(f.d, (id) => agentAlertTrigger(f, f.gCycle, id)),
  },
  {
    name: 'software policy remediate preview (the manual remediation selection)',
    run: (f) => remediationPreview(f, f.softwareIds.reviewed),
    ordinary: (f) => remediationPreview(f, f.softwareIds.ordinary),
    refused: (f) => remediationPreview(f, f.softwareIds.refused),
  },
];

let f: Fixture;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('the remaining paths that act on a group\'s devices reach the admitted devices in effect (#13950)', () => {
  it('the test switch is on for every case', () => {
    expect(reviewedGroupsExecute()).toBe(true);
  });

  for (const reader of ACTING_READERS) {
    describe(reader.name, () => {
      it('reaches exactly the admitted devices in effect: not a proposal, a dismissed or an out-of-site device', async () => {
        expect(await reader.run(f)).toEqual(['A', 'N']);
      });
      if (reader.ordinary) {
        const ordinary = reader.ordinary;
        it('an ordinary group reaches its stored members, an admission row adding no one', async () => {
          expect(await ordinary(f)).toEqual(['P', 'S', 'X']);
        });
      }
      if (reader.refused) {
        const refused = reader.refused;
        it('a refused group reaches nobody', async () => {
          expect(await refused(f)).toEqual([]);
        });
      }
    });
  }

  it('a device held back from a group\'s acting monitor falls to the next assignment that applies', async () => {
    for (const monitorId of [f.monitors.script, f.monitors.responding]) {
      const levels = Object.fromEntries(await Promise.all(Object.entries(f.d).map(async ([symbol, id]) => [symbol, await monitorLevel(id, monitorId)] as const)));
      expect(levels).toEqual({ P: 'organization', A: 'device_group', N: 'device_group', X: 'organization', S: 'organization' });
    }
  });

  it('a send to a refused group names it in the result', async () => {
    const result = await messageTargets(f, f.gCycle);
    expect(result.refusedGroups.map((group) => [group.id, group.reason])).toEqual([[f.gCycle, 'cycle']]);
  });

  it('a send to a reviewed group names no refusal', async () => {
    expect((await messageTargets(f, f.gReviewed)).refusedGroups).toEqual([]);
  });

  it('with reviewed groups not running, a send to a reviewed group reaches nobody and an ordinary group is unchanged', async () => {
    __setReviewedGroupsExecuteForTest(false);
    expect(await messageDevices(f, f.gReviewed)).toEqual([]);
    expect(await messageDevices(f, f.gStatic)).toEqual(['P', 'S', 'X']);
  });

  it('the heartbeat delivers a software policy\'s derived service watches to a device admitted through the group', async () => {
    const watched = await deviceScope(f.d, async (id) => {
      const opts = await beatOptions(f, id);
      return (await inOrg(f, () => resolveSoftwarePolicyServiceWatches(id, opts))).length > 0;
    });
    // A pre-filter: every device a group policy can reach (stored members and admitted devices in effect).
    expect(watched).toContain('N');
    expect(watched).toContain('A');
  });
});

describe('heartbeat execution-gated features through a partner-wide reviewed group (#13950)', () => {
  const pam = (opts?: DevicePolicySetOpts) => async (id: string) =>
    (await inOrg(f, () => buildPamConfigUpdate(id, { ...opts, orgId: f.orgId, skipCacheWrite: true }))).uacInterceptionEnabled;
  it('PAM and helper reach exactly the admitted devices in effect, from the beat\'s policy set and without one', async () => {
    expect(await deviceScope(f.pd, async (id) => pam(await beatOptions(f, id))(id))).toEqual(['A', 'N']);
    expect(await deviceScope(f.pd, pam())).toEqual(['A', 'N']);
    expect(await deviceScope(f.pd, async (id) => (await inOrg(f, () => resolveDeviceHelperSettings(id, undefined)))?.enabled === true)).toEqual(['A', 'N']);
    expect(await deviceScope(f.pd, async (id) => {
      const opts = await beatOptions(f, id);
      return (await inOrg(f, () => resolveDeviceHelperSettings(id, opts)))?.enabled === true;
    })).toEqual(['A', 'N']);
  });
  it('the beat\'s hierarchy names the partner group for a device admitted to it that the rule no longer matches', async () => {
    const hierarchy = await inOrg(f, () => loadDeviceHierarchy(f.pd.N));
    expect(hierarchy?.groupIds).toEqual([]);
    expect(hierarchy?.admittedGroupIds).toEqual([f.pgReviewed]);
  });
});

describe('monitors with replace inheritance (#13950)', () => {
  it('a device held back from the group\'s replacing policy takes the acting monitor from the next replacing policy', async () => {
    const levels = Object.fromEntries(await Promise.all(Object.entries(f.d).map(async ([symbol, id]) => [symbol, await monitorLevel(id, f.replaced)] as const)));
    expect(levels).toEqual({ P: 'organization', A: 'device_group', N: 'device_group', X: 'organization', S: 'organization' });
  });
});

describe('the heartbeat with reviewed groups not running (#13950)', () => {
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  it('loads no admitted group and gives a reviewed group\'s PAM and helper to no device, read either way', async () => {
    expect((await inOrg(f, () => loadDeviceHierarchy(f.d.N)))?.admittedGroupIds).toEqual([]);
    for (const read of [
      async (id: string) => {
        const opts = await beatOptions(f, id);
        return (await inOrg(f, () => buildPamConfigUpdate(id, { ...opts, orgId: f.orgId, skipCacheWrite: true }))).uacInterceptionEnabled;
      },
      async (id: string) => (await inOrg(f, () => buildPamConfigUpdate(id, { orgId: f.orgId, skipCacheWrite: true }))).uacInterceptionEnabled,
      async (id: string) => (await inOrg(f, () => resolveDeviceHelperSettings(id, undefined)))?.enabled === true,
    ]) {
      expect(await deviceScope(f.d, read)).toEqual([]);
    }
  });
});

describe('paths that only show, count or protect keep a group\'s stored members (#13950)', () => {
  it('monitors: a monitor that only detects reaches the stored members and the admitted devices in effect', async () => {
    const reached = await deviceScope(f.d, async (id) => (await monitorLevel(id, f.monitors.detecting)) === 'device_group');
    expect(reached).toEqual(['A', 'N', 'P', 'X']);
  });

  it('monitors: a refused group keeps its stored members under a monitor that only detects, and holds back the acting ones', async () => {
    expect(await monitorLevel(f.cycleOnly, f.monitors.detecting)).toBe('device_group');
    expect(await monitorLevel(f.cycleOnly, f.monitors.script)).toBe('organization');
    expect(await monitorLevel(f.cycleOnly, f.monitors.responding)).toBe('organization');
  });

  it('peripheral policy push list: every stored member is re-pushed (each device resolves its own policy)', async () => {
    const ids = await asSystem(() => resolvePeripheralPolicyStandaloneDeviceIds({
      orgId: f.orgId, partnerId: null, isActive: true, targetType: 'group', targetIds: { groupIds: [f.gReviewed] },
    }));
    expect(symbols(f.d, ids)).toEqual(['A', 'P', 'X']);
  });

  it('vendor updates (protective): the reviewed group\'s link covers its stored members', async () => {
    const links = await asSystem(() => resolveOemUpdatesLinksForDevices(Object.values(f.d)));
    expect(symbols(f.d, [...links].filter(([, l]) => l.assignedPolicyId === f.onGroup).map(([id]) => id))).toEqual(['A', 'P', 'X']);
  });

  it('backup SLA: compliance is measured over the stored members', async () => {
    const ids = await asSystem(() => resolveBackupSlaTargets({ orgId: f.orgId, targetDevices: [], targetGroups: [f.gReviewed] } as never));
    expect(symbols(f.d, ids)).toEqual(['A', 'P', 'X']);
  });
});
