import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  backupConfigs, backupJobs, backupProviderConnections, backupProviderCustomers, backupProviderDevices, backupSnapshots, devices,
} from '../../db/schema';
import {
  configPolicyAssignments, configPolicyBackupSettings, configPolicyFeatureLinks, configurationPolicies,
} from '../../db/schema/configurationPolicies';
import { backupRoutes } from '../../routes/backup';
import { currentDestinationIdentity } from '../../services/backupDestinationHealth';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

/**
 * GET /backup/overdue-devices: the whole set behind the overdue list of the
 * overview, through the real authentication, permission and database context.
 * Two organizations, each with a backup policy on every device; one person who
 * sees the whole first organization and one who sees a single site of it.
 */
type Row = { id: string; name: string; lastBackup: string | null };
type Read = (path: string) => Promise<{ status: number; body: any }>;

const app = new Hono().route('/backup', backupRoutes);
const SITE_1 = 112;
const SITE_2 = 13;

async function seedOrg(partnerId: string, perSite: number[]) {
  const db = getTestDb();
  const { id: orgId } = await createOrganization({ partnerId });
  const sites: { id: string; devices: string[] }[] = [];
  for (const count of perSite) {
    const { id } = await createSite({ orgId, name: `Site ${randomUUID().slice(0, 8)}` });
    const rows = await db.insert(devices).values(Array.from({ length: count }, (_, n) => ({
      orgId, siteId: id, agentId: randomUUID(), hostname: `host-${id.slice(0, 4)}-${n}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
    }))).returning({ id: devices.id });
    sites.push({ id, devices: rows.map((row) => row.id) });
  }
  const [config] = await db.insert(backupConfigs)
    .values({ orgId, name: 'Store', type: 'file', provider: 'local', providerConfig: {} }).returning();
  const [policy] = await db.insert(configurationPolicies).values({ orgId, name: randomUUID(), status: 'active' }).returning();
  const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
  await db.insert(configPolicyBackupSettings).values({ orgId, featureLinkId: link!.id, destinationConfigId: config!.id, backupMode: 'file' });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId });
  return { partnerId, orgId, configId: config!.id, linkId: link!.id, sites };
}

/** A backup; one of an hour ago means that the device is not overdue any more. */
async function backUp(org: Awaited<ReturnType<typeof seedOrg>>, deviceId: string, hoursAgo = 1) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000);
  const snapshotId = randomUUID();
  const key = { orgId: org.orgId, deviceId, configId: org.configId };
  const [job] = await getTestDb().insert(backupJobs).values({
    ...key, featureLinkId: org.linkId, type: 'scheduled', status: 'completed', snapshotId, createdAt: at, startedAt: at, completedAt: at,
  }).returning();
  await getTestDb().insert(backupSnapshots).values({ ...key, jobId: job!.id, snapshotId, timestamp: at } as typeof backupSnapshots.$inferInsert);
}

async function reader(partnerId: string, orgId: string, siteIds: string[] | null, more: { resource: string; action: string }[] = []): Promise<Read> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: 'backup', action: 'read' }, { resource: 'devices', action: 'read' }, ...more]);
  const user = await createUser({ partnerId, orgId, email: `u-${randomUUID()}@example.com` });
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) {
    await getTestDb().execute(sql`
      UPDATE organization_users SET site_ids = ARRAY[${sql.join(siteIds.map((id) => sql`${id}`), sql`, `)}]::uuid[]
      WHERE user_id = ${user.id} AND org_id = ${orgId}
    `);
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return async (path) => {
    const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

async function readAll(read: Read, limit = 100) {
  const rows: Row[] = [];
  let total = Infinity;
  for (let offset = 0; offset < total; offset += limit) {
    const { status, body } = await read(`/backup/overdue-devices?limit=${limit}&offset=${offset}`);
    expect(status).toBe(200);
    expect(body.data.length).toBeLessThanOrEqual(limit);
    total = body.pagination.total;
    rows.push(...body.data);
  }
  return { rows, total };
}

describe('GET /backup/overdue-devices', () => {
  let a: Awaited<ReturnType<typeof seedOrg>>;
  let b: Awaited<ReturnType<typeof seedOrg>>;
  let whole: Read;
  let oneSite: Read;

  beforeEach(async () => {
    const { id: partnerId } = await createPartner();
    a = await seedOrg(partnerId, [SITE_1, SITE_2]);
    b = await seedOrg(partnerId, [6]);
    whole = await reader(partnerId, a.orgId, null);
    oneSite = await reader(partnerId, a.orgId, [a.sites[1]!.id]);
  });

  it('gives every overdue device of the organization once, in pages, beginning with those of the overview', async () => {
    const all = a.sites.flatMap((site) => site.devices);
    const { rows, total } = await readAll(whole);
    expect(total).toBe(SITE_1 + SITE_2);
    expect(rows.map((row) => row.id)).toEqual([...all].sort());
    // Every page names its devices, not only the first.
    expect(rows.every((row) => row.name.startsWith('host-'))).toBe(true);

    const overview = (await whole('/backup/dashboard')).body.data;
    expect(overview.overdueTotal).toBe(total);
    expect(overview.overdueDevices).toEqual(rows.slice(0, 20));
    // The same rows for another size of the pages.
    expect((await readAll(whole, 30)).rows).toEqual(rows);
  });

  it('leaves out a device whose backup is up to date', async () => {
    const done = a.sites[0]!.devices[0]!;
    await backUp(a, done);
    const { rows, total } = await readAll(whole);
    expect(total).toBe(SITE_1 + SITE_2 - 1);
    expect(rows.map((row) => row.id)).not.toContain(done);
  });

  it('gives a person limited to one site the devices of that site, as the overview does', async () => {
    const { rows, total } = await readAll(oneSite);
    expect(rows.map((row) => row.id)).toEqual([...a.sites[1]!.devices].sort());
    expect(total).toBe(SITE_2);
    expect((await oneSite('/backup/dashboard')).body.data.overdueTotal).toBe(SITE_2);
  });

  it('puts the devices that can start now first, longest overdue first, then the offline ones, then the running ones', async () => {
    const [ready, older, never, running, ...offline] = b.sites[0]!.devices as [string, string, string, string, ...string[]];
    const db = getTestDb();
    await db.update(devices).set({ status: 'online' }).where(inArray(devices.id, [ready, older, never, running]));
    await backUp(b, ready, 20 * 24);
    await backUp(b, older, 40 * 24);
    await db.insert(backupJobs).values({
      orgId: b.orgId, deviceId: running, configId: b.configId, featureLinkId: b.linkId, type: 'scheduled', status: 'running',
    });
    const read = await reader(a.partnerId, b.orgId, null);
    const { body } = await read('/backup/overdue-devices');
    expect(body.data.map((row: Row) => row.id)).toEqual([never, older, ready, ...[...offline].sort(), running]);
    expect(body.data.at(-1)).toMatchObject({ online: true, running: true, canStart: false });
    expect(body.counts).toEqual({ ready: 3, offline: 2, running: 1, blocked: 0 });
  });

  it('gives up to 500 devices for one request', async () => {
    const { status, body } = await whole('/backup/overdue-devices?limit=500');
    expect(status).toBe(200);
    expect(body.data).toHaveLength(SITE_1 + SITE_2);
    expect((await whole('/backup/overdue-devices?limit=501')).status).toBe(400);
  });

  it('refuses an organization that is not the one of the person, as the overview does', async () => {
    const orgReader = await reader(a.partnerId, a.orgId, null, [{ resource: 'organizations', action: 'read' }]);
    expect((await orgReader('/backup/overdue-devices')).status).toBe(200);
    const overview = await orgReader(`/backup/dashboard?orgId=${b.orgId}`);
    const devicesRead = await orgReader(`/backup/overdue-devices?orgId=${b.orgId}`);
    expect(devicesRead.status).toBe(overview.status);
    expect([400, 403]).toContain(devicesRead.status);
    expect(devicesRead.body?.data).toBeUndefined();
  });

  it('never gives the devices of another organization', async () => {
    const other = new Set(b.sites[0]!.devices);
    expect((await readAll(whole)).rows.some((row) => other.has(row.id))).toBe(false);
    const asked = await whole(`/backup/overdue-devices?orgId=${b.orgId}`);
    expect(asked.status).toBeGreaterThanOrEqual(400);
    expect(asked.body?.data).toBeUndefined();
  });
});

describe('GET /backup/dashboard for an organization without a backup policy', () => {
  it('counts the device that a connected provider covers, and says that nothing is backed up only without one', async () => {
    const db = getTestDb();
    const { id: partnerId } = await createPartner();
    const seed = async () => {
      const { id: orgId } = await createOrganization({ partnerId });
      const { id: siteId } = await createSite({ orgId });
      const [device] = await db.insert(devices).values({
        orgId, siteId, agentId: randomUUID(), hostname: 'srv', osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
      }).returning();
      const read = await reader(partnerId, orgId, null);
      return { orgId, deviceId: device!.id, coverage: async () => (await read('/backup/dashboard')).body.data.coverage };
    };
    const atVendor = await seed();
    const nowhere = await seed();
    const [connection] = await db.insert(backupProviderConnections)
      .values({ partnerId, provider: 'cove', name: 'Cove', credentialsEncrypted: 'enc:test', vendorRootId: '1', vendorRootName: 'Root' }).returning();
    const [customer] = await db.insert(backupProviderCustomers).values({
      connectionId: connection!.id, partnerId, vendorCustomerId: '2', vendorCustomerName: 'Acme', orgId: atVendor.orgId, mappingSource: 'manual',
    }).returning();
    await db.insert(backupProviderDevices).values({
      connectionId: connection!.id, partnerId, orgId: atVendor.orgId, customerId: customer!.id, provider: 'cove',
      vendorDeviceId: '3', vendorDeviceName: 'SRV', breezeDeviceId: atVendor.deviceId, status: 'completed', lastSuccessAt: new Date(), lastSessionAt: new Date(),
    });

    expect(await atVendor.coverage()).toEqual({ protectedDevices: 1, nothingBackedUp: false });
    expect(await nowhere.coverage()).toEqual({ protectedDevices: 0, nothingBackedUp: true });
  });
});

// The same people and organizations: each number or entry of the overview
// against the list behind it.
describe('the overview and what its parts open', () => {
  let a: Awaited<ReturnType<typeof seedOrg>>;
  let b: Awaited<ReturnType<typeof seedOrg>>;
  let whole: Read;
  let oneSite: Read;
  let noDevice: Read;

  beforeEach(async () => {
    const { id: partnerId } = await createPartner();
    a = await seedOrg(partnerId, [2, 2]);
    b = await seedOrg(partnerId, [1]);
    whole = await reader(partnerId, a.orgId, null);
    oneSite = await reader(partnerId, a.orgId, [a.sites[1]!.id]);
    noDevice = await reader(partnerId, a.orgId, [(await createSite({ orgId: a.orgId, name: 'Site without a device' })).id]);
  });

  const overviewOf = async (read: Read) => (await read('/backup/dashboard')).body.data;

  it('counts as snapshots what the list of snapshots shows, for each person', async () => {
    const [first, second] = a.sites.map((site) => site.devices);
    await backUp(a, first![0]!);
    await backUp(a, second![0]!);
    await backUp(a, second![0]!, 30);
    await backUp(b, b.sites[0]!.devices[0]!);
    // A part of a first backup that is not finished: its files can be restored, so it is listed.
    const part = async (deviceId: string, metadata: object | null) => {
      const snapshotId = randomUUID();
      const key = { orgId: a.orgId, deviceId, configId: a.configId };
      const [job] = await getTestDb().insert(backupJobs)
        .values({ ...key, featureLinkId: a.linkId, type: 'scheduled', status: 'checkpointed', snapshotId }).returning();
      await getTestDb().insert(backupSnapshots)
        .values({ ...key, jobId: job!.id, snapshotId, timestamp: new Date(), coverageKind: 'seed_checkpoint', metadata } as typeof backupSnapshots.$inferInsert);
    };
    await part(first![1]!, null);
    await part(second![1]!, null);
    // A part of a later backup, which nobody can restore from.
    await part(second![0]!, { privateSeedCheckpoint: true });

    for (const [read, count, covered] of [[whole, 5, 2], [oneSite, 3, 1], [noDevice, 0, 0]] as const) {
      const { totals, coverage } = await overviewOf(read);
      const listed = (await read('/backup/snapshots')).body.data;
      expect(listed).toHaveLength(count);
      expect(totals.snapshots).toBe(count);
      // A device with only a part of its first backup is not protected.
      expect(coverage.protectedDevices).toBe(covered);
    }
  });

  it('names the device of an entry that needs attention, and never one of another site or organization', async () => {
    const db = getTestDb();
    const at = new Date(Date.now() - 3_600_000);
    const fail = (org: typeof a, deviceId: string) => db.insert(backupJobs).values({
      orgId: org.orgId, deviceId, configId: org.configId, featureLinkId: org.linkId, type: 'scheduled', status: 'failed',
      errorLog: 'timeout', createdAt: at, startedAt: at, completedAt: at,
    });
    const [first, second] = a.sites.map((site) => site.devices);
    for (const deviceId of [first![0]!, second![0]!]) await fail(a, deviceId);
    await fail(b, b.sites[0]!.devices[0]!);

    const [connection] = await db.insert(backupProviderConnections).values({
      partnerId: a.partnerId, provider: 'cove', name: 'Cove', credentialsEncrypted: 'enc:test', vendorRootId: '1000', vendorRootName: 'Root',
    }).returning();
    const [customer] = await db.insert(backupProviderCustomers).values({
      connectionId: connection!.id, partnerId: a.partnerId, orgId: a.orgId, vendorCustomerId: 'c1', vendorCustomerName: 'Customer', mappingSource: 'manual',
    }).returning();
    await db.insert(backupProviderDevices).values([['VENDOR-1', first![1]!], ['VENDOR-2', second![1]!], ['VENDOR-3', null]].map(([name, breezeDeviceId]) => ({
      connectionId: connection!.id, partnerId: a.partnerId, orgId: a.orgId, customerId: customer!.id, provider: 'cove' as const,
      vendorDeviceId: String(name), vendorDeviceName: String(name), breezeDeviceId, status: 'failed' as const,
    })));

    const devicesOf = async (read: Read) => (await overviewOf(read)).attentionItems
      .map((item: { deviceId?: string; deviceName?: string }) => [item.deviceId, item.deviceName]);
    const hostOf = (site: number) => `host-${a.sites[site]!.id.slice(0, 4)}-0`;
    const sorted = (items: unknown[][]) => items.map((item) => JSON.stringify(item)).sort();
    expect(sorted(await devicesOf(whole))).toEqual(sorted([
      [first![0]!, hostOf(0)], [second![0]!, hostOf(1)], [first![1]!, 'VENDOR-1'], [second![1]!, 'VENDOR-2'],
      // No device here: nothing to open.
      [undefined, undefined],
    ]));
    expect(sorted(await devicesOf(oneSite))).toEqual(sorted([[second![0]!, hostOf(1)], [second![1]!, 'VENDOR-2']]));
    expect(await devicesOf(noDevice)).toEqual([]);
    const text = JSON.stringify((await overviewOf(oneSite)).attentionItems);
    for (const foreign of [...first!, 'VENDOR-1', 'VENDOR-3', hostOf(0), ...b.sites[0]!.devices]) expect(text).not.toContain(foreign);
  });
});

describe('GET /backup/attention-items', () => {
  type Entry = { id: string; kind?: string; deviceId?: string };
  const STORE_403 = 'upload failed: storage session: storage answered status 403';
  let a: Awaited<ReturnType<typeof seedOrg>>;
  let b: Awaited<ReturnType<typeof seedOrg>>;
  let whole: Read;
  let oneSite: Read;

  async function failLast(org: typeof a, deviceIds: string[]) {
    const [config] = await getTestDb().select().from(backupConfigs).where(eq(backupConfigs.id, org.configId));
    const storageIdentity = currentDestinationIdentity(config!.provider, config!.providerConfig);
    const at = new Date(Date.now() - 3_600_000);
    await getTestDb().insert(backupJobs).values(deviceIds.map((deviceId) => ({
      orgId: org.orgId, deviceId, configId: org.configId, featureLinkId: org.linkId, type: 'scheduled' as const, status: 'failed' as const,
      errorLog: STORE_403, storageIdentity, createdAt: at, startedAt: at, completedAt: at,
    })));
  }

  /** Failed workloads at a vendor; without a device here they are nobody's of a single site. */
  async function failAtVendor(org: typeof a, deviceIds: (string | null)[]) {
    const db = getTestDb();
    const key = { partnerId: org.partnerId, provider: 'cove' as const };
    const [connection] = await db.insert(backupProviderConnections)
      .values({ ...key, name: randomUUID(), credentialsEncrypted: 'enc:test', vendorRootId: randomUUID(), vendorRootName: 'Root' }).returning();
    const [customer] = await db.insert(backupProviderCustomers).values({
      connectionId: connection!.id, partnerId: org.partnerId, orgId: org.orgId, vendorCustomerId: 'c', vendorCustomerName: 'Customer', mappingSource: 'manual',
    }).returning();
    await db.insert(backupProviderDevices).values(deviceIds.map((breezeDeviceId, n) => ({
      ...key, connectionId: connection!.id, orgId: org.orgId, customerId: customer!.id,
      vendorDeviceId: String(n), vendorDeviceName: `VENDOR-${n}`, breezeDeviceId, status: 'failed' as const,
    })));
  }

  async function everyEntry(read: Read, limit: number) {
    const rows: Entry[] = [];
    let last: any;
    for (let offset = 0; offset === 0 || offset < last.pagination.total; offset += limit) {
      const { status, body } = await read(`/backup/attention-items?limit=${limit}&offset=${offset}`);
      expect(status).toBe(200);
      expect(body.attentionError).toBe(false);
      last = body;
      rows.push(...body.data);
    }
    return { rows, total: last.pagination.total as number, atLeast: last.attentionTotalIsMinimum as boolean };
  }
  const overviewOf = async (read: Read) => (await read('/backup/dashboard')).body.data;

  beforeEach(async () => {
    const { id: partnerId } = await createPartner();
    a = await seedOrg(partnerId, [24, 4]);
    b = await seedOrg(partnerId, [3]);
    whole = await reader(partnerId, a.orgId, null);
    oneSite = await reader(partnerId, a.orgId, [a.sites[1]!.id]);
    for (const site of a.sites) await failLast(a, site.devices.slice(1));
    await failLast(b, b.sites[0]!.devices);
    await failAtVendor(b, [null]);
  });

  it('gives as many entries as the overview says, the same first ones, for a whole organization and for one site of it', async () => {
    await failAtVendor(a, [a.sites[0]!.devices[0]!, a.sites[1]!.devices[0]!, null]);
    // The destination, the devices whose backup failed, and the vendor's workloads.
    for (const [read, failed, atVendor] of [[whole, 23 + 3, 3], [oneSite, 3, 1]] as const) {
      const { rows, total, atLeast } = await everyEntry(read, 10);
      const overview = await overviewOf(read);
      expect(overview).toMatchObject({ attentionError: false, attentionTotalIsMinimum: false });
      expect([total, atLeast]).toEqual([overview.attentionTotal, false]);
      expect(total).toBe(1 + failed + atVendor);
      expect(new Set(rows.map((row) => row.id)).size).toBe(total);
      expect(rows.slice(0, 20)).toEqual(overview.attentionItems);
      expect(rows[0]!.kind).toBe('destination_failing');
      // The same entries in the same order for another size of the pages.
      expect((await everyEntry(read, 100)).rows).toEqual(rows);
    }
  });

  it('goes on where the overview stops counting the entries of a provider', async () => {
    await failAtVendor(a, Array.from({ length: 45 }, () => null));
    const overview = await overviewOf(whole);
    expect(overview).toMatchObject({ attentionTotal: 1 + 26 + 20, attentionTotalIsMinimum: true });
    expect(await everyEntry(whole, 25)).toMatchObject({ total: 1 + 26 + 45, atLeast: false });
  });

  it('never gives an entry of another site or organization', async () => {
    await failAtVendor(a, [a.sites[0]!.devices[0]!, null]);
    const text = JSON.stringify((await everyEntry(oneSite, 100)).rows);
    for (const id of [...a.sites[0]!.devices, ...b.sites[0]!.devices, b.configId]) expect(text).not.toContain(id);
    expect(text).not.toContain('VENDOR-');
    const ofWhole = JSON.stringify((await everyEntry(whole, 100)).rows);
    for (const id of [...b.sites[0]!.devices, b.configId]) expect(ofWhole).not.toContain(id);

    const asked = await whole(`/backup/attention-items?orgId=${b.orgId}`);
    expect(asked.status).toBe((await whole(`/backup/dashboard?orgId=${b.orgId}`)).status);
    expect([400, 403]).toContain(asked.status);
    expect(asked.body?.data).toBeUndefined();
  });
});
