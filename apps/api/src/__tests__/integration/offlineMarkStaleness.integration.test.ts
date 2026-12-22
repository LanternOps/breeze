/** Real PostgreSQL: mark-offline flips a device only while it is still stale at write time. */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../../db';
import { devices, offlineTransitionEffects } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { closeRedis } from '../../services/redis';
import {
  getOfflineQueue,
  offlineTransitionId,
  processMarkOffline,
  shutdownOfflineDetector,
  type MarkOfflineJobData,
} from '../../jobs/offlineDetector';

vi.mock('../../services/eventBus', () => ({ publishEvent: vi.fn(async () => 'event-id') }));
vi.mock('../../jobs/alertCorrelation', () => ({ enqueueAlertCorrelation: vi.fn(async () => undefined) }));

afterEach(async () => {
  await getOfflineQueue().obliterate({ force: true });
  vi.clearAllMocks();
});
afterAll(async () => {
  await shutdownOfflineDetector();
  await closeRedis();
  await closeDb();
});

async function deviceSeenAt(lastSeenAt: Date, thresholdMinutes?: number) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: randomUUID(), hostname: 'staleness-test',
    osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: 'test',
    status: 'online', lastSeenAt,
  }).returning();
  const observedLastSeenAt = lastSeenAt.toISOString();
  const data: MarkOfflineJobData = {
    type: 'mark-offline', deviceId: device!.id, orgId: org.id, observedLastSeenAt,
    transitionId: offlineTransitionId(org.id, device!.id, observedLastSeenAt),
    ...(thresholdMinutes === undefined ? {} : { thresholdMinutes }),
  };
  return { device: device!, data };
}

async function state(deviceId: string) {
  const [row] = await getTestDb().select({ status: devices.status }).from(devices).where(eq(devices.id, deviceId));
  const effects = await getTestDb().select({ id: offlineTransitionEffects.id })
    .from(offlineTransitionEffects).where(eq(offlineTransitionEffects.deviceId, deviceId));
  return { status: row?.status, effects: effects.length };
}

describe('mark-offline staleness at write time', () => {
  it('flips a device whose last heartbeat is older than the offline threshold', async () => {
    const f = await deviceSeenAt(new Date(Date.now() - 10 * 60_000));

    await expect(processMarkOffline(f.data)).resolves.toMatchObject({ transitioned: true });
    expect(await state(f.device.id)).toMatchObject({ status: 'offline' });
    expect((await state(f.device.id)).effects).toBeGreaterThan(0);
  });

  it('does not flip a device that heartbeated within the threshold, even with its exact last-seen time', async () => {
    const f = await deviceSeenAt(new Date(Date.now() - 60_000));

    // Unchanged but not stale: the job fails so its id is released for a later sweep.
    await expect(processMarkOffline(f.data)).rejects.toThrow(/not yet past the offline threshold/);
    expect(await state(f.device.id)).toEqual({ status: 'online', effects: 0 });
  });

  it('does not flip a device that heartbeated after the job was queued', async () => {
    // Interleaving: the sweep queued the job for a stale observation, then a
    // heartbeat landed before the job's write.
    const f = await deviceSeenAt(new Date(Date.now() - 10 * 60_000));
    await getTestDb().update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, f.device.id));

    await expect(processMarkOffline(f.data)).resolves.toMatchObject({ transitioned: false });
    expect(await state(f.device.id)).toEqual({ status: 'online', effects: 0 });
  });

  it('does not flip a device that is past the floor but inside the threshold its job carries', async () => {
    const f = await deviceSeenAt(new Date(Date.now() - 7 * 60_000), 10);

    await expect(processMarkOffline(f.data)).rejects.toThrow(/not yet past the offline threshold/);
    expect(await state(f.device.id)).toEqual({ status: 'online', effects: 0 });
  });

  it('flips a device that is past the threshold its job carries', async () => {
    const f = await deviceSeenAt(new Date(Date.now() - 12 * 60_000), 10);

    await expect(processMarkOffline(f.data)).resolves.toMatchObject({ transitioned: true });
    expect(await state(f.device.id)).toMatchObject({ status: 'offline' });
  });
});
