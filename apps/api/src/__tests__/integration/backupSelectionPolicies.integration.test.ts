/**
 * The backup policies read for many devices at once are the ones the resolver
 * finds for each device alone, also where assignments point across tenants:
 * a policy never reaches a device of another organization or partner.
 *
 * Random tenants, seeded. Real Postgres, in the system context and as a user of
 * one organization.
 */
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configurationPolicies, deviceGroupMemberships, deviceGroups, devices, organizations, partners, sites,
} from '../../db/schema';
import { coveredSelections, loadDeviceBackupPolicies } from '../../services/backupSelectionPolicies';
import { resolveBackupConfigForDevice } from '../../services/featureConfigResolver';
import { addBackupPolicy, addDestination, addDevice, FILES, HYPER_V, seedRetentionTenant, SQL_SERVER } from './backupRetentionFixtures';

const SEED = 77237;
const WORLDS = 3;

let x = SEED;
const random = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; };
const pick = <T>(...values: T[]): T => values[Math.floor(random() * values.length)]!;
const chance = (p: number) => random() < p;

type Tenant = { partnerId: string; orgId: string; siteId: string; groupId: string; configId: string; deviceIds: string[]; parked: boolean };

/** Writes what the ordinary checks refuse: rows that point across tenants. */
const unchecked = (fn: (tx: Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0]) => Promise<unknown>) =>
  getTestDb().transaction(async tx => { await tx.execute(sql`set local session_replication_role = replica`); await fn(tx); });

async function world(): Promise<{ tenants: Tenant[]; policyIds: string[] }> {
  const db = getTestDb();
  const tenants: Tenant[] = [];
  for (let p = 0; p < 3; p++) {
    const [partner] = await db.insert(partners).values({ name: `P${p}`, slug: `p-${randomUUID()}`, type: 'msp', plan: 'pro', status: 'active' }).returning();
    for (let o = 0; o < 3; o++) {
      const [org] = await db.insert(organizations).values({ partnerId: partner!.id, name: `O${o}`, slug: `o-${randomUUID()}`, type: 'customer', status: 'active', currencyCode: 'USD' }).returning();
      const [site] = await db.insert(sites).values({ orgId: org!.id, name: 'S' }).returning();
      const [group] = await db.insert(deviceGroups).values({ orgId: org!.id, siteId: site!.id, name: 'G', type: 'static' }).returning();
      const at = { orgId: org!.id, siteId: site!.id };
      const deviceIds: string[] = [];
      for (let d = 0; d < 4; d++) {
        const id = await addDevice(at, { osType: pick('windows', 'linux', 'macos'), deviceRole: pick('server', 'workstation') });
        deviceIds.push(id);
        if (chance(0.5)) await db.insert(deviceGroupMemberships).values({ deviceId: id, groupId: group!.id, orgId: org!.id });
      }
      tenants.push({ ...at, partnerId: partner!.id, groupId: group!.id, configId: await addDestination(at, { isDefault: chance(0.6) }), deviceIds, parked: o === 2 });
    }
  }
  const owners: Array<{ id: string; orgId: string | null; partnerId: string }> = [];
  for (let i = 0; i < 30; i++) {
    const owner = pick(...tenants);
    const partnerWide = chance(0.4);
    const { policyId: id } = await addBackupPolicy({ ...owner, deviceId: owner.deviceIds[0]! }, {
      partnerWide, destination: partnerWide || chance(0.4) ? null : owner.configId, status: pick('active', 'active', 'active', 'inactive', 'archived'),
      selections: chance(0.3) ? null : pick<Record<string, unknown>>(FILES, { ...FILES, ...SQL_SERVER }, HYPER_V, {}), assign: null,
    });
    owners.push({ id, orgId: partnerWide ? null : owner.orgId, partnerId: owner.partnerId });
  }
  const policyIds = owners.map(owner => owner.id);
  // Policies that inherit the backup link of their parent.
  for (let i = 0; i < 8; i++) {
    const parent = pick(...owners);
    const orgId = parent.orgId ?? pick(...tenants.filter(tenant => tenant.partnerId === parent.partnerId)).orgId;
    const [child] = await db.insert(configurationPolicies).values({ orgId, name: `C${randomUUID()}`, status: pick('active', 'inactive'), parentPolicyId: parent.id }).returning();
    policyIds.push(child!.id);
  }
  // The order of two assignments made at the same moment is open.
  let made = Date.now() - 86_400_000;
  await unchecked(async tx => {
    for (const configPolicyId of policyIds) for (let k = 0; k < 2; k++) {
      const to = pick(...tenants);
      const targets = { device: pick(...to.deviceIds), device_group: to.groupId, site: to.siteId, organization: to.orgId, partner: to.partnerId };
      const level = pick('device', 'device', 'device_group', 'site', 'organization', 'partner') as keyof typeof targets;
      await tx.insert(configPolicyAssignments).values({
        configPolicyId, level, targetId: targets[level], priority: pick(0, 0, 1), createdAt: new Date(made += 1000),
        osFilter: chance(0.2) ? [pick('windows', 'linux')] : null, roleFilter: chance(0.1) ? [pick('server', 'workstation')] : null,
      }).onConflictDoNothing();
    }
    await tx.execute(sql`update organizations set type = 'unassigned_pool' where id in ${tenants.filter(tenant => tenant.parked).map(tenant => tenant.orgId)}`);
  });
  return { tenants, policyIds };
}

