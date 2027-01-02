// One check per backup, and one test restore per plan, when two workers do the
// same pass, and none at all from a pass whose transaction does not commit.
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const wire = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: wire.send,
}));
vi.mock('../../services/commandDelivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandDelivery')>()),
  refreshPayloadForDelivery: vi.fn(async (_type: string, payload: Record<string, unknown>) => payload),
}));

import { withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, backupVerifications, deviceCommands, devices } from '../../db/schema';
import { dispatchScheduledTestRestore, ensurePostBackupIntegrityChecks } from '../../routes/backup/verificationService';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);

describe('a backup is checked once', () => {
  let world: { orgId: string; deviceId: string; jobId: string; configId: string };

  async function completedBackup(orgId = world.orgId, deviceId = world.deviceId, configId = world.configId): Promise<string> {
    const providerSnapshotId = `provider-${randomUUID()}`;
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId, configId, deviceId, status: 'completed', completedAt: new Date(), snapshotId: providerSnapshotId,
    }).returning({ id: backupJobs.id });
    await getTestDb().insert(backupSnapshots).values({ orgId, jobId: job!.id, deviceId, configId, snapshotId: providerSnapshotId });
    return job!.id;
  }

  beforeEach(async () => {
    wire.send.mockReset().mockResolvedValue({ status: 'delivered' });
    if (!process.env.DATABASE_URL) return;
    const testDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [device] = await testDb.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `verify-once-${randomUUID().slice(0, 8)}`, hostname: 'verify-once', osType: 'windows',
      osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online',
      backupReadProtocolVersion: 99, backupIntegrityProtocolVersion: 99,
    }).returning({ id: devices.id });
    const [config] = await testDb.insert(backupConfigs).values({
      orgId: org.id, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/verify-once' },
    }).returning({ id: backupConfigs.id });
    const jobId = await completedBackup(org.id, device!.id, config!.id);
    world = { orgId: org.id, deviceId: device!.id, jobId, configId: config!.id };
  });

  const commands = (type: string) => getTestDb().select().from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, world.deviceId), eq(deviceCommands.type, type)));
  const verifications = () => getTestDb().select().from(backupVerifications).where(eq(backupVerifications.deviceId, world.deviceId));

  dbCase('two passes at the same time start one integrity check', async () => {
    const pass = () => ensurePostBackupIntegrityChecks(world.orgId); // with no context held, as the worker calls it
    const created = await Promise.all([pass(), pass(), pass()]);
    expect(created.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(await commands('backup_verify')).toHaveLength(1);
    expect(await verifications()).toHaveLength(1);

    expect(await pass()).toBe(0);
    expect(await commands('backup_verify')).toHaveLength(1);
  });

  dbCase('a pass over many backups holds the lock of one at a time and sends one after the other', async () => {
    for (let i = 0; i < 5; i += 1) await completedBackup();
    let sending = 0;
    // Only locks with one 64-bit key, as the pass takes them (objsubid 1). The test run and the audit
    // entry of each command, which is written in the background, hold locks with two keys.
    const passLocks = async () => {
      const [held] = await getTestDb().execute<{ locks: number }>(sql`SELECT count(*)::int AS locks FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
      return held!.locks;
    };
    const seen: Array<{ sending: number; locks: number }> = [];
    wire.send.mockImplementation(async () => {
      sending += 1;
      seen.push({ sending, locks: await passLocks() });
      await new Promise((resolve) => setTimeout(resolve, 20));
      sending -= 1;
      return { status: 'delivered' };
    });
    expect(await ensurePostBackupIntegrityChecks(world.orgId)).toBe(6);
    expect(seen).toEqual(Array.from({ length: 6 }, () => ({ sending: 1, locks: 0 })));
    expect(await ensurePostBackupIntegrityChecks(world.orgId)).toBe(0);
  });

  dbCase('two copies of one planned test restore start one', async () => {
    const target = { orgId: world.orgId, deviceId: world.deviceId, backupJobId: world.jobId, plannedAt: new Date(Date.now() - 1000).toISOString() };
    const copy = () => withSystemDbAccessContext(() => dispatchScheduledTestRestore(target));
    const started = await Promise.all([copy(), copy(), copy()]);
    expect(started.filter(Boolean)).toHaveLength(1);
    expect(await commands('backup_test_restore')).toHaveLength(1);
    expect(await verifications()).toHaveLength(1);
  });

  dbCase('sends a check only after its row has committed', async () => {
    let sentInside = -1;
    await withSystemDbAccessContext(async () => {
      expect(await ensurePostBackupIntegrityChecks(world.orgId)).toBe(1);
      sentInside = wire.send.mock.calls.length;
    });
    expect(sentInside).toBe(0);
    await vi.waitFor(async () => expect(await verifications()).toMatchObject([{ status: 'running' }]));
    expect(wire.send).toHaveBeenCalledTimes(1);
  });

  dbCase('a pass that dies sends nothing, and the next one checks once', async () => {
    await expect(withSystemDbAccessContext(async () => {
      await ensurePostBackupIntegrityChecks(world.orgId);
      throw new Error('worker killed');
    })).rejects.toThrow('worker killed');
    expect(wire.send).not.toHaveBeenCalled();
    expect(await commands('backup_verify')).toHaveLength(0);

    expect(await withSystemDbAccessContext(() => ensurePostBackupIntegrityChecks(world.orgId))).toBe(1);
    await vi.waitFor(() => expect(wire.send).toHaveBeenCalledTimes(1));
    expect(await commands('backup_verify')).toHaveLength(1);
  });
});
