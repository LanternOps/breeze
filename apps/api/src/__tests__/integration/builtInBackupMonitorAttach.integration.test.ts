/**
 * #13261: the built-in backup continuity monitors ride along with backup.
 *
 * Owner decision 2026-12-04: when a policy gains a backup feature link, the
 * partner's built-in backup continuity monitors are attached to that policy's
 * monitors link. This is the one exception to "built-ins start unattached".
 * Existing tenants get the same result once, when the version 7 defaults are
 * provisioned: every policy that already carries a backup link gets them.
 *
 * Proves against real Postgres:
 *  (1) adding a backup link attaches both built-ins and a device under an
 *      assigned policy resolves them;
 *  (2) an existing monitors link keeps its items and inheritance and gains
 *      only what is missing;
 *  (3) a partner that deleted the built-ins gets nothing attached and no empty
 *      monitors link;
 *  (4) a policy copy reproduces its source instead of re-attaching;
 *  (5) the v6 -> v7 upgrade attaches the new defaults to every policy that
 *      already has a backup link (org-owned and partner-wide), and to nothing
 *      else.
 */
import './setup';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyFeatureLinks,
  configPolicyMonitors,
  configurationPolicies,
  devices,
  monitorDefinitions,
  partners,
} from '../../db/schema';
import {
  addFeatureLink,
  assignPolicy,
  createConfigPolicy,
  listFeatureLinks,
} from '../../services/configurationPolicy';
import { ensureBuiltInMonitorsForPartner } from '../../services/monitors/builtInMonitors';
import { BACKUP_CONTINUITY_BUILTIN_KEYS } from '../../services/monitors/builtInBackupMonitorAttach';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import { createOrganization, createPartner, createSite } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

const BACKUP_SETTINGS = { schedule: { frequency: 'daily', time: '03:00' } };

const createdPartnerIds: string[] = [];
const createdOrgIds: string[] = [];

afterEach(async () => {
  const partnerIds = [...new Set(createdPartnerIds)];
  const orgIds = [...new Set(createdOrgIds)];
  createdPartnerIds.length = 0;
  createdOrgIds.length = 0;
  await withDbAccessContext(SYSTEM_CTX, async () => {
    if (orgIds.length > 0) {
      await db.delete(devices).where(inArray(devices.orgId, orgIds));
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.orgId, orgIds));
    }
    if (partnerIds.length > 0) {
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.partnerId, partnerIds));
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.partnerId, partnerIds));
    }
  });
});

const sys = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

async function tenant() {
  const partner = await createPartner();
  createdPartnerIds.push(partner.id);
  const org = await createOrganization({ partnerId: partner.id });
  createdOrgIds.push(org.id);
  return { partner, org };
}

async function backupBuiltInIds(partnerId: string): Promise<string[]> {
  const rows = await sys(() =>
    db
      .select({ id: monitorDefinitions.id, key: monitorDefinitions.builtinKey })
      .from(monitorDefinitions)
      .where(and(
        eq(monitorDefinitions.partnerId, partnerId),
        inArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
      )),
  );
  return BACKUP_CONTINUITY_BUILTIN_KEYS
    .map((key) => rows.find((r) => r.key === key)?.id)
    .filter((id): id is string => !!id);
}

async function attachedMonitorIds(configPolicyId: string): Promise<string[]> {
  const rows = await sys(() =>
    db
      .select({ monitorId: configPolicyMonitors.monitorId })
      .from(configPolicyMonitors)
      .innerJoin(configPolicyFeatureLinks, eq(configPolicyMonitors.featureLinkId, configPolicyFeatureLinks.id))
      .where(eq(configPolicyFeatureLinks.configPolicyId, configPolicyId))
      .orderBy(configPolicyMonitors.sortOrder),
  );
  return rows.map((r) => r.monitorId);
}

async function monitorsLink(configPolicyId: string) {
  const links = await sys(() => listFeatureLinks(configPolicyId));
  return links.find((l) => l.featureType === 'monitors') ?? null;
}

