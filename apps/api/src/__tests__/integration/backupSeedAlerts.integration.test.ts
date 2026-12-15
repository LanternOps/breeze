import './setup';
import { afterAll, expect, it, vi } from 'vitest';
import { closeDb, db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupSeedSeries, backupSlaConfigs, backupSlaEvents, deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { checkCompliance, deliverClosedSeedBreaches, releaseHeldSeedBreaches, seedGraceDays } from '../../jobs/backupSlaWorker';
import { supersedeSeed } from '../../services/backupSeedBlock';
import { getEventBus } from '../../services/eventBus';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

afterAll(() => closeDb());

it('uses only active targeting SLA configs and releases a device breach once under concurrent selections', async () => {
  const admin = getTestDb();
  const { id: partnerId } = await createPartner();
  const { id: orgId } = await createOrganization({ partnerId });
  const foreign = await createOrganization({ partnerId });
  const { id: siteId } = await createSite({ orgId });
  const { id: deviceId } = await createDevice({ orgId, siteId });
  const other = await createDevice({ orgId, siteId });
  const [group] = await admin.insert(deviceGroups).values({ orgId, name: 'Seed', type: 'static' }).returning();
  await admin.insert(deviceGroupMemberships).values({ orgId, deviceId, groupId: group!.id });
  const base = { orgId, name: 'Backup', rpoTargetMinutes: 60, rtoTargetMinutes: 60, targetDevices: [deviceId] };
  const [direct] = await admin.insert(backupSlaConfigs).values([
    { ...base, seedOverdueGraceDays: 10 },
    { ...base, targetDevices: [], targetGroups: [group!.id], seedOverdueGraceDays: 5 },
    { ...base, isActive: false, seedOverdueGraceDays: 1 },
    { ...base, orgId: foreign.id, seedOverdueGraceDays: 2 },
  ]).returning();
  expect(await withSystemDbAccessContext(() => seedGraceDays(orgId, deviceId))).toBe(5);
  expect(await withSystemDbAccessContext(() => seedGraceDays(orgId, other.id))).toBe(30);

  const breach = { orgId, deviceId, slaConfigId: direct!.id, eventType: 'rpo_breach', notificationHeld: true };
  const [open] = await admin.insert(backupSlaEvents).values([
    breach, { ...breach, deviceId: other.id }, { ...breach, resolvedAt: new Date() },
  ]).returning();
  const publish = vi.spyOn(getEventBus(), 'publish').mockResolvedValue(open!.id);
  try {
    const release = () => withSystemDbAccessContext(() => releaseHeldSeedBreaches(orgId, deviceId));
    await Promise.all([release(), release()]);
    expect(publish).toHaveBeenCalledExactlyOnceWith('backup.sla_breach', orgId,
      expect.objectContaining({ deviceId, slaConfigId: direct!.id }), 'backup-sla-worker',
      { priority: 'high', eventId: open!.id });
    const events = await admin.select().from(backupSlaEvents);
    expect(events.filter(event => !event.notificationHeld).map(event => event.id)).toEqual([open!.id]);
  } finally {
    publish.mockRestore();
  }
});

async function createSeedFixture() {
  const admin = getTestDb();
  const {id: partnerId} = await createPartner();
  const {id: orgId} = await createOrganization({partnerId});
  const {id: siteId} = await createSite({orgId});
  const {id: deviceId} = await createDevice({orgId, siteId});
  const [config] = await admin.insert(backupConfigs).values({
    orgId, name: 'Seed', provider: 's3', type: 'file', providerConfig: {bucket: 'test'},
  }).returning();
  const [series] = await admin.insert(backupSeedSeries).values({
    orgId, deviceId, configId: config!.id, phase: 'inventorying', storageIdentity: 's3::test',
    layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
  }).returning();
  const [sla] = await admin.insert(backupSlaConfigs).values({
    orgId, name: 'Seed', targetDevices: [deviceId], rpoTargetMinutes: 60, rtoTargetMinutes: 60, alertOnBreach: true,
  }).returning();
  return {admin, series, orgId, deviceId, sla};
}

it.each([false, true])('reconciles a held SLA insert racing close (successor=%s)', async successor => {
  const {admin, series, orgId, deviceId} = await createSeedFixture();
  const publish = vi.spyOn(getEventBus(), 'publish').mockResolvedValue(series!.id);
  try {
    await admin.transaction(async closing => {
      await supersedeSeed(closing, series!.id, orgId, deviceId, new Date(), successor ? 'layout_changed' : 'base_lost', successor);
      if (successor) await closing.insert(backupSeedSeries).values({
        orgId, deviceId, configId: series!.configId, phase: 'inventorying', storageIdentity: 's3::changed',
        layoutFingerprint: 'c'.repeat(64), filterFingerprint: series!.filterFingerprint,
      });
      // Independent connection sees the still-open series after the close
      // UPDATE has already missed the event. Commit the SLA pass first.
      await withSystemDbAccessContext(checkCompliance);
    });
    const [event] = await admin.select().from(backupSlaEvents);
    expect(event).toMatchObject({notificationHeld: true, eventType: 'rpo_breach'});
    expect(event!.details).not.toHaveProperty('seedReleasePending');
    expect(publish).not.toHaveBeenCalled();
    await deliverClosedSeedBreaches();
    await deliverClosedSeedBreaches();
    expect(await admin.select().from(backupSlaEvents)).toMatchObject([{notificationHeld: successor}]);
    expect(publish).toHaveBeenCalledTimes(successor ? 0 : 1);
  } finally {
    publish.mockRestore();
  }
});

it.each(['layout_changed', 'base_lost'] as const)('releases breaches atomically on %s without a successor', async reason => {
  const {admin, series, orgId, deviceId, sla} = await createSeedFixture();
  const [event] = await admin.insert(backupSlaEvents).values({
    orgId, deviceId, slaConfigId: sla!.id, eventType: 'rpo_breach', notificationHeld: true, details: {age: 42},
  }).returning();
  const publish = vi.spyOn(getEventBus(), 'publish').mockRejectedValueOnce(Error('offline')).mockResolvedValue(event!.id);
  try {
    await withSystemDbAccessContext(() => db.transaction(async tx => {
      await supersedeSeed(tx, series!.id, orgId, deviceId, new Date(), reason);
      expect(await tx.select().from(backupSlaEvents)).toMatchObject([{notificationHeld: false}]);
      expect(publish).not.toHaveBeenCalled();
    }));
    await deliverClosedSeedBreaches();
    expect(await admin.select().from(backupSlaEvents)).toMatchObject([{details: {seedReleasePending: true}}]);
    await deliverClosedSeedBreaches();
    await deliverClosedSeedBreaches();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith('backup.sla_breach', orgId,
      expect.objectContaining({deviceId, details: {age: 42}}), 'backup-sla-worker', {priority: 'high', eventId: event!.id});
  } finally {
    publish.mockRestore();
  }
});
