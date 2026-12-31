/**
 * The role of a device with an agent, between its own reports and network
 * discovery, on real Postgres.
 *
 * Role filters of configuration policy assignments, dynamic groups and
 * per-role contract lines read the stored role. A device's own reports do not
 * move it into or out of a privileged role (services/agentReportedDeviceRole.ts),
 * and neither does a discovery scan's classification of its address: the
 * scan still records the asset, its type and the link, and leaves the
 * device's role as it is.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createTopologyTenant, orgContext } from './topology-fixtures';
import { withDbAccessContext } from '../../db';
import { devices, deviceNetwork, discoveredAssets, discoveryJobs, discoveryProfiles } from '../../db/schema';
import { resolveAgentReportedDeviceRole } from '../../services/agentReportedDeviceRole';
import { processResults } from '../../jobs/discoveryWorker';

const HOST_IP = '192.0.2.221';
const HOST_MAC = '02:00:00:00:0d:21';
const OTHER_MAC = '02:00:00:00:0d:99';

type Tenant = Awaited<ReturnType<typeof createTopologyTenant>>;
type RoleSource = 'auto' | 'manual' | 'discovery';

async function addDevice(t: Tenant, role: { deviceRole: string; deviceRoleSource: RoleSource }) {
  const [device] = await getTestDb().insert(devices).values({
    orgId: t.orgId, siteId: t.siteId, agentId: randomUUID(), hostname: `HOST-${randomUUID().slice(0, 6)}`, status: 'online',
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1',
    ...role,
  } as typeof devices.$inferInsert).returning();
  await getTestDb().insert(deviceNetwork).values({
    deviceId: device!.id, orgId: t.orgId, interfaceName: 'eth0', macAddress: HOST_MAC, ipAddress: HOST_IP,
  });
  return device!;
}

async function deviceRole(id: string) {
  const [row] = await getTestDb()
    .select({ deviceRole: devices.deviceRole, deviceRoleSource: devices.deviceRoleSource })
    .from(devices)
    .where(eq(devices.id, id));
  return row!;
}

/** The device's agent reports a role: the heartbeat's rule, applied to the stored row. */
async function agentReports(deviceId: string, reported: string) {
  const outcome = resolveAgentReportedDeviceRole(await deviceRole(deviceId), reported);
  if (outcome.kind === 'apply') {
    await getTestDb().update(devices).set({ deviceRole: outcome.deviceRole }).where(eq(devices.id, deviceId));
  }
}

async function scan(t: Tenant, host: { mac: string; assetType: string }) {
  const scope = { orgId: t.orgId, siteId: t.siteId };
  const [profile] = await getTestDb().insert(discoveryProfiles).values({ ...scope, name: 'role scan' }).returning();
  const [job] = await getTestDb().insert(discoveryJobs).values({ ...scope, profileId: profile!.id }).returning();
  await withDbAccessContext(orgContext(t.orgId), () => processResults({
    type: 'process-results', jobId: job!.id, profileId: profile!.id, ...scope,
    hosts: [{ ip: HOST_IP, mac: host.mac, assetType: host.assetType, methods: ['arp'] }],
    hostsScanned: 1, hostsDiscovered: 1,
  }));
  const assets = await getTestDb().select().from(discoveredAssets).where(eq(discoveredAssets.orgId, t.orgId));
  return assets.find((a) => a.ipAddress === HOST_IP)!;
}

describe("a device's role through its own reports and a discovery scan", () => {
  it('keeps the role it had through both steps', async () => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: 'workstation', deviceRoleSource: 'auto' });

    await agentReports(device.id, 'unknown');
    const afterReport = await deviceRole(device.id);
    const asset = await scan(t, { mac: HOST_MAC, assetType: 'server' });
    const afterScan = await deviceRole(device.id);

    expect({ afterReport, afterScan }).toEqual({
      afterReport: { deviceRole: 'workstation', deviceRoleSource: 'auto' },
      afterScan: { deviceRole: 'workstation', deviceRoleSource: 'auto' },
    });
    expect(asset).toMatchObject({ assetType: 'server', linkedDeviceId: device.id, linkSource: 'auto' });
  });
});

describe('discovery does not move a device with an agent into or out of the server role', () => {
  it.each<[string, RoleSource]>([
    ['unknown', 'auto'],
    ['workstation', 'discovery'],
    ['unknown', 'discovery'],
    ['workstation', 'manual'],
  ])('a server classification leaves the role %s (%s), and the asset is still recorded and linked', async (role, source) => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: role, deviceRoleSource: source });

    const asset = await scan(t, { mac: HOST_MAC, assetType: 'server' });

    expect(await deviceRole(device.id)).toEqual({ deviceRole: role, deviceRoleSource: source });
    expect(asset).toMatchObject({
      assetType: 'server', linkedDeviceId: device.id, linkSource: 'auto', approvalStatus: 'approved',
    });
  });

  it('a device on server keeps it when discovery classifies its address as another type', async () => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: 'server', deviceRoleSource: 'discovery' });

    const asset = await scan(t, { mac: HOST_MAC, assetType: 'workstation' });

    expect(await deviceRole(device.id)).toEqual({ deviceRole: 'server', deviceRoleSource: 'discovery' });
    expect(asset).toMatchObject({ assetType: 'workstation', linkedDeviceId: device.id });
  });

  it('a device on server keeps it when discovery drops the link of a server asset', async () => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: 'server', deviceRoleSource: 'discovery' });
    await getTestDb().insert(discoveredAssets).values({
      orgId: t.orgId, siteId: t.siteId, ipAddress: HOST_IP, macAddress: OTHER_MAC,
      assetType: 'server', approvalStatus: 'approved', linkedDeviceId: device.id, linkSource: 'auto',
    });

    const asset = await scan(t, { mac: OTHER_MAC, assetType: 'server' });

    expect(asset).toMatchObject({ linkedDeviceId: null, linkSource: null });
    expect(await deviceRole(device.id)).toEqual({ deviceRole: 'server', deviceRoleSource: 'discovery' });
  });

  it('an address with no device behind it is still recorded as a server', async () => {
    const t = await createTopologyTenant();

    expect(await scan(t, { mac: OTHER_MAC, assetType: 'server' }))
      .toMatchObject({ assetType: 'server', linkedDeviceId: null });
  });

  it.each<[string, RoleSource]>([
    ['unknown', 'auto'],
    ['workstation', 'discovery'],
  ])('a printer classification still sets the role printer on a device on %s (%s)', async (role, source) => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: role, deviceRoleSource: source });

    await scan(t, { mac: HOST_MAC, assetType: 'printer' });

    expect(await deviceRole(device.id)).toEqual({ deviceRole: 'printer', deviceRoleSource: 'discovery' });
  });

  it('an agent role still outranks a printer classification', async () => {
    const t = await createTopologyTenant();
    const device = await addDevice(t, { deviceRole: 'workstation', deviceRoleSource: 'auto' });

    await scan(t, { mac: HOST_MAC, assetType: 'printer' });

    expect(await deviceRole(device.id)).toEqual({ deviceRole: 'workstation', deviceRoleSource: 'auto' });
  });
});
