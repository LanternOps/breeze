/**
 * `GET /backup/mssql/chains` and the device names of `GET /backup/mssql/instances`
 * on real Postgres, through the real auth middleware.
 *
 * The backups are recorded by the service that records a device's answer
 * (applyBackupCommandResultToJob), so the stored chains and snapshots are the
 * ones the product writes, not rows shaped for this test.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import type { MssqlBackupChainsAnswer } from '@breeze/shared';

import { withSystemDbAccessContext } from '../../db';
import { backupChains, backupConfigs, backupJobs, backupSnapshots, devices, organizationUsers, sqlInstances } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { mssqlRoutes } from '../../routes/backup/mssql';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/backup', mssqlRoutes);
  return app;
}

async function addDevice(orgId: string, siteId: string, hostname: string, displayName: string | null = null) {
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, hostname, displayName, agentId: randomUUID(),
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
  }).returning({ id: devices.id });
  return device!.id;
}

async function addConfig(orgId: string) {
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId, name: `config-${randomUUID()}`, type: 'file', provider: 'local', providerConfig: {},
  }).returning({ id: backupConfigs.id });
  return config!.id;
}

type Target = { orgId: string; deviceId: string; configId: string; instance?: string; database?: string };

/** Records one finished backup and returns the id of its snapshot row. */
async function backUp(target: Target, type: 'full' | 'differential', at: string, databaseBackupLsn?: string) {
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: target.orgId, configId: target.configId, deviceId: target.deviceId, status: 'running', startedAt: new Date(at),
    // The time that a device reports is held to the life of the job.
    createdAt: new Date(at),
  }).returning({ id: backupJobs.id });
  const snapshotId = `snap-${job!.id}`;
  const applied = await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
    jobId: job!.id,
    orgId: target.orgId,
    deviceId: target.deviceId,
    resultStatus: 'completed',
    result: {
      snapshotId,
      filesBackedUp: 1,
      bytesBackedUp: 2048,
      metadata: {
        backupKind: 'mssql_database',
        instance: target.instance ?? 'MSSQLSERVER',
        database: target.database ?? 'AppDb',
        backupSubtype: type,
        ...(databaseBackupLsn ? { databaseBackupLsn } : {}),
      },
      snapshot: { id: snapshotId, timestamp: at, size: 2048, files: [] },
    },
  }));
  expect(applied.applied).toBe(true);
  return applied.snapshotDbId!;
}

afterEach(async () => {
  // backup_chains names backup_snapshots, so the chains go first.
  const db = getTestDb();
  await db.delete(backupChains);
  await db.delete(backupSnapshots);
  await db.delete(backupJobs);
});

