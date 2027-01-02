/**
 * Software that a Security agents setting installs is left alone on the devices
 * where the setting is in force (#15430, wave A8), on real Postgres: in the
 * preview, in Remediate, in the automatic uninstall and when a queued uninstall
 * is delivered. The routes, the jobs, the claim and the resolver are the real ones.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Makes the read of the settings fail in the database, as a real failure would.
const settings = vi.hoisted(() => ({ fail: false }));
vi.mock('../../services/softwareManagedTitles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareManagedTitles')>();
  return {
    ...actual,
    managedSoftwareOnDevices: async (...args: Parameters<typeof actual.managedSoftwareOnDevices>) => {
      if (settings.fail) await (await import('../../db')).db.execute(sql`select 1 / 0`);
      return actual.managedSoftwareOnDevices(...args);
    },
  };
});

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, devices, softwareCatalog, softwareComplianceStatus,
  softwareInventory, softwarePolicies, softwareRemediationRequests,
} from '../../db/schema';
import { getSoftwareComplianceQueue, processCheckPolicy, shutdownSoftwareComplianceWorker } from '../../jobs/softwareComplianceWorker';
import { getSoftwareRemediationQueue, processRemediateDevice, shutdownSoftwareRemediationWorker } from '../../jobs/softwareRemediationWorker';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import '../../services/deviceActionCommandRevalidation';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { closeRedis } from '../../services/redis';
import { managedTitlesInOrg } from '../../services/softwareManagedTitles';
import { createDevice, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';
import { LIST_EDITOR, seedListAnswersWorld, type ListAnswersWorld } from './softwareListAnswers.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const GUARD = { name: 'Guard Agent 7', vendor: 'Guard', version: '7.0' };
const OTHER = { name: 'Guard Toolbar', vendor: 'Toolbar Vendor', version: '1.0' };

let w: ListAnswersWorld;
let orgId: string;
/** At the site where the setting is in force, and at the other one. */
let managedDevice: string;
let plainDevice: string;
let policyId: string;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  settings.fail = false;
  for (const method of ['warn', 'log', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  w = await seedListAnswersWorld([...LIST_EDITOR, { resource: 'devices', action: 'execute' }]);
  orgId = w.a.organization.id;
  managedDevice = (await createDevice({ orgId, siteId: w.siteA1.id })).id;
  plainDevice = (await createDevice({ orgId, siteId: w.siteA2.id })).id;
  for (const deviceId of [managedDevice, plainDevice]) {
    await getTestDb().insert(softwareInventory).values([GUARD, OTHER].map((title) => ({ deviceId, orgId, ...title, lastSeen: new Date() })));
  }
  // The wildcard denial, removing by itself.
  policyId = await denial();
  await getSoftwareRemediationQueue().obliterate({ force: true });
  await getSoftwareComplianceQueue().obliterate({ force: true });
});
afterAll(async () => {
  await shutdownSoftwareRemediationWorker();
  await shutdownSoftwareComplianceWorker();
  await closeRedis();
});

