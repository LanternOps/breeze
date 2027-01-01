/**
 * Integration test: reads that a mocked query cannot prove.
 *
 * `readRestorePoints` and `readProviderBackups` aggregate over a join, and
 * `systemStateOnlyJobIds` reads the selection a job stored as JSON. All run
 * against real Postgres as the unprivileged `breeze_app` role.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupProviderConnections, backupProviderCustomers, backupProviderDevices, backupSnapshots, devices,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { loadSnapshotWithSiteAccess } from '../../services/aiToolsBackupShared';
import { readProviderBackups, readRestorePoints } from '../../services/backupRestorePoints';
import { snapshotVmRestoreRefusal, systemStateOnlyJobIds } from '../../services/vmRestoreEligibility';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const asOrg = <T>(orgId: string, fn: () => Promise<T>) =>
  withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, fn);

async function seedOrg() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [config] = await getTestDb()
    .insert(backupConfigs)
    .values({ orgId: org.id, name: 'cfg', type: 'file', provider: 'local', providerConfig: {} })
    .returning();

  const device = async (status: 'online' | 'decommissioned' = 'online', osType: 'windows' | 'macos' | 'linux' = 'windows') => {
    const [row] = await getTestDb()
      .insert(devices)
      .values({
        orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`,
        osType, osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status,
      })
      .returning();
    return row!;
  };
  const job = async (deviceId: string, over: Partial<typeof backupJobs.$inferInsert> = {}) => {
    const [row] = await getTestDb()
      .insert(backupJobs)
      .values({ orgId: org.id, configId: config!.id, deviceId, status: 'completed', type: 'manual', ...over })
      .returning();
    return row!;
  };
  const snapshot = async (deviceId: string, over: Partial<typeof backupSnapshots.$inferInsert> = {}) => {
    const [row] = await getTestDb()
      .insert(backupSnapshots)
      .values({
        orgId: org.id, jobId: (await job(deviceId)).id, deviceId, configId: config!.id,
        snapshotId: `snap-${randomUUID()}`, label: 'test', size: 1, timestamp: new Date(), ...over,
      })
      .returning();
    return row!;
  };
  const unique = randomUUID().slice(0, 8);
  /** A machine or mailbox that a connected provider backs up; without `breezeDeviceId` it is no device here. */
  const atProvider = async (over: Partial<typeof backupProviderDevices.$inferInsert> = {}) => {
    const db = getTestDb();
    const keys = { partnerId: partner.id, provider: 'cove' as const };
    const [connection] = await db.insert(backupProviderConnections)
      .values({ ...keys, name: `Cove ${randomUUID()}`, credentialsEncrypted: 'enc:test', vendorRootId: randomUUID().slice(0, 8), vendorRootName: 'Root' })
      .returning();
    const [customer] = await db.insert(backupProviderCustomers)
      .values({ connectionId: connection!.id, partnerId: partner.id, vendorCustomerId: randomUUID(), vendorCustomerName: unique, orgId: org.id, mappingSource: 'manual' })
      .returning();
    await db.insert(backupProviderDevices).values({
      ...keys, connectionId: connection!.id, customerId: customer!.id, orgId: org.id, vendorDeviceId: randomUUID(), vendorDeviceName: 'SRV',
      status: 'completed', lastSuccessAt: new Date(), lastSessionAt: new Date(), ...over,
    });
  };
  return { orgId: org.id, device, job, snapshot, atProvider };
}

describe('readRestorePoints', () => {
  it('names each device with a restore point once, and none that is gone or never finished a backup', async () => {
    const seed = await seedOrg();
    const twice = await seed.device();
    const gone = await seed.device('decommissioned');
    await seed.device(); // never backed up
    await seed.snapshot(twice.id);
    await seed.snapshot(twice.id);
    await seed.snapshot(gone.id);
    // Another organization's restore point.
    const other = await seedOrg();
    await other.snapshot((await other.device()).id);

    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 3, deviceIds: [twice.id], firstBackupUnfinished: false });
  });

  it('does not name a device whose only restore point failed its integrity check', async () => {
    const seed = await seedOrg();
    const broken = await seed.device();
    await seed.snapshot(broken.id, { integrityStatus: 'attestation_failed' });
    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 1, deviceIds: [], firstBackupUnfinished: false });
    await seed.snapshot(broken.id);
    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 2, deviceIds: [broken.id], firstBackupUnfinished: false });
  });

  it('answers with nothing for an organization without a backup', async () => {
    const seed = await seedOrg();
    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 0, deviceIds: [], firstBackupUnfinished: false });
  });

  it('tells a first backup that is not finished yet from restore points that nobody counts as a backup', async () => {
    const seed = await seedOrg();
    const read = () => asOrg(seed.orgId, () => readRestorePoints(seed.orgId));
    const part = { coverageKind: 'seed_checkpoint' as const };
    // Parts that are no sign of a first backup under way: of a device that is gone, and of a later backup.
    await seed.snapshot((await seed.device('decommissioned')).id, part);
    await seed.snapshot((await seed.device()).id, { ...part, metadata: { privateSeedCheckpoint: true } });
    await seed.snapshot((await seed.device()).id, { integrityStatus: 'attestation_failed' });
    const other = await seedOrg();
    await other.snapshot((await other.device()).id, part);
    expect(await read()).toEqual({ count: 2, deviceIds: [], firstBackupUnfinished: false });

    await seed.snapshot((await seed.device()).id, part);
    expect(await read()).toEqual({ count: 3, deviceIds: [], firstBackupUnfinished: true });
  });
});

