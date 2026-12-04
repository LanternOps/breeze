import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// Disk space over time W03 (#13090): GET /devices/:id/disks/history validates
// the query, runs the same org/site device check as GET /:id/disks, and only
// then delegates to the history builder. The authorization chokepoint is
// mocked at the helper boundary (as hardware.memory.test.ts does); the
// builder itself is covered on real Postgres by
// deviceVolumeHistoryRead.integration.test.ts.

const m = vi.hoisted(() => ({
  select: vi.fn(),
  deviceCheck: vi.fn(),
  load: vi.fn(),
}));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: m.select },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'], canAccessOrg: () => true });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('./helpers', () => ({
  SITE_ACCESS_DENIED: Symbol.for('test-site-denied'),
  getDeviceWithOrgAndSiteCheck: m.deviceCheck,
}));

vi.mock('../../services/deviceVolumeHistoryRead', async (orig) => ({
  ...(await orig<typeof import('../../services/deviceVolumeHistoryRead')>()),
  loadDeviceVolumeHistory: m.load,
}));

import { hardwareRoutes } from './hardware';
import { SITE_ACCESS_DENIED } from './helpers';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE = { id: DEVICE_ID, orgId: 'org-1', siteId: 'site-1', osType: 'windows' };

function get(qs = '') {
  return new Hono().route('/devices', hardwareRoutes).request(`/devices/${DEVICE_ID}/disks/history${qs}`);
}

describe('GET /devices/:id/disks/history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    m.deviceCheck.mockResolvedValue(DEVICE);
    m.load.mockResolvedValue({ data: [], startDate: '2026-09-05', endDate: '2026-12-03' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('404 for an unknown device, 403 for a denied site, and no read in either case', async () => {
    m.deviceCheck.mockResolvedValueOnce(null);
    const missing = await get();
    expect(missing.status).toBe(404);

    m.deviceCheck.mockResolvedValueOnce(SITE_ACCESS_DENIED);
    const denied = await get();
    expect(denied.status).toBe(403);

    expect(m.load).not.toHaveBeenCalled();
    expect(m.select).not.toHaveBeenCalled();
  });

  it('checks the device before anything is read, with the route\'s device id', async () => {
    await get();
    expect(m.deviceCheck).toHaveBeenCalledWith(expect.anything(), DEVICE_ID, expect.objectContaining({ orgId: 'org-1' }));
    expect(m.deviceCheck.mock.invocationCallOrder[0]).toBeLessThan(m.load.mock.invocationCallOrder[0]!);
  });

  it('defaults to 90 days ending today (UTC)', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(m.load).toHaveBeenCalledWith(
      { id: DEVICE_ID, orgId: 'org-1', osType: 'windows' },
      { startDay: '2026-09-05', endDay: '2026-12-03', all: false },
      expect.any(Date),
    );
    expect((m.load.mock.calls[0]![2] as Date).toISOString()).toBe('2026-12-03T12:00:00.000Z');
  });

  it('uses the UTC day, not the host\'s local day, just before and after UTC midnight', async () => {
    vi.setSystemTime(new Date('2026-12-03T23:59:59Z'));
    await get('?range=30d');
    expect(m.load.mock.calls[0]![1]).toEqual({ startDay: '2026-11-04', endDay: '2026-12-03', all: false });
    vi.setSystemTime(new Date('2026-12-04T00:00:01Z'));
    await get('?range=30d');
    expect(m.load.mock.calls[1]![1]).toEqual({ startDay: '2026-11-05', endDay: '2026-12-04', all: false });
  });

  it.each([
    ['30d', { startDay: '2026-11-04', endDay: '2026-12-03', all: false }],
    ['90d', { startDay: '2026-09-05', endDay: '2026-12-03', all: false }],
    ['1y', { startDay: '2025-12-04', endDay: '2026-12-03', all: false }],
    ['all', { startDay: '2016-12-06', endDay: '2026-12-03', all: true }],
  ])('range=%s is accepted and resolved', async (range, window) => {
    const res = await get(`?range=${range}`);
    expect(res.status).toBe(200);
    expect(m.load.mock.calls[0]![1]).toEqual(window);
  });

  it('passes an explicit date pair through, up to the 3650-day span', async () => {
    expect((await get('?startDate=2026-11-01&endDate=2026-11-30')).status).toBe(200);
    expect(m.load.mock.calls[0]![1]).toEqual({ startDay: '2026-11-01', endDay: '2026-11-30', all: false });
    expect((await get('?startDate=2026-11-01&endDate=2026-11-01')).status).toBe(200);
    // 2016-12-06 .. 2026-12-03 is exactly 3650 days.
    expect((await get('?startDate=2016-12-06&endDate=2026-12-03')).status).toBe(200);
    expect((await get('?startDate=2024-02-29&endDate=2024-03-01')).status).toBe(200);
    expect(m.load).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['range=7d'],
    ['range='],
    ['range=ALL'],
    ['startDate=2026-11-01'],
    ['endDate=2026-11-30'],
    ['startDate=2026-02-30&endDate=2026-03-02'],
    ['startDate=2025-02-29&endDate=2025-03-02'],
    ['startDate=2026-11-30&endDate=2026-11-01'],
    ['startDate=2016-12-05&endDate=2026-12-03'],
    ['startDate=2016-01-01&endDate=2026-11-01'],
    ['range=30d&startDate=2026-11-01&endDate=2026-11-30'],
    ['range=90d&startDate=2026-11-01'],
    ['startDate=11/01/2026&endDate=11/30/2026'],
    ['startDate=2026-11-01T00:00:00Z&endDate=2026-11-30'],
    ['startDate=2026-1-01&endDate=2026-11-30'],
    ['startDate=0000-01-01&endDate=0000-01-02'],
    ['startDate=2026-11-01&endDate='],
  ])('400 for %s', async (qs) => {
    const res = await get(`?${qs}`);
    expect(res.status).toBe(400);
    expect(m.load).not.toHaveBeenCalled();
    expect(m.deviceCheck).not.toHaveBeenCalled();
  });

  it('returns the service response unchanged', async () => {
    const body = {
      data: [{
        volumeId: 'v-c', volumeKey: 'C:\\', mountPoint: 'C:\\', fsType: 'NTFS', isSystemVolume: true,
        current: { totalBytes: 100, usedBytes: 60, freeBytes: 40 },
        firstRecordedOn: '2026-11-20', lastRecordedOn: '2026-12-03',
        series: [{ day: '2026-12-03', totalBytes: 100, usedBytes: 60, freeBytes: 40, estimated: false }],
        forecast: null, sharesCapacityWith: null,
      }],
      startDate: '2026-09-05',
      endDate: '2026-12-03',
    };
    m.load.mockResolvedValueOnce(body);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
  });
});