type Owner = { orgId: string } | { partnerId: string };
type Target = { level: 'partner' | 'organization' | 'site'; targetId: string };
async function config(
  owner: Owner, target: Target, link: { featureType: 'software_policy' | 'security_agents'; featurePolicyId?: string }, agents: unknown[] = [],
) {
  const [row] = await getTestDb().insert(configurationPolicies)
    .values({ ...owner, name: `Config ${randomUUID().slice(0, 8)}`, status: 'active' }).returning();
  const [made] = await getTestDb().insert(configPolicyFeatureLinks).values({
    configPolicyId: row!.id, ...link, ...(link.featureType === 'security_agents' ? { inlineSettings: { version: 1, agents } } : {}),
  }).returning();
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: row!.id, ...target });
  return { linkId: made!.id, name: row!.name };
}
async function denial() {
  const [policy] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Denials ${randomUUID().slice(0, 8)}`, mode: 'blocklist', enforceMode: true, rules: { software: [{ name: 'Guard*', autoRemove: true }] },
  }).returning();
  await config({ orgId }, { level: 'organization', targetId: orgId }, { featureType: 'software_policy', featurePolicyId: policy!.id });
  return policy!.id;
}
/** The setting, with the policy that is generated from it, in force at the first site. */
async function manage(
  owner: Owner = { orgId }, target: Target = { level: 'site', targetId: w.siteA1.id }, vendor?: { catalogId: string; platforms?: string[] },
) {
  const { linkId, name } = await config(owner, target, { featureType: 'security_agents' },
    vendor ? [{ vendor: 'huntress', enabled: true, ...(vendor.platforms ? { platforms: vendor.platforms } : {}) }] : []);
  await getTestDb().insert(softwarePolicies).values({
    ...owner, name: `Security agents: ${name}`, mode: 'allowlist', managedByLinkId: linkId, enforceMode: true, isActive: true,
    remediationOptions: { autoInstall: true, autoUninstall: false },
    rules: { software: [{ name: 'Guard Agent*', ...(vendor ? { catalogId: vendor.catalogId } : {}) }], allowUnknown: true },
  });
  return name;
}

/** 501 devices with only the managed title come first by name; two others after them. */
async function crowd() {
  const rows = await getTestDb().insert(devices).values(Array.from({ length: 502 }, (_, i) => ({
    orgId, siteId: i < 501 ? w.siteA1.id : w.siteA2.id, agentId: randomUUID(), hostname: `a-${String(i).padStart(4, '0')}`,
    osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
  }))).returning({ id: devices.id, siteId: devices.siteId });
  await getTestDb().insert(softwareComplianceStatus).values([...rows, { id: plainDevice }].map(({ id }) => ({
    deviceId: id, policyId, status: 'violation' as const, lastChecked: new Date(), violations: [{ type: 'unauthorized' as const, software: GUARD, severity: 'high' as const }],
  })) as never);
  return rows;
}

async function pass() {
  const [policy] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  await asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: policy!.generation }));
}
const automatic = (deviceId: string) => asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId, deviceId, trigger: 'auto' } as never));
const uninstalls = async (deviceId: string) => (await getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'software_uninstall'))).orderBy(asc(deviceCommands.createdAt)));
const removed = async (deviceId: string) => (await uninstalls(deviceId)).map(({ payload }) => (payload as { name: string }).name).sort();
const statusOf = async (deviceId: string) => (await getTestDb().select().from(softwareComplianceStatus)
  .where(and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.deviceId, deviceId))))[0]!;
const findings = async (deviceId: string) => ((await statusOf(deviceId)).violations as Array<{ software?: { name: string } }>).map((v) => v.software?.name).sort();
async function call(path: string, body?: unknown) {
  const app = new Hono();
  app.route('/software-policies', softwarePoliciesRoutes);
  const res = await app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${w.a.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const MANAGED_NOTE = expect.objectContaining({ softwareName: GUARD.name, message: expect.stringMatching(/Breeze manages it/) });

describe('a wildcard denial leaves the managed title alone', () => {
  runDb('in the automatic uninstall, only on the devices where the setting installs it, and the finding stays', async () => {
    await manage();
    await pass();
    for (const deviceId of [managedDevice, plainDevice]) await automatic(deviceId);
    expect(await removed(managedDevice)).toEqual([OTHER.name]);
    expect(await removed(plainDevice)).toEqual([GUARD.name, OTHER.name]);
    expect(await findings(managedDevice)).toEqual([GUARD.name, OTHER.name]);
    expect((await statusOf(managedDevice)).remediationErrors).toContainEqual(MANAGED_NOTE);
  });

  runDb('with nothing else to remove, no attempt is counted and the row says why', async () => {
    await manage();
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
    await pass();
    // Successful uninstalls of other titles have used attempts; with nothing left to remove the count starts again.
    await getTestDb().update(softwareComplianceStatus).set({ uninstallRemediationAttempts: 4 }).where(eq(softwareComplianceStatus.deviceId, managedDevice));
    await automatic(managedDevice);
    expect(await removed(managedDevice)).toEqual([]);
    expect(await statusOf(managedDevice)).toMatchObject({
      status: 'violation', remediationStatus: 'none', uninstallRemediationAttempts: 0, lastRemediationAttempt: null, remediationErrors: [MANAGED_NOTE],
    });
  });

  runDb('in Remediate: the preview says that Breeze manages it, and an order that names it leaves it', async () => {
    await getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: 'Guard*' }] } }).where(eq(softwarePolicies.id, policyId));
    await manage();
    await pass();
    const { body: preview } = await call(`/software-policies/${policyId}/remediate/preview`);
    expect(preview.managedByBreeze).toEqual([{ deviceId: managedDevice, titles: [expect.objectContaining(GUARD)] }]);
    expect(preview).toMatchObject({ deviceCount: 2, uninstallCount: 3, titleCount: 3, totalTargetDevices: 2, capped: false });
    const titlesOf = (deviceId: string) => preview.targets.find((target: any) => target.deviceId === deviceId).titles.map((t: any) => t.name).sort();
    expect(titlesOf(managedDevice)).toEqual([OTHER.name]);
    expect(titlesOf(plainDevice)).toEqual([GUARD.name, OTHER.name]);

    const all = [managedDevice, plainDevice].map((deviceId) => ({ deviceId, titles: [GUARD, OTHER] }));
    expect((await call(`/software-policies/${policyId}/remediate`, { targets: all })).status).toBe(200);
    for (const order of await getTestDb().select().from(softwareRemediationRequests)) {
      await asSystem(() => processRemediateDevice({
        type: 'remediate-device', policyId, deviceId: order.deviceId, trigger: 'manual', manualRequestId: order.id,
      }));
    }
    expect(await removed(managedDevice)).toEqual([OTHER.name]);
    expect(await removed(plainDevice)).toEqual([GUARD.name, OTHER.name]);
    expect((await statusOf(managedDevice)).remediationErrors).toContainEqual(MANAGED_NOTE);
  });

  runDb('a device with only managed findings is no target of the preview', async () => {
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
    await manage();
    await pass();
    const { body } = await call(`/software-policies/${policyId}/remediate/preview`);
    expect(body).toMatchObject({ deviceIds: [plainDevice], totalTargetDevices: 1, capped: false, managedByBreeze: [{ deviceId: managedDevice }] });
  });

  runDb('devices with only managed findings do not take the places of the others, and the total is right', async () => {
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
    await manage();
    const rows = await crowd();
    const { body } = await call(`/software-policies/${policyId}/remediate/preview`);
    expect([...body.deviceIds].sort()).toEqual([plainDevice, ...rows.filter((row) => row.siteId === w.siteA2.id).map((row) => row.id)].sort());
    expect(body).toMatchObject({ deviceCount: 2, totalTargetDevices: 2, capped: false });
    expect(body.managedByBreeze).toHaveLength(500);
  });

  runDb('a pass queues nothing for a device with only managed findings, and ends a give-up for them', async () => {
    await manage();
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
    const queued = async () => (await getSoftwareRemediationQueue().getJobs(['waiting', 'delayed', 'prioritized'])).map((job) => (job.data as { deviceId: string }).deviceId);
    for (let i = 0; i < 2; i += 1) {
      await pass();
      expect(await queued()).toEqual([plainDevice]);
      expect(await statusOf(managedDevice)).toMatchObject({ status: 'violation', remediationStatus: 'none' });
      await getTestDb().update(softwareComplianceStatus).set({ remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 })
        .where(eq(softwareComplianceStatus.deviceId, managedDevice));
    }
    await pass();
    expect(await statusOf(managedDevice)).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });
    expect(await findings(managedDevice)).toEqual([GUARD.name]);
  });

  runDb('a pass that cannot read the settings queues nothing, and still stores the findings', async () => {
    settings.fail = true;
    await pass();
    expect(await getSoftwareRemediationQueue().getJobCountByTypes('waiting', 'delayed', 'prioritized')).toBe(0);
    for (const deviceId of [managedDevice, plainDevice]) expect(await findings(deviceId)).toEqual([GUARD.name, OTHER.name]);
    settings.fail = false;
    await pass();
    expect(await getSoftwareRemediationQueue().getJobCountByTypes('waiting', 'delayed', 'prioritized')).toBe(2);
  });

  runDb('a setting for Windows keeps nothing on a Mac', async () => {
    const [item] = await getTestDb().insert(softwareCatalog)
      .values({ orgId, name: 'Guard Agent', vendor: 'Guard', integrationProvider: 'huntress' } as never).returning({ id: softwareCatalog.id });
    await getTestDb().update(softwareInventory).set({ catalogId: item!.id }).where(eq(softwareInventory.name, GUARD.name));
    const mac = (await createDevice({ orgId, siteId: w.siteA1.id })).id;
    await getTestDb().update(devices).set({ osType: 'macos' }).where(eq(devices.id, mac));
    await getTestDb().insert(softwareInventory).values({ deviceId: mac, orgId, ...GUARD, catalogId: item!.id, lastSeen: new Date() });
    await manage(undefined, undefined, { catalogId: item!.id, platforms: ['windows'] });
    await pass();
    for (const deviceId of [managedDevice, mac]) await automatic(deviceId);
    expect(await removed(managedDevice)).toEqual([OTHER.name]);
    expect(await removed(mac)).toEqual([GUARD.name]);
  });

  describe('an order without a list of titles', () => {
    const orders = async () => Object.fromEntries((await getTestDb().select().from(softwareRemediationRequests))
      .map((order) => [order.deviceId, (order.titles as Array<{ name: string }>).map((title) => title.name).sort()]));

    runDb.each([['deviceIds alone', true], ['nothing', false]])('with %s leaves the managed titles out', async (_what, named) => {
      await manage();
      await pass();
      const { status, body } = await call(`/software-policies/${policyId}/remediate`, named ? { deviceIds: [managedDevice, plainDevice] } : {});
      expect(status).toBe(200);
      expect(body).toMatchObject({ titleCount: 3, withoutTitles: 0 });
      expect(await orders()).toEqual({ [managedDevice]: [OTHER.name], [plainDevice]: [GUARD.name, OTHER.name] });
    });

    runDb('for a device with only managed titles writes no order and says why', async () => {
      await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
      await manage();
      await pass();
      const { body } = await call(`/software-policies/${policyId}/remediate`, { deviceIds: [managedDevice] });
      expect(body).toMatchObject({ queued: 0, titleCount: 0, withoutTitles: 1, message: expect.stringMatching(/Breeze manages/) });
      expect(await orders()).toEqual({});
    });

    runDb('devices with only managed titles take no place among the 500', async () => {
      await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, OTHER.name));
      await manage();
      await crowd();
      const { body } = await call(`/software-policies/${policyId}/remediate`, {});
      expect(body.deviceIds).toHaveLength(2);
      expect(body.deviceIds).toContain(plainDevice);
      expect(Object.values(await orders())).toEqual([[GUARD.name], [GUARD.name]]);
    });
  });

  const claim = async (deviceId: string, system = false) => {
    const agentId = await deviceAgentId(deviceId);
    const context: DbAccessContext = { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: w.a.partner.id };
    const run = () => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }, 10, 'agent', undefined,
      { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 });
    return (system ? await withSystemDbAccessContext(run) : await withDbAccessContext(context, run)).map((c) => (c.payload as { name: string }).name).sort();
  };
  for (const [leg, system] of [['heartbeat', false], ['push', true]] as const) {
    for (const wide of [false, true]) {
      runDb(`at delivery, when the ${wide ? 'partner-wide ' : ''}managed policy is switched on after the denial (${leg})`, async () => {
        await pass();
        for (const deviceId of [managedDevice, plainDevice]) await automatic(deviceId);
        expect(await removed(managedDevice)).toEqual([GUARD.name, OTHER.name]);
        await manage(wide ? { partnerId: w.a.partner.id } : { orgId });
        expect(await claim(managedDevice, system)).toEqual([OTHER.name]);
        expect(await claim(plainDevice, system)).toEqual([GUARD.name, OTHER.name]);
        const kept = (await uninstalls(managedDevice)).find(({ payload }) => (payload as { name: string }).name === GUARD.name)!;
        expect(kept).toMatchObject({ status: 'cancelled', result: { reason: 'removal_no_longer_applies', error: expect.stringMatching(/Breeze manages/) } });
      });
    }
  }
});

describe('managedTitlesInOrg', () => {
  const context = (scope: 'partner' | 'organization'): DbAccessContext => ({
    scope, orgId: scope === 'partner' ? null : orgId, accessibleOrgIds: [orgId, w.orgB.id],
    accessiblePartnerIds: scope === 'partner' ? [w.a.partner.id] : [], userId: w.a.user.id, currentPartnerId: w.a.partner.id,
  });
  const ask = (scope: 'partner' | 'organization', of = orgId) =>
    withDbAccessContext(context(scope), async () => [...await managedTitlesInOrg(of, [GUARD, OTHER])].map(([key, value]) => [key.includes('toolbar') ? 'other' : 'guard', value]));

  runDb('names the setting of the organization, and a partner-wide one only for the partner', async () => {
    expect(await ask('partner')).toEqual([]);
    const own = await manage();
    expect(await ask('organization')).toEqual([['guard', { configPolicyName: own }]]);
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.targetId, w.siteA1.id));
    expect(await ask('partner')).toEqual([]);
    const wide = await manage({ partnerId: w.a.partner.id }, { level: 'partner', targetId: w.a.partner.id });
    expect(await ask('partner')).toEqual([['guard', { configPolicyName: wide }]]);
    expect(await ask('organization')).toEqual([['guard', { configPolicyName: null }]]);
    // No device there yet.
    expect(await ask('partner', w.orgB.id)).toEqual([]);
  });
});
