/**
 * "Is a monitor watching the devices here?" against real Postgres, in the
 * caller's own row-level scope: an empty alert list is only "all clear" when
 * the answer is yes. Both directions are lies when wrong, so each case below
 * goes through the same resolver that the alert sweep uses.
 */
import './setup';
import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  alertRules, alertTemplates, configPolicyAssignments, configPolicyFeatureLinks, configPolicyMonitors,
  configurationPolicies, deviceGroupMemberships, deviceGroups, devices, monitorDefinitions,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { MONITOR_COVERAGE_CANDIDATES, readMonitorCoverage } from '../../services/monitors/monitorCoverage';
import { createOrganization, createPartner, createSite } from './db-utils';

const SYSTEM: DbAccessContext = { scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null };
const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM, fn);

type Level = 'partner' | 'organization' | 'site' | 'device_group' | 'device';

async function addDevices(orgId: string, siteId: string, count = 1, over: Partial<typeof devices.$inferInsert> = {}) {
  return system(() => db.insert(devices).values(Array.from({ length: count }, () => ({
    orgId, siteId, agentId: `agent-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`, osType: 'windows' as const,
    osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online' as const, deviceRole: 'workstation', ...over,
  }))).returning());
}

async function addMonitor(owner: { orgId?: string; partnerId?: string }, over: Partial<typeof monitorDefinitions.$inferInsert> = {}) {
  const [row] = await system(() => db.insert(monitorDefinitions).values({
    orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null, name: `m-${randomUUID().slice(0, 8)}`,
    kind: 'disk', condition: { operator: 'gt', value: 80 }, severity: 'high', ...over,
  }).returning());
  return row!;
}

async function addPolicy(
  owner: { orgId?: string; partnerId?: string },
  monitors: Array<{ id: string; enabled?: boolean }>,
  targets: Array<{ level: Level; targetId: string; roleFilter?: string[] }>,
  over: { status?: 'active' | 'inactive'; parentPolicyId?: string; inheritance?: 'cumulative' | 'replace'; noLink?: boolean } = {},
) {
  return system(async () => {
    const [policy] = await db.insert(configurationPolicies).values({
      orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null, name: `p-${randomUUID().slice(0, 8)}`,
      status: over.status ?? 'active', parentPolicyId: over.parentPolicyId ?? null,
    }).returning();
    if (!over.noLink) {
      const [link] = await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id, featureType: 'monitors', inlineSettings: { inheritance: over.inheritance ?? 'cumulative' },
      }).returning();
      for (const { id, enabled = true } of monitors) {
        await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId: id, enabled });
      }
    }
    for (const target of targets) await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, ...target });
    return policy!;
  });
}

async function addOrg(partnerId: string, deviceCount = 1) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  const rows = deviceCount > 0 ? await addDevices(org.id, site.id, deviceCount) : [];
  return { id: org.id, siteId: site.id, devices: rows };
}

/** Reads as a person of these organizations, in the row-level scope that the request would have. */
async function coverage(
  who: { partnerId: string; orgIds: string[]; scope?: 'organization' | 'partner'; allowedSiteIds?: string[] },
  query: Parameters<typeof readMonitorCoverage>[1] = {},
) {
  const scope = who.scope ?? 'partner';
  const orgId = scope === 'organization' ? who.orgIds[0]! : null;
  const auth = {
    scope, orgId, partnerId: who.partnerId, partnerOrgAccess: scope === 'partner' ? 'all' : undefined,
    accessibleOrgIds: who.orgIds, allowedSiteIds: who.allowedSiteIds,
    orgCondition: (column: Parameters<AuthContext['orgCondition']>[0]) => inArray(column, who.orgIds),
    canAccessOrg: (id: string) => who.orgIds.includes(id),
  } as unknown as AuthContext;
  const rows = await withDbAccessContext({
    scope, orgId, accessibleOrgIds: who.orgIds, accessiblePartnerIds: scope === 'partner' ? [who.partnerId] : [],
    userId: null, currentPartnerId: who.partnerId,
  }, () => readMonitorCoverage(auth, query));
  return Object.fromEntries(rows.map(({ orgId: id, watched }) => [id, watched]));
}