describe('readProviderBackups', () => {
  it('names a device that the provider covers, without any backup policy here', async () => {
    const seed = await seedOrg();
    const covered = await seed.device();
    const failing = await seed.device();
    const gone = await seed.device('decommissioned');
    await seed.atProvider({ breezeDeviceId: covered.id });
    await seed.atProvider({ breezeDeviceId: failing.id, status: 'failed', lastSuccessAt: null });
    await seed.atProvider({ breezeDeviceId: gone.id });
    await (await seedOrg()).atProvider();

    const read = (allowed: string[] | null) => asOrg(seed.orgId, () => readProviderBackups(seed.orgId, allowed));
    expect(await read(null)).toEqual({ hasBackup: true, deviceIds: [covered.id] });
    // A caller limited to sites learns only of the devices there.
    expect(await read([failing.id])).toEqual({ hasBackup: false, deviceIds: [] });
    expect(await read([])).toEqual({ hasBackup: false, deviceIds: [] });
  });

  it('says that there is a backup of something that is no device here', async () => {
    const seed = await seedOrg();
    const read = (allowed: string[] | null) => asOrg(seed.orgId, () => readProviderBackups(seed.orgId, allowed));
    expect(await read(null)).toEqual({ hasBackup: false, deviceIds: [] });
    await seed.atProvider({ accountType: 'm365' });
    expect(await read(null)).toEqual({ hasBackup: true, deviceIds: [] });
    expect(await read([(await seed.device()).id])).toEqual({ hasBackup: false, deviceIds: [] });
  });
});

describe('snapshotVmRestoreRefusal', () => {
  it('takes the system of the device when the backup records none, and the recorded one first', async () => {
    const seed = await seedOrg();
    const mac = await seed.device('online', 'macos');
    const windows = await seed.device();
    const files = await seed.snapshot(mac.id, { backupType: 'file' });
    const machine = await seed.snapshot(mac.id, { backupType: 'system_image', layoutManifest: { platform: 'windows' } });
    const windowsFiles = await seed.snapshot(windows.id, { backupType: 'file' });

    const refusal = (snapshot: typeof files) => asOrg(seed.orgId, () => snapshotVmRestoreRefusal(snapshot, 'hyperv'));
    expect(await refusal(files)).toMatchObject({ reason: 'platform' });
    expect(await refusal(machine)).toBeNull();
    expect(await refusal(windowsFiles)).toBeNull();
  });

  it('refuses no backup of a device from before it was set up again with another system', async () => {
    const seed = await seedOrg();
    const mac = await seed.device('online', 'macos');
    const before = await seed.snapshot(mac.id, { backupType: 'file', timestamp: new Date(Date.now() - 86_400_000) });
    const since = await seed.snapshot(mac.id, { backupType: 'file', timestamp: new Date(Date.now() + 60_000) });
    const recorded = await seed.snapshot(mac.id, { backupType: 'file', timestamp: since.timestamp, systemStateManifest: { platform: 'windows' } });

    // The AI tools load the restore point themselves, and must judge it by the same columns.
    const auth = { orgCondition: () => undefined } as unknown as AuthContext;
    const both = (id: typeof before) => asOrg(seed.orgId, async () => {
      const loaded = await loadSnapshotWithSiteAccess(auth, id.id);
      if ('error' in loaded) throw new Error(loaded.error);
      return [await snapshotVmRestoreRefusal(id, 'hyperv'), await snapshotVmRestoreRefusal(loaded.snapshot, 'hyperv')]
        .map((refusal) => refusal?.reason ?? null);
    });
    expect(await both(before)).toEqual([null, null]);
    expect(await both(since)).toEqual(['platform', 'platform']);
    expect(await both(recorded)).toEqual([null, null]);
  });
});

describe('systemStateOnlyJobIds', () => {
  it('names the system image runs without the whole machine, and refuses their restore points', async () => {
    const seed = await seedOrg();
    const { id: deviceId } = await seed.device();
    const stateOnly = await seed.job(deviceId, { backupMode: 'system_image', modeTargets: { includeSystemState: true, wholeMachine: false } });
    const wholeMachine = await seed.job(deviceId, { backupMode: 'system_image', modeTargets: { includeSystemState: true, wholeMachine: true } });
    const unknown = await seed.job(deviceId, { backupMode: 'system_image' });
    const file = await seed.job(deviceId, { backupMode: 'file', modeTargets: { paths: ['C:\\Users'] } });
    const ids = [stateOnly, wholeMachine, unknown, file].map((row) => row.id);

    expect(await asOrg(seed.orgId, () => systemStateOnlyJobIds(ids))).toEqual(new Set([stateOnly.id]));

    const restorePoint = await seed.snapshot(deviceId, { jobId: stateOnly.id, backupType: 'system_image' });
    const machine = await seed.snapshot(deviceId, { jobId: wholeMachine.id, backupType: 'system_image' });
    expect(await asOrg(seed.orgId, () => snapshotVmRestoreRefusal(restorePoint, 'hyperv'))).toMatchObject({ reason: 'system_state' });
    expect(await asOrg(seed.orgId, () => snapshotVmRestoreRefusal(machine, 'hyperv'))).toBeNull();

    // The AI tools load the restore point themselves, and refuse the same ones.
    const auth = { orgCondition: () => undefined } as unknown as AuthContext;
    const asTool = (snapshotId: string) => asOrg(seed.orgId, async () => {
      const loaded = await loadSnapshotWithSiteAccess(auth, snapshotId);
      return 'error' in loaded ? loaded : snapshotVmRestoreRefusal(loaded.snapshot, 'hyperv');
    });
    expect(await asTool(restorePoint.id)).toMatchObject({ reason: 'system_state' });
    expect(await asTool(machine.id)).toBeNull();
  });
});
