/**
 * The broken-install sweep (#14129, plan W2a Task 9, spec §6.2 and §6.6) against real PostgreSQL.
 * The command queue is injected: it records what the sweep asked for and writes the same
 * `device_commands` row a real queue would, so the sweep's own "already asked" check is exercised.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { deviceBrokenInstalls, deviceCommands, devices, patchInstallOutcomes } from '../../db/schema';
import { runBrokenInstallSweepOnce, type QueueVerify } from '../../jobs/brokenInstallSweep';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

vi.mock('@breeze/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@breeze/shared')>();
  return { ...original, agentSupportsPatchOutcomes: (v: string | null | undefined) => v === '9.9.9' };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const asked: Array<{ deviceId: string; packages: string[] }> = [];
const queueVerify: QueueVerify = async (device, packages) => {
  asked.push({ deviceId: device.id, packages: packages.map((p) => p.packageId) });
  await getTestDb().insert(deviceCommands).values({
    deviceId: device.id, type: 'verify_packages', status: 'pending',
    payload: { outcomeVerification: 1, packages },
  });
  return true;
};

/** Only enrollment admission may create a device in a holding org (`breeze_guard_device_unassigned_pool_membership`). */
async function createParkedDevice(orgId: string, siteId: string): Promise<{ id: string }> {
  return getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
    const [row] = await tx.insert(devices).values({
      orgId, siteId, agentId: `parked-${randomUUID()}`, hostname: `parked-${randomUUID().slice(0, 8)}`,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
    }).returning({ id: devices.id });
    return row!;
  });
}

async function seedDevice(fields: Partial<typeof devices.$inferInsert> = {}, orgType?: 'unassigned_pool') {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, ...(orgType ? { type: orgType } : {}) });
  const site = await createSite({ orgId: org.id });
  const { id } = orgType ? await createParkedDevice(org.id, site.id) : await createDevice({ orgId: org.id, siteId: site.id });
  await getTestDb().update(devices).set({ status: 'online', agentVersion: '9.9.9', ...fields }).where(eq(devices.id, id));
  return { orgId: org.id, deviceId: id };
}

async function outcomeRow(d: { orgId: string; deviceId: string }, fields: Partial<typeof patchInstallOutcomes.$inferInsert> = {}) {
  const command = randomUUID();
  const [row] = await getTestDb().insert(patchInstallOutcomes).values({
    orgId: d.orgId, deviceId: d.deviceId, kind: 'install', commandId: command, reportedByCommandId: command,
    source: 'winget', packageId: 'Zoom.Zoom', outcome: 'missing', bound: true, ...fields,
  }).returning();
  return row!;
}

async function openRecord(d: { orgId: string; deviceId: string }, openedAgo: number, packageId = 'Zoom.Zoom') {
  const outcome = await outcomeRow(d, { packageId });
  const [rec] = await getTestDb().insert(deviceBrokenInstalls).values({
    orgId: d.orgId, deviceId: d.deviceId, source: 'winget', packageId, status: 'open',
    openedOutcomeId: outcome.id, restoreResult: 'failed',
    openedAt: new Date(Date.now() - openedAgo), nextVerifyAt: new Date(Date.now() - 60_000),
  }).returning();
  return rec!;
}

const nextVerify = async (id: string) =>
  (await getTestDb().select().from(deviceBrokenInstalls).where(eq(deviceBrokenInstalls.id, id)))[0]!.nextVerifyAt;

const askedFor = (deviceId: string) => asked.filter((a) => a.deviceId === deviceId);

