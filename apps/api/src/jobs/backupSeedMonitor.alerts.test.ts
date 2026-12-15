import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { backupSeedSeries } from '../db/schema';

const mocks = vi.hoisted(() => ({
  publish: vi.fn(),
  release: vi.fn(),
  grace: vi.fn(),
  set: vi.fn(() => ({ where: vi.fn() })),
  markers: new Set<string>(),
}));
vi.mock('../db', () => ({ db: { update: () => ({ set: mocks.set }) } }));
vi.mock('../services/redis', () => ({
  getRedisConnection: () => ({
    expire: async (key: string) => Number(mocks.markers.has(key)),
    set: async (key: string) => { mocks.markers.add(key); return 'OK'; },
  }),
}));
vi.mock('../services/eventBus', () => ({ getEventBus: () => ({ publish: mocks.publish }) }));
vi.mock('./backupSlaWorker', () => ({ releaseHeldSeedBreaches: mocks.release, seedGraceDays: mocks.grace }));
vi.mock('../services/backupJobCreation', () => ({}));
vi.mock('../services/backupSeedPromotion', () => ({}));
vi.mock('../services/featureConfigResolver', () => ({}));
vi.mock('./backupEnqueue', () => ({}));
vi.mock('./workerObservability', () => ({}));

import { checkSeedAlerts } from './backupSeedMonitor';

const day = 86_400_000;
const now = new Date('2026-12-14T10:00:00Z');
const series = {
  id: '00000000-0000-4000-8000-000000000001',
  orgId: '00000000-0000-4000-8000-000000000002',
  deviceId: '00000000-0000-4000-8000-000000000003',
  configId: '00000000-0000-4000-8000-000000000004',
  windowSecondsSinceAdvance: 72 * 3600 - 300, reconcileAttempts: 0,
  openedAt: new Date(now.getTime() - 3 * day), hold: null, closedAt: null,
} as typeof backupSeedSeries.$inferSelect;

describe('monitor seed alerts under the series lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.markers.clear();
    mocks.grace.mockResolvedValue(30);
  });

  it('counts only open, online intervals and stalls at 72 hours', async () => {
    await checkSeedAlerts(series, now, false);
    expect(mocks.set).not.toHaveBeenCalled();
    await checkSeedAlerts({ ...series, windowSecondsSinceAdvance: 0 }, now, true);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ windowSecondsSinceAdvance: 300 }));
    expect(mocks.publish).not.toHaveBeenCalled();
    await checkSeedAlerts(series, now, true);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({
      windowSecondsSinceAdvance: 72 * 3600, hold: 'stalled', holdReason: 'no_promotion_72h', stalledSince: now,
    }));
    expect(mocks.publish).toHaveBeenCalledWith('backup.seed_stalled', series.orgId,
      expect.objectContaining({ seriesId: series.id, reason: 'no_promotion_72h' }),
      'backup-seed-monitor', expect.objectContaining({ priority: 'high' }));
    expect(mocks.release).toHaveBeenCalledWith(series.orgId, series.deviceId);
  });

  it('publishes one stall and one overdue per series even across resume and repeated passes', async () => {
    const stalled = { ...series, windowSecondsSinceAdvance: 0, reconcileAttempts: 3 };
    mocks.grace.mockResolvedValue(3);
    await checkSeedAlerts(stalled, now, true);
    await checkSeedAlerts({ ...stalled, hold: 'stalled', holdReason: 'not_converging' }, now, false);
    await checkSeedAlerts(stalled, now, true);
    expect(mocks.publish.mock.calls.map(call => call[0]).sort()).toEqual(['backup.seed_overdue', 'backup.seed_stalled']);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ hold: 'stalled', holdReason: 'not_converging' }));
    const ids = mocks.publish.mock.calls.map(call => call[4].eventId);
    expect(new Set(ids).size).toBe(2);
    await checkSeedAlerts({ ...stalled, id: series.deviceId }, now, true);
    expect(mocks.publish).toHaveBeenCalledTimes(4);
  });

  it('uses wall time from opening for overdue, including paused seeds, and retries failed delivery', async () => {
    const paused = { ...series, hold: 'paused', reconcileAttempts: 3 };
    mocks.grace.mockResolvedValue(3);
    await checkSeedAlerts(paused, new Date(now.getTime() - 1), false);
    expect(mocks.publish).not.toHaveBeenCalled();
    mocks.publish.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(checkSeedAlerts(paused, now, false)).rejects.toThrow('Redis unavailable');
    await checkSeedAlerts(paused, now, false);
    expect(mocks.publish.mock.calls.map(call => call[0])).toEqual(['backup.seed_overdue', 'backup.seed_overdue']);
    expect(mocks.publish.mock.calls[0]![4].eventId).toBe(mocks.publish.mock.calls[1]![4].eventId);
    expect(mocks.release).toHaveBeenCalledWith(series.orgId, series.deviceId);
    expect(mocks.set).not.toHaveBeenCalled();
  });
});

it('attributes a stall event to the device site for site-restricted operators', async () => {
  mocks.markers.clear();
  mocks.grace.mockResolvedValue(30);
  const located = {...series, siteId: '00000000-0000-4000-8000-000000000005'};
  await checkSeedAlerts(located, now, true);
  expect(mocks.publish).toHaveBeenCalledWith('backup.seed_stalled', series.orgId, expect.anything(),
    'backup-seed-monitor', expect.objectContaining({siteId: located.siteId}));
});
