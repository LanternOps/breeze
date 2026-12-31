import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123' },
      scope: 'organization',
      orgId: 'org-123',
      canAccessOrg: () => true,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('./helpers', () => ({
  getDeviceWithOrgAndSiteCheck: vi.fn(),
  getPagination: vi.fn(() => ({ page: 1, limit: 50, offset: 0 })),
  SITE_ACCESS_DENIED: Symbol('SITE_ACCESS_DENIED'),
}));

vi.mock('../../services/featureConfigResolver', () => ({
  resolvePatchConfigForDevice: vi.fn(async () => ({ sources: ['third_party'] })),
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

import { db } from '../../db';
import { devicePatches } from '../../db/schema';
import { getDeviceWithOrgAndSiteCheck } from './helpers';
import { softwareRoutes } from './software';

const DEVICE_ID = '11111111-1111-1111-1111-111111111111';

/**
 * Wire the three reads the route makes: count, inventory page, then the
 * pending third-party updates (captured so a test can inspect the selection).
 */
function mockReads(opts: {
  software: Array<Record<string, unknown>>;
  updateRows: Array<Record<string, unknown>>;
}) {
  const updateSelections: Array<Record<string, unknown>> = [];
  vi.mocked(db.select)
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ count: opts.software.length }]),
      }),
    } as any)
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue(opts.software),
              }),
            }),
          }),
        }),
      }),
    } as any)
    .mockImplementationOnce(((fields: Record<string, unknown>) => {
      updateSelections.push(fields);
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(opts.updateRows),
          }),
        }),
      };
    }) as any);
  return updateSelections;
}

describe('GET /devices/:id/software update annotation', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({
      id: DEVICE_ID,
      orgId: 'org-123',
      osType: 'windows',
    } as never);
    app = new Hono();
    app.route('/devices', softwareRoutes);
  });

  it("sends only this device's reported package id as the update package id, never the shared catalog value", async () => {
    const selections = mockReads({
      software: [{ id: 'sw-1', name: 'Mozilla Firefox', version: '120.0' }],
      updateRows: [
        { title: 'Mozilla Firefox', packageId: null, matchPackageId: 'Mozilla.Firefox', version: '121.0', source: 'third_party' },
      ],
    });

    const res = await app.request(`/devices/${DEVICE_ID}/software`);

    expect(res.status).toBe(200);
    expect(selections).toHaveLength(1);
    expect(selections[0]!.packageId).toBe(devicePatches.reportedPackageId);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ updateAvailable: true, updatePackageId: null, availableVersion: '121.0' });
  });

  it('still drops a name shared by two different catalog packages as ambiguous', async () => {
    mockReads({
      software: [{ id: 'sw-1', name: 'Microsoft Visual C++ 2015 Redistributable (x64)', version: '14.0' }],
      updateRows: [
        { title: 'Microsoft Visual C++ 2015 Redistributable (x64)', packageId: null, matchPackageId: 'Microsoft.VCRedist.2015+.x64', version: '14.4', source: 'third_party' },
        { title: 'Microsoft Visual C++ 2015 Redistributable (x86)', packageId: null, matchPackageId: 'Microsoft.VCRedist.2015+.x86', version: '14.4', source: 'third_party' },
      ],
    });

    const res = await app.request(`/devices/${DEVICE_ID}/software`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ updateAvailable: false, updatePackageId: null });
  });
});
