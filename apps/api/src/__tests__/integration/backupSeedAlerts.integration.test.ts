import './setup';
import { afterAll, expect, it, vi } from 'vitest';
import { closeDb, db, withSystemDbAccessContext } from '../../db';
import { backupContinuityHandler } from '../../services/alertConditions/handlers/backupContinuity';
import { backupJobs, backupConfigs, backupSeedSeries, backupSlaConfigs, backupSlaEvents, deviceGroupMemberships, deviceGroups } from '../../db/schema';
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

it('skips pauses before limiting the failure streak and keeps real failures on either side', async () => {
  const {admin, series, orgId, deviceId} = await createSeedFixture();
  const job = {orgId, deviceId, configId: series!.configId, status: 'failed' as const};
  const seed = {...job, seedSeriesId: series!.id, seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'seed'};
  const deferred = {seedStopReason: 'deferred_for_update'};
  const empty = {emptySlice: true, seedStopReason: 'stop_requested'};
  const evaluate = (failureCount: number) => withSystemDbAccessContext(() =>
    backupContinuityHandler.evaluate({type: 'backup_continuity', check: 'consecutive_failures', failureCount}, deviceId));
  const at = (n: number) => new Date(1700000000000 + n * 1000);
  await admin.insert(backupJobs).values({...seed, completedAt: at(1), seedResult: empty});
  expect((await evaluate(1)).passed).toBe(false);
  // Every job was a deliberate stop: still a device that was never backed up.
  expect(await withSystemDbAccessContext(() => backupContinuityHandler.evaluate(
    {type: 'backup_continuity', check: 'no_successful_backup', maxAgeHours: 24}, deviceId))).toMatchObject({passed: true});

  await admin.insert(backupJobs).values([
    {...job, completedAt: at(2)},
    ...Array.from({length: 24}, (_, i) => ({
      ...seed, completedAt: at(i + 3), seedResult: [deferred, {seedStopReason: 'deferred_for_reboot'}, empty][i % 3],
    })),
    {...seed, completedAt: at(27), seedResult: {seedStopReason: 'disk_full'}},
  ]);
  expect(await evaluate(3)).toMatchObject({passed: false, actualValue: 2});
  expect((await evaluate(2)).passed).toBe(true);

  await admin.insert(backupJobs).values([
    {...job, seedResult: deferred},
    {...job, seedResult: empty},
    {...seed, seedResult: null},
    // A routine run on a seed-capable device is stamped without a series.
    // Nothing else escalates its failures, so it always counts.
    {...seed, seedSeriesId: null, seedResult: deferred},
    {...seed, seedSeriesId: null, seedResult: empty},
    // A slice that published is never a deliberate stop, whatever it claims.
    {...seed, seedResult: deferred, errorLog: 'seed_snapshot_dropped'},
    {...seed, seedResult: {...deferred, seedCoverageKind: 'selection_complete'}},
    {...seed, seedResult: {seedStopReason: 'base_unavailable'}},
    {...seed, seedResult: deferred, errorLog: 'seed_result_missing'},
    {...seed, seedResult: deferred, errorLog: 'seed_result_mismatch'},
    {...seed, seedResult: empty, errorLog: '[stale-backup-reaper] stalled'},
  ].map((row, i) => ({...row, completedAt: at(28 + i)})));
  expect(await evaluate(14)).toMatchObject({passed: false, actualValue: 13});
});

// The date means the same as without a series: a part never counts, a complete
// backup of any selection of the device does. A stuck series has its own alert.
it.each([
  ['reports the RPO breach when only parts were saved since the last complete backup', false],
  ['counts a complete backup of another selection during a later series', true],
])('%s', async (_name, otherSelectionCompletes) => {
  const {admin, series, orgId, deviceId} = await createSeedFixture();
  const {backupSnapshots} = await import('../../db/schema');
  const key = {orgId, deviceId, configId: series!.configId, storageIdentity: series!.storageIdentity};
  const time = new Date(Date.now() - 3 * 86_400_000);
  const [job] = await admin.insert(backupJobs).values({...key, status: 'completed', completedAt: time}).returning();
  await admin.insert(backupSnapshots).values({...key, jobId: job!.id, snapshotId: 'previous', timestamp: time});
  await admin.insert(backupJobs).values([
    {...key, status: 'checkpointed', seedSeriesId: series!.id, seedOrdinal: 1, baseSnapshotId: 'previous'},
    ...(otherSelectionCompletes ? [{...key, status: 'completed' as const, backupMode: 'system_image' as const, completedAt: new Date()}] : []),
  ]);
  const publish = vi.spyOn(getEventBus(), 'publish').mockResolvedValue(series!.id);
  try {
    await withSystemDbAccessContext(checkCompliance);
    const breach = (await admin.select().from(backupSlaEvents)).find(e => e.eventType === 'rpo_breach');
    const published = ['backup.sla_breach', orgId, expect.objectContaining({deviceId, eventType: 'rpo_breach'}),
      'backup-sla-worker', expect.anything()] as const;
    if (otherSelectionCompletes) {
      expect(breach).toBeUndefined();
      expect(publish).not.toHaveBeenCalledWith(...published);
    } else {
      expect(breach).toMatchObject({details: {lastBackupAt: time.toISOString()}, notificationHeld: false, resolvedAt: null});
      expect(publish).toHaveBeenCalledWith(...published);
    }
  } finally {
    publish.mockRestore();
  }
});
