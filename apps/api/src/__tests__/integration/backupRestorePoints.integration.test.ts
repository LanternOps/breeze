/**
 * Integration test: two reads that a mocked query cannot prove.
 *
 * `readRestorePoints` aggregates over a correlated subquery, and
 * `systemStateOnlyJobIds` reads the selection a job stored as JSON. Both run
 * against real Postgres as the unprivileged `breeze_app` role.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, devices } from '../../db/schema';
import { readRestorePoints } from '../../services/backupRestorePoints';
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

  const device = async (status: 'online' | 'decommissioned' = 'online') => {
    const [row] = await getTestDb()
      .insert(devices)
      .values({
        orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'windows', osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status,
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
  return { orgId: org.id, device, job, snapshot };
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

    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 3, deviceIds: [twice.id] });
  });

  it('answers with nothing for an organization without a backup', async () => {
    const seed = await seedOrg();
    expect(await asOrg(seed.orgId, () => readRestorePoints(seed.orgId))).toEqual({ count: 0, deviceIds: [] });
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
  });
});