describe('readMonitorCoverage (real Postgres)', () => {
  it('answers for each organization with devices, and for no other', async () => {
    const partner = await createPartner();
    const [watched, bare, empty, hidden] = [await addOrg(partner.id), await addOrg(partner.id), await addOrg(partner.id, 0), await addOrg(partner.id)];
    const monitor = await addMonitor({ partnerId: partner.id });
    await addPolicy({ partnerId: partner.id }, [monitor], [{ level: 'organization', targetId: watched.id }]);
    const who = { partnerId: partner.id, orgIds: [watched.id, bare.id, empty.id] };
    expect(await coverage(who)).toEqual({ [watched.id]: 'yes', [bare.id]: 'no' });
    expect(await coverage(who, { orgId: bare.id })).toEqual({ [bare.id]: 'no' });
    expect(Object.keys(await coverage(who))).not.toContain(hidden.id);
  });

  it('a policy for all organizations watches every one of them, also for a person of one', async () => {
    const partner = await createPartner();
    const [a, b] = [await addOrg(partner.id), await addOrg(partner.id)];
    const monitor = await addMonitor({ partnerId: partner.id });
    await addPolicy({ partnerId: partner.id }, [monitor], [{ level: 'partner', targetId: partner.id }]);
    expect(await coverage({ partnerId: partner.id, orgIds: [a.id, b.id] })).toEqual({ [a.id]: 'yes', [b.id]: 'yes' });
    expect(await coverage({ partnerId: partner.id, orgIds: [b.id], scope: 'organization' })).toEqual({ [b.id]: 'yes' });
  });

  it.each([
    ['the policy is inactive', { status: 'inactive' as const }, {}, true, ['workstation']],
    ['the attachment is switched off', {}, {}, false, null],
    ['the monitor is switched off', {}, { enabled: false }, true, null],
    ['the policy is for servers only', {}, {}, true, ['server']],
  ])('is no when %s', async (_name, policy, definition, enabled, roleFilter) => {
    const partner = await createPartner();
    const org = await addOrg(partner.id);
    const monitor = await addMonitor({ orgId: org.id }, definition);
    await addPolicy({ orgId: org.id }, [{ id: monitor.id, enabled }], [{ level: 'organization', targetId: org.id, ...(roleFilter ? { roleFilter } : {}) }], policy);
    expect(await coverage({ partnerId: partner.id, orgIds: [org.id] })).toEqual({ [org.id]: 'no' });
  });

  it('is no when a closer policy switches the monitor off on every device', async () => {
    const partner = await createPartner();
    const org = await addOrg(partner.id);
    const monitor = await addMonitor({ partnerId: partner.id });
    await addPolicy({ partnerId: partner.id }, [monitor], [{ level: 'partner', targetId: partner.id }]);
    await addPolicy({ orgId: org.id }, [{ id: monitor.id, enabled: false }], [{ level: 'site', targetId: org.siteId }]);
    expect(await coverage({ partnerId: partner.id, orgIds: [org.id] })).toEqual({ [org.id]: 'no' });
  });

  it('follows a parent policy, a site, a group and a single device', async () => {
    const partner = await createPartner();
    const [child, site, group, device] = [await addOrg(partner.id), await addOrg(partner.id), await addOrg(partner.id), await addOrg(partner.id, 2)];
    const monitor = await addMonitor({ partnerId: partner.id });
    const parent = await addPolicy({ partnerId: partner.id }, [monitor], []);
    await addPolicy({ orgId: child.id }, [], [{ level: 'organization', targetId: child.id }], { parentPolicyId: parent.id, noLink: true });
    await addPolicy({ orgId: site.id }, [monitor], [{ level: 'site', targetId: site.siteId }]);
    const groupId = await system(async () => {
      const [row] = await db.insert(deviceGroups).values({ orgId: group.id, name: 'Some', type: 'static' }).returning();
      await db.insert(deviceGroupMemberships).values({ groupId: row!.id, deviceId: group.devices[0]!.id, orgId: group.id });
      return row!.id;
    });
    await addPolicy({ orgId: group.id }, [monitor], [{ level: 'device_group', targetId: groupId }]);
    await addPolicy({ orgId: device.id }, [monitor], [{ level: 'device', targetId: device.devices[1]!.id }]);
    const orgIds = [child.id, site.id, group.id, device.id];
    expect(await coverage({ partnerId: partner.id, orgIds })).toEqual(Object.fromEntries(orgIds.map((id) => [id, 'yes'])));
  });

  it('looks only at the sites of the person, and at the site that is asked for', async () => {
    const partner = await createPartner();
    const org = await addOrg(partner.id);
    const other = await createSite({ orgId: org.id });
    await addDevices(org.id, other.id);
    const monitor = await addMonitor({ orgId: org.id });
    await addPolicy({ orgId: org.id }, [monitor], [{ level: 'site', targetId: org.siteId }]);
    const who = { partnerId: partner.id, orgIds: [org.id], scope: 'organization' as const };
    expect(await coverage(who)).toEqual({ [org.id]: 'yes' });
    expect(await coverage({ ...who, allowedSiteIds: [other.id] })).toEqual({ [org.id]: 'no' });
    expect(await coverage(who, { siteId: other.id })).toEqual({ [org.id]: 'no' });
    expect(await coverage({ ...who, allowedSiteIds: [other.id] }, { siteId: org.siteId })).toEqual({});
    expect(await coverage({ ...who, allowedSiteIds: [] })).toEqual({});
  });

  it('leaves out decommissioned devices', async () => {
    const partner = await createPartner();
    const org = await addOrg(partner.id, 0);
    await addDevices(org.id, org.siteId, 1, { status: 'decommissioned' });
    expect(await coverage({ partnerId: partner.id, orgIds: [org.id] })).toEqual({});
  });

  it('says that it is not known when more devices would have to be looked at than it looks at', async () => {
    const partner = await createPartner();
    const org = await addOrg(partner.id, MONITOR_COVERAGE_CANDIDATES + 1);
    const monitor = await addMonitor({ partnerId: partner.id });
    await addPolicy({ partnerId: partner.id }, [monitor], [{ level: 'partner', targetId: partner.id }]);
    await addPolicy({ orgId: org.id }, [{ id: monitor.id, enabled: false }], [{ level: 'organization', targetId: org.id }]);
    expect(await coverage({ partnerId: partner.id, orgIds: [org.id] })).toEqual({ [org.id]: 'unknown' });
  });

  it('counts a standalone alert rule that reaches a device, and none that Breeze keeps for itself', async () => {
    const partner = await createPartner();
    const [ruled, builtIn] = [await addOrg(partner.id), await addOrg(partner.id)];
    await system(async () => {
      for (const [org, isBuiltIn] of [[ruled, false], [builtIn, true]] as const) {
        const [template] = await db.insert(alertTemplates).values({
          orgId: isBuiltIn ? null : org.id, name: `t-${randomUUID().slice(0, 8)}`, conditions: {}, severity: 'high',
          titleTemplate: 't', messageTemplate: 'm', isBuiltIn,
        }).returning();
        await db.insert(alertRules).values({ orgId: org.id, templateId: template!.id, name: 'r', targetType: 'org', targetId: org.id, isActive: true });
      }
    });
    const who = { partnerId: partner.id, orgIds: [ruled.id, builtIn.id] };
    expect(await coverage(who)).toEqual({ [ruled.id]: 'yes', [builtIn.id]: 'no' });
    expect(await coverage(who, { recommendedOnly: true })).toEqual({ [ruled.id]: 'no', [builtIn.id]: 'no' });
  });

  it('recommendedOnly asks for the built-in monitors, without those that a backup brings along', async () => {
    const partner = await createPartner();
    const [own, backup, builtIn] = [await addOrg(partner.id), await addOrg(partner.id), await addOrg(partner.id)];
    const keys = [[own, null], [backup, 'backup_missed'], [builtIn, 'disk_full']] as const;
    for (const [org, builtinKey] of keys) {
      const monitor = await addMonitor({ partnerId: partner.id }, { builtinKey });
      await addPolicy({ partnerId: partner.id }, [monitor], [{ level: 'organization', targetId: org.id }]);
    }
    const who = { partnerId: partner.id, orgIds: keys.map(([org]) => org.id) };
    expect(await coverage(who)).toEqual({ [own.id]: 'yes', [backup.id]: 'yes', [builtIn.id]: 'yes' });
    expect(await coverage(who, { recommendedOnly: true })).toEqual({ [own.id]: 'no', [backup.id]: 'no', [builtIn.id]: 'yes' });
  });
});