describe('broken-install sweep (#14129 W2a Task 9)', () => {
  afterEach(() => { asked.length = 0; });

  runDb('re-checks hourly for the first day, daily until 30 days, then stops', async () => {
    const d = await seedDevice();
    const young = await openRecord(d, 2 * HOUR, 'Young.App');
    const older = await openRecord(d, 2 * DAY, 'Older.App');
    const old = await openRecord(d, 31 * DAY, 'Old.App');
    const now = new Date();
    await runBrokenInstallSweepOnce(now, { queueVerify });

    expect(askedFor(d.deviceId)).toHaveLength(1);
    expect(askedFor(d.deviceId)[0]!.packages.sort()).toEqual(['Old.App', 'Older.App', 'Young.App']);
    expect((await nextVerify(young.id))!.getTime()).toBe(now.getTime() + HOUR);
    expect((await nextVerify(older.id))!.getTime()).toBe(now.getTime() + DAY);
    expect(await nextVerify(old.id)).toBeNull();
  });

  runDb('an offline device is skipped and not rescheduled', async () => {
    const d = await seedDevice({ status: 'offline' });
    const rec = await openRecord(d, 2 * HOUR);
    const before = await nextVerify(rec.id);
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
    expect(await nextVerify(rec.id)).toEqual(before);
  });

  runDb('a device whose agent cannot verify is skipped', async () => {
    const d = await seedDevice({ agentVersion: '0.1.0' });
    await openRecord(d, 2 * HOUR);
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
  });

  runDb('an interrupted row gets exactly one verify across two sweep runs', async () => {
    const d = await seedDevice();
    await outcomeRow(d, { outcome: 'unverified', interrupted: true, packageId: 'Interrupted.App' });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toEqual([{ deviceId: d.deviceId, packages: ['Interrupted.App'] }]);
  });

  runDb('an interrupted row that a later install already settled is left alone', async () => {
    const d = await seedDevice();
    const row = await outcomeRow(d, { outcome: 'unverified', interrupted: true, packageId: 'Settled.App' });
    await getTestDb().execute(sql`UPDATE patch_install_outcomes SET created_at = now() - interval '1 hour' WHERE id = ${row.id}::uuid`);
    await outcomeRow(d, { outcome: 'updated', packageId: 'Settled.App', commandId: row.commandId });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
  });

  runDb('a reboot-pending unchanged row is verified only after the device\'s pending reboot clears', async () => {
    const d = await seedDevice({ pendingReboot: true });
    await outcomeRow(d, { outcome: 'unchanged', rebootPending: true, packageId: 'Reboot.App' });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);

    await getTestDb().update(devices).set({ pendingReboot: false }).where(eq(devices.id, d.deviceId));
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toEqual([{ deviceId: d.deviceId, packages: ['Reboot.App'] }]);
  });

  runDb('a reboot-pending updated row needs no verify', async () => {
    const d = await seedDevice();
    await outcomeRow(d, { outcome: 'updated', rebootPending: true, packageId: 'Done.App' });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
  });

  runDb('an interrupted row on an offline device is skipped, and verified once the device is back', async () => {
    const d = await seedDevice({ status: 'offline' });
    await outcomeRow(d, { outcome: 'unverified', interrupted: true, packageId: 'Offline.App' });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, d.deviceId));
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toEqual([{ deviceId: d.deviceId, packages: ['Offline.App'] }]);
  });

  runDb('one device whose queue throws does not stop the others, and keeps its due time', async () => {
    const bad = await seedDevice();
    const good = await seedDevice();
    const badRec = await openRecord(bad, 2 * HOUR, 'Bad.App');
    await openRecord(good, 2 * HOUR, 'Good.App');
    const before = await nextVerify(badRec.id);
    const flaky: QueueVerify = async (device, packages) => {
      if (device.id === bad.deviceId) throw new Error('queue down');
      return queueVerify(device, packages);
    };
    await runBrokenInstallSweepOnce(new Date(), { queueVerify: flaky });
    expect(askedFor(good.deviceId)).toHaveLength(1);
    expect(await nextVerify(badRec.id)).toEqual(before);
  });

  runDb('a device parked in its partner\'s holding org is never asked to verify', async () => {
    const d = await seedDevice({}, 'unassigned_pool');
    await openRecord(d, 2 * HOUR, 'Parked.App');
    await outcomeRow(d, { outcome: 'unverified', interrupted: true, packageId: 'Parked.Interrupted' });
    await runBrokenInstallSweepOnce(new Date(), { queueVerify });
    expect(askedFor(d.deviceId)).toHaveLength(0);
  });
});