async function chains(client: IntegrationTestClient, query = ''): Promise<MssqlBackupChainsAnswer> {
  const res = await client.get(`/backup/mssql/chains${query}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json() as Promise<MssqlBackupChainsAnswer>;
}

async function seed() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const app = buildApp();
  const own = await createIntegrationTestClient(app);
  const other = await createIntegrationTestClient(app);
  const { organization, site } = own.env;
  const secondSite = await createSite({ orgId: organization.id });
  const configId = await addConfig(organization.id);
  const healthyDevice = await addDevice(organization.id, site.id, 'sql-01', 'Accounts server');
  const brokenDevice = await addDevice(organization.id, secondSite.id, 'sql-02');
  const healthy = { orgId: organization.id, deviceId: healthyDevice, configId };
  const broken = { orgId: organization.id, deviceId: brokenDevice, configId };

  const full = await backUp(healthy, 'full', '2026-03-30T01:00:00.000Z', '100');
  const differential = await backUp(healthy, 'differential', '2026-03-31T02:00:00.000Z', '100');
  // The same instance and database on another device, without a full backup.
  const orphan = await backUp(broken, 'differential', '2026-03-31T04:00:00.000Z', '900');

  const otherConfig = await addConfig(other.env.organization.id);
  const otherDevice = await addDevice(other.env.organization.id, other.env.site.id, 'sql-other');
  const otherFull = await backUp(
    { orgId: other.env.organization.id, deviceId: otherDevice, configId: otherConfig }, 'full', '2026-04-01T00:00:00.000Z',
  );
  return { own, other, secondSite, healthy, broken, healthyDevice, brokenDevice, otherDevice, full, differential, orphan, otherFull };
}

runDb('lists the chains of one organization, broken first, each with its own backups', async () => {
  const f = await seed();
  const answer = await chains(f.own);

  expect(answer.snapshotsPerChain).toBe(10);
  expect(answer.data).toEqual([
    expect.objectContaining({
      deviceId: f.brokenDevice,
      deviceName: 'sql-02',
      database: 'AppDb',
      instance: 'MSSQLSERVER',
      isActive: false,
      health: 'broken',
      continuity: 'missing_full_backup',
      lastBackupAt: '2026-03-31T04:00:00.000Z',
      lastBackupType: 'differential',
      lastFullBackupAt: null,
      fullSnapshotId: null,
      snapshots: [{ id: f.orphan, type: 'differential', timestamp: '2026-03-31T04:00:00.000Z', sizeBytes: 2048 }],
    }),
    expect.objectContaining({
      deviceId: f.healthyDevice,
      deviceName: 'Accounts server',
      database: 'AppDb',
      instance: 'MSSQLSERVER',
      isActive: true,
      health: 'active',
      continuity: 'ok',
      lastBackupAt: '2026-03-31T02:00:00.000Z',
      lastBackupType: 'differential',
      lastFullBackupAt: '2026-03-30T01:00:00.000Z',
      fullSnapshotId: f.full,
      snapshots: [
        { id: f.differential, type: 'differential', timestamp: '2026-03-31T02:00:00.000Z', sizeBytes: 2048 },
        { id: f.full, type: 'full', timestamp: '2026-03-30T01:00:00.000Z', sizeBytes: 2048 },
      ],
    }),
  ]);

  const others = await chains(f.other);
  expect(others.data).toHaveLength(1);
  expect(others.data[0]).toMatchObject({ deviceId: f.otherDevice, health: 'active' });
  expect(others.data[0]!.snapshots!.map((snapshot) => snapshot.id)).toEqual([f.otherFull]);
});

runDb('keeps the databases, instances and configurations of one device apart', async () => {
  const f = await seed();
  const secondConfig = await addConfig(f.healthy.orgId);
  const otherDatabase = await backUp({ ...f.healthy, database: 'Orders' }, 'full', '2026-03-29T00:00:00.000Z');
  const otherInstance = await backUp({ ...f.healthy, instance: 'SQLEXPRESS' }, 'full', '2026-03-28T00:00:00.000Z');
  const otherConfig = await backUp({ ...f.healthy, configId: secondConfig }, 'full', '2026-03-27T00:00:00.000Z');

  const byKey = new Map((await chains(f.own)).data
    .filter((chain) => chain.deviceId === f.healthyDevice)
    .map((chain) => [
      `${chain.instance}/${chain.database}/${chain.configId === secondConfig ? 'second' : 'first'}`,
      chain.snapshots!.map((snapshot) => snapshot.id),
    ]));
  expect(Object.fromEntries(byKey)).toEqual({
    'MSSQLSERVER/AppDb/first': [f.differential, f.full],
    'MSSQLSERVER/AppDb/second': [otherConfig],
    'MSSQLSERVER/Orders/first': [otherDatabase],
    'SQLEXPRESS/AppDb/first': [otherInstance],
  });
});

runDb('lists the latest backups up to the limit it names, for each chain', async () => {
  const f = await seed();
  const added: string[] = [];
  for (let day = 1; day <= 12; day += 1) {
    added.push(await backUp(f.healthy, 'differential', `2026-05-${String(day).padStart(2, '0')}T00:00:00.000Z`, '100'));
  }
  const answer = await chains(f.own);
  const healthy = answer.data.find((chain) => chain.deviceId === f.healthyDevice)!;
  expect(healthy.snapshots!.map((snapshot) => snapshot.id)).toEqual(added.slice(-answer.snapshotsPerChain).reverse());
  // The full backup is past the limit, and its time is still known.
  expect(healthy.lastFullBackupAt).toBe('2026-03-30T01:00:00.000Z');
  expect(answer.data.find((chain) => chain.deviceId === f.brokenDevice)!.snapshots).toHaveLength(1);
});

runDb('survives a chain with damaged metadata and one that names no instance', async () => {
  const f = await seed();
  const db = getTestDb();
  await db.update(backupChains).set({ chainMetadata: 'damaged' }).where(eq(backupChains.deviceId, f.healthyDevice));
  await db.update(backupChains).set({ targetId: null }).where(eq(backupChains.deviceId, f.brokenDevice));
  const answer = await chains(f.own);
  expect(answer.data.find((chain) => chain.deviceId === f.healthyDevice)).toMatchObject({
    database: 'AppDb', health: null, lastBackupAt: null, lastFullBackupAt: '2026-03-30T01:00:00.000Z',
    snapshots: [{ id: f.differential }, { id: f.full }],
  });
  expect(answer.data.find((chain) => chain.deviceId === f.brokenDevice)).toMatchObject({
    instance: 'MSSQLSERVER', health: 'broken', snapshots: null,
  });
});

runDb('a caller limited to a site gets the chains and the instances of that site', async () => {
  const f = await seed();
  await getTestDb().insert(sqlInstances).values([
    { orgId: f.healthy.orgId, deviceId: f.healthyDevice, instanceName: 'MSSQLSERVER' },
    { orgId: f.healthy.orgId, deviceId: f.brokenDevice, instanceName: 'MSSQLSERVER' },
  ]);
  const names = async () => {
    const res = await f.own.get('/backup/mssql/instances');
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { data: Array<{ deviceId: string; instanceName: string; deviceName: string }> };
    return body.data.map((instance) => [instance.deviceId, instance.instanceName, instance.deviceName]).sort((a, b) => a[2]!.localeCompare(b[2]!));
  };
  expect(await names()).toEqual([
    [f.healthyDevice, 'MSSQLSERVER', 'Accounts server'],
    [f.brokenDevice, 'MSSQLSERVER', 'sql-02'],
  ]);

  await getTestDb().update(organizationUsers).set({ siteIds: [f.secondSite.id] }).where(eq(organizationUsers.userId, f.own.env.user.id));
  await clearPermissionCache(f.own.env.user.id);
  expect(await names()).toEqual([[f.brokenDevice, 'MSSQLSERVER', 'sql-02']]);
  expect((await chains(f.own)).data.map((chain) => chain.deviceId)).toEqual([f.brokenDevice]);
});

runDb('a partner user with two organizations gets the chains and the instances of the one asked for', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partner = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
  const first = partner.env.organization;
  const second = await createOrganization({ partnerId: partner.env.partner.id });
  const add = async (orgId: string, siteId: string, hostname: string) => {
    const deviceId = await addDevice(orgId, siteId, hostname);
    await backUp({ orgId, deviceId, configId: await addConfig(orgId) }, 'full', '2026-03-30T01:00:00.000Z');
    await getTestDb().insert(sqlInstances).values({ orgId, deviceId, instanceName: 'MSSQLSERVER' });
    return deviceId;
  };
  const firstDevice = await add(first.id, partner.env.site.id, 'sql-first');
  const secondDevice = await add(second.id, (await createSite({ orgId: second.id })).id, 'sql-second');

  for (const [orgId, deviceId] of [[first.id, firstDevice], [second.id, secondDevice]] as const) {
    expect((await chains(partner, `?orgId=${orgId}`)).data.map((chain) => chain.deviceId)).toEqual([deviceId]);
    const res = await partner.get(`/backup/mssql/instances?orgId=${orgId}`);
    expect(((await res.json()) as { data: Array<{ deviceId: string }> }).data.map((instance) => instance.deviceId)).toEqual([deviceId]);
  }
});

runDb('keeps an instance and a chain whose device cannot be read, without a name', async () => {
  const f = await seed();
  // A device of another organization, which this caller cannot read.
  await getTestDb().insert(sqlInstances).values({ orgId: f.healthy.orgId, deviceId: f.otherDevice, instanceName: 'MOVED' });
  await getTestDb().update(backupChains).set({ deviceId: f.otherDevice }).where(eq(backupChains.deviceId, f.healthyDevice));

  const res = await f.own.get('/backup/mssql/instances');
  expect(((await res.json()) as { data: unknown[] }).data).toEqual([
    expect.objectContaining({ deviceId: f.otherDevice, instanceName: 'MOVED', deviceName: null }),
  ]);
  expect((await chains(f.own)).data.map((chain) => [chain.deviceId, chain.deviceName])).toEqual(expect.arrayContaining([
    [f.otherDevice, null],
  ]));
});

runDb('calls a chain broken as soon as its full backup is gone', async () => {
  const f = await seed();
  const only = await addDevice(f.healthy.orgId, f.own.env.site.id, 'sql-03');
  const full = await backUp({ ...f.healthy, deviceId: only }, 'full', '2026-03-30T01:00:00.000Z', '100');
  await getTestDb().delete(backupSnapshots).where(eq(backupSnapshots.id, full));
  expect((await chains(f.own)).data.find((chain) => chain.deviceId === only)).toMatchObject({
    fullSnapshotId: null, health: 'broken', continuity: 'missing_full_backup', lastFullBackupAt: null,
    // What is stored stays as it is.
    chainMetadata: { health: 'active', lastBackupType: 'full' },
  });
});