describe('adding a backup link attaches the built-in backup monitors', () => {
  it('attaches both to an org policy and a device under it resolves them', async () => {
    const { partner, org } = await tenant();
    await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    const backupIds = await backupBuiltInIds(partner.id);
    expect(backupIds).toHaveLength(2);

    const site = await createSite({ orgId: org.id });
    const [device] = await sys(() =>
      db.insert(devices).values({
        orgId: org.id,
        siteId: site.id,
        agentId: `agent-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: '1.0',
        architecture: 'amd64',
        agentVersion: '1.0.0',
        status: 'online',
        deviceRole: 'workstation',
      }).returning(),
    );

    const policy = await sys(() => createConfigPolicy({ orgId: org.id }, { name: 'Backup' }, null));
    await sys(() => assignPolicy(policy.id, 'organization', org.id, 0, null));
    const link = await sys(() => addFeatureLink(policy.id, 'backup', null, BACKUP_SETTINGS));
    expect(link).toBeTruthy();

    expect(await attachedMonitorIds(policy.id)).toEqual(backupIds);
    expect(await monitorsLink(policy.id)).toMatchObject({ inlineSettings: { inheritance: 'cumulative' } });

    const resolution = await sys(() => resolveMonitorsForDevice(device!.id));
    expect(resolution.kind).toBe('resolved');
    const resolvedIds = resolution.kind === 'resolved' ? resolution.monitors.map((m) => m.monitorId) : [];
    for (const id of backupIds) expect(resolvedIds).toContain(id);
  });

  it('appends to an existing monitors link, keeping its items and replace inheritance', async () => {
    const { partner } = await tenant();
    await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    const backupIds = await backupBuiltInIds(partner.id);
    const [cpu] = await sys(() =>
      db.select({ id: monitorDefinitions.id }).from(monitorDefinitions)
        .where(and(eq(monitorDefinitions.partnerId, partner.id), eq(monitorDefinitions.builtinKey, 'cpu_high'))),
    );

    const policy = await sys(() => createConfigPolicy({ partnerId: partner.id }, { name: 'Partner backup' }, null));
    // Already attaches cpu and one of the backup monitors (disabled by the MSP).
    await sys(() => addFeatureLink(policy.id, 'monitors', null, {
      inheritance: 'replace',
      items: [
        { monitorId: cpu!.id, enabled: true, sortOrder: 0 },
        { monitorId: backupIds[0]!, enabled: false, sortOrder: 1 },
      ],
    }));

    await sys(() => addFeatureLink(policy.id, 'backup', null, BACKUP_SETTINGS));

    expect(await attachedMonitorIds(policy.id)).toEqual([cpu!.id, backupIds[0], backupIds[1]]);
    const link = await monitorsLink(policy.id);
    expect(link?.inlineSettings).toMatchObject({ inheritance: 'replace' });
    const items = (link?.inlineSettings as { items: Array<{ monitorId: string; enabled: boolean }> }).items;
    // The MSP's disabled attachment is left as they set it.
    expect(items.find((i) => i.monitorId === backupIds[0])?.enabled).toBe(false);
  });

  it('attaches nothing, and creates no monitors link, when the partner deleted the built-ins', async () => {
    const { partner, org } = await tenant();
    await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    await sys(() =>
      db.delete(monitorDefinitions).where(and(
        eq(monitorDefinitions.partnerId, partner.id),
        inArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
      )),
    );
    const policy = await sys(() => createConfigPolicy({ orgId: org.id }, { name: 'Backup' }, null));
    await sys(() => addFeatureLink(policy.id, 'backup', null, BACKUP_SETTINGS));
    expect(await monitorsLink(policy.id)).toBeNull();
  });

  it('does not re-attach when the caller opts out (policy copy reproduces its source)', async () => {
    const { partner, org } = await tenant();
    await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    const policy = await sys(() => createConfigPolicy({ orgId: org.id }, { name: 'Copy target' }, null));
    await sys(() =>
      addFeatureLink(policy.id, 'backup', null, BACKUP_SETTINGS, undefined, undefined, { skipBuiltInBackupMonitors: true }),
    );
    expect(await monitorsLink(policy.id)).toBeNull();
  });
});

describe('v7 upgrade attaches the backup defaults to policies that already back up', () => {
  it('attaches to every existing backup policy (org and partner-wide) and nothing else, once', async () => {
    const { partner, org } = await tenant();
    await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    // Production shape before this change: a v6 partner with no backup built-ins.
    await sys(async () => {
      await db.delete(monitorDefinitions).where(and(
        eq(monitorDefinitions.partnerId, partner.id),
        inArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
      ));
      await db.update(partners)
        .set({ settings: sql`jsonb_set(${partners.settings}, '{builtInMonitors,version}', '6'::jsonb)` })
        .where(eq(partners.id, partner.id));
    });

    const orgBackup = await sys(() => createConfigPolicy({ orgId: org.id }, { name: 'Org backup' }, null));
    const partnerBackup = await sys(() => createConfigPolicy({ partnerId: partner.id }, { name: 'Partner backup' }, null));
    const noBackup = await sys(() => createConfigPolicy({ orgId: org.id }, { name: 'No backup' }, null));
    // Seeded as rows, as they exist in production today (no hook ran for them).
    await sys(async () => {
      await db.insert(configPolicyFeatureLinks).values([
        { configPolicyId: orgBackup.id, featureType: 'backup', inlineSettings: {} },
        { configPolicyId: partnerBackup.id, featureType: 'backup', inlineSettings: {} },
      ]);
    });

    // Another MSP's backup policies (org-owned and partner-wide) must never be
    // touched by this partner's upgrade.
    const other = await tenant();
    const otherOrgBackup = await sys(() => createConfigPolicy({ orgId: other.org.id }, { name: 'Other org backup' }, null));
    const otherPartnerBackup = await sys(() => createConfigPolicy({ partnerId: other.partner.id }, { name: 'Other MSP backup' }, null));
    await sys(async () => {
      await db.insert(configPolicyFeatureLinks).values([
        { configPolicyId: otherOrgBackup.id, featureType: 'backup', inlineSettings: {} },
        { configPolicyId: otherPartnerBackup.id, featureType: 'backup', inlineSettings: {} },
      ]);
    });

    const result = await sys(() => ensureBuiltInMonitorsForPartner(partner.id));
    expect(result.monitorIds).toHaveLength(2);
    expect(await monitorsLink(otherOrgBackup.id)).toBeNull();
    expect(await monitorsLink(otherPartnerBackup.id)).toBeNull();
    const backupIds = await backupBuiltInIds(partner.id);
    expect(backupIds).toHaveLength(2);

    expect(await attachedMonitorIds(orgBackup.id)).toEqual(backupIds);
    expect(await attachedMonitorIds(partnerBackup.id)).toEqual(backupIds);
    expect(await monitorsLink(noBackup.id)).toBeNull();

    // A second run is a no-op: nothing is re-attached after the MSP detaches.
    await sys(() => db.delete(configPolicyMonitors).where(eq(configPolicyMonitors.monitorId, backupIds[1]!)));
    expect(await sys(() => ensureBuiltInMonitorsForPartner(partner.id))).toEqual({ provisioned: false, monitorIds: [] });
    expect(await attachedMonitorIds(orgBackup.id)).toEqual([backupIds[0]]);
  });
});