const brief = (policy: { featureLinkId: string; configId: string | null; settings: unknown } | null | undefined) =>
  policy ? { featureLinkId: policy.featureLinkId, configId: policy.configId, settings: policy.settings } : null;

it('reads for each device what the resolver finds, within its tenant', async () => {
  const seen = { inForce: 0, paused: 0, partnerWide: 0, misdirected: 0 };
  for (let w = 0; w < WORLDS; w++) {
    const { tenants, policyIds } = await world();
    const compare = async (ids: string[], visible: Set<string>) => {
      const loaded = await loadDeviceBackupPolicies(ids);
      expect([...loaded.keys()].sort()).toEqual(ids.filter(id => visible.has(id)).sort());
      for (const id of ids) {
        const policy = await resolveBackupConfigForDevice(id);
        expect(brief(loaded.get(id)?.inForce)).toEqual(brief(policy));
        if (policy) seen.inForce++;
        if (policy?.settings?.partnerId) seen.partnerWide++;
        if (loaded.has(id)) expect(loaded.get(id)!.inUse).toBe(!tenants.find(tenant => tenant.deviceIds.includes(id))!.parked);
      }
      return loaded;
    };
    const all = tenants.flatMap(tenant => tenant.deviceIds);
    const loaded = await withSystemDbAccessContext(() => compare(all, new Set(all)));
    for (const tenant of [tenants[0]!, tenants[2]!, tenants[4]!]) {
      const strangers = pick(...tenants.filter(other => other !== tenant)).deviceIds;
      await withDbAccessContext({
        scope: 'organization', orgId: tenant.orgId, accessibleOrgIds: [tenant.orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: tenant.partnerId,
      }, () => compare([...tenant.deviceIds, ...strangers], new Set(tenant.deviceIds)));
    }
    // Paused policies are the ones that apply once they, and only they, are active.
    await getTestDb().execute(sql`update configuration_policies set status = case status when 'inactive' then 'active' else 'archived' end::config_policy_status
      where id in ${policyIds}`);
    await withSystemDbAccessContext(async () => {
      for (const id of all) {
        const paused = loaded.get(id)!.paused;
        expect(brief(paused[0])).toEqual(brief(await resolveBackupConfigForDevice(id)));
        seen.paused += paused.length;
      }
    });
    const assigned = await getTestDb().select().from(configPolicyAssignments)
      .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyAssignments.configPolicyId)).where(inArray(configPolicyAssignments.configPolicyId, policyIds));
    seen.misdirected += assigned.filter(({ config_policy_assignments: a, configuration_policies: policy }) => {
      const to = tenants.find(tenant => [tenant.siteId, tenant.groupId, tenant.orgId, ...tenant.deviceIds].includes(a.targetId));
      return to && (policy.orgId ? policy.orgId !== to.orgId : policy.partnerId !== to.partnerId);
    }).length;
  }
  // The generator must reach what is compared.
  expect(seen.inForce).toBeGreaterThan(20);
  expect(seen.partnerWide).toBeGreaterThan(5);
  expect(seen.paused).toBeGreaterThan(5);
  expect(seen.misdirected).toBeGreaterThan(50);
}, 120_000);

it('covers every device of a large organization, and none that is parked', async () => {
  const t = await seedRetentionTenant();
  await addBackupPolicy(t, { assign: { level: 'organization', targetId: t.orgId } });
  const deviceIds = Array.from({ length: 1_100 }, () => randomUUID());
  for (let i = 0; i < deviceIds.length; i += 550) {
    await getTestDb().insert(devices).values(deviceIds.slice(i, i + 550).map(id => ({
      id, orgId: t.orgId, siteId: t.siteId, agentId: `a-${id}`, hostname: `h-${id}`, osType: 'windows' as const, osVersion: '11',
      architecture: 'x86_64', agentVersion: '0', status: 'online' as const,
    })));
  }
  const selections = deviceIds.map(deviceId => ({ deviceId, configId: t.configId, backupMode: 'file' as const }));
  const covered = () => withSystemDbAccessContext(async () => (await coveredSelections(selections)).length);
  expect(await covered()).toBe(1_100);
  await unchecked(tx => tx.execute(sql`update organizations set type = 'unassigned_pool' where id = ${t.orgId}`));
  expect(await covered()).toBe(0);
});
