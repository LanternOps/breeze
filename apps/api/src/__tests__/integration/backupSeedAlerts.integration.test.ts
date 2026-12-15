import './setup';
import { afterAll, expect, it, vi } from 'vitest';
import { closeDb, withSystemDbAccessContext } from '../../db';
import { backupSlaConfigs, backupSlaEvents, deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { releaseHeldSeedBreaches, seedGraceDays } from '../../jobs/backupSlaWorker';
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
