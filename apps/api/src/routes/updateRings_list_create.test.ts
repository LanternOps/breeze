import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { updateRingRoutes } from './updateRings';

const RING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RING_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const PARTNER_ID_2 = '44444444-4444-4444-4444-444444444444';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('./updateRingsHelpers', () => ({
  resolveRingDeviceCounts: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIds: vi.fn().mockResolvedValue([]),
  resolveRingDeviceCountsWithWarnings: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIdsWithWarnings: vi.fn().mockResolvedValue({ deviceIds: [], warnings: [] }),
}));

const usedRings = vi.hoisted(() => vi.fn(async (_ids: string[]) => new Set<string>()));
vi.mock('./updateRingLinkedPolicies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./updateRingLinkedPolicies')>()),
  getRingIdsUsedByPolicies: usedRings,
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  patchPolicies: {
    id: 'id',
    partnerId: 'partnerId',
    name: 'name',
    description: 'description',
    enabled: 'enabled',
    ringOrder: 'ringOrder',
    deferralDays: 'deferralDays',
    deadlineDays: 'deadlineDays',
    gracePeriodHours: 'gracePeriodHours',
    categories: 'categories',
    excludeCategories: 'excludeCategories',
    autoApprove: 'autoApprove',
    categoryRules: 'categoryRules',
    appRules: 'appRules',
    featureUpdates: 'featureUpdates',
    holdFailingVersions: 'holdFailingVersions',
    restorePreviousOnMissing: 'restorePreviousOnMissing',
    targets: 'targets',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
    createdBy: 'createdBy',
    kind: 'kind',
  },
  patchApprovals: {
    partnerId: 'partnerId',
    ringId: 'ringId',
    patchId: 'patchId',
    status: 'status'
  },
  patchJobs: {
    id: 'id',
    name: 'name',
    ringId: 'ringId',
    status: 'status',
    devicesTotal: 'devicesTotal',
    devicesCompleted: 'devicesCompleted',
    devicesFailed: 'devicesFailed',
    createdAt: 'createdAt'
  },
  patches: {
    id: 'id',
    title: 'title',
    description: 'description',
    source: 'source',
    severity: 'severity',
    category: 'category',
    osTypes: 'osTypes',
    releaseDate: 'releaseDate',
    requiresReboot: 'requiresReboot',
    downloadSizeMb: 'downloadSizeMb',
    createdAt: 'createdAt'
  },
  devicePatches: {
    deviceId: 'deviceId',
    patchId: 'patchId',
    status: 'status'
  },
  devices: {
    id: 'id',
    orgId: 'orgId'
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'partner@example.com', name: 'Partner User' },
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      partnerOrgAccess: 'all',
      accessibleOrgIds: [],
      canAccessOrg: () => false
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next())
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';

function makeRing(overrides: Record<string, unknown> = {}) {
  return {
    id: RING_ID,
    partnerId: PARTNER_ID,
    name: 'Test Ring',
    description: 'A test update ring',
    enabled: true,
    ringOrder: 1,
    deferralDays: 7,
    deadlineDays: 14,
    gracePeriodHours: 4,
    categories: [],
    excludeCategories: [],
    autoApprove: {},
    categoryRules: [],
    targets: {},
    createdBy: 'user-123',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides
  };
}


describe('updateRings routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'partner@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        partnerOrgAccess: 'all',
        accessibleOrgIds: [],
        canAccessOrg: () => false
      });
      return next();
    });
    app = new Hono();
    app.route('/update-rings', updateRingRoutes);
  });

  // ----------------------------------------------------------------
  // GET / - List rings
  // ----------------------------------------------------------------
  describe('GET /update-rings', () => {
    it.each(['all', 'selected'] as const)('tells which rings no policy uses only to a caller who sees every policy (%s, #15182)', async (partnerOrgAccess) => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', { user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess, accessibleOrgIds: [], canAccessOrg: () => false });
        return next();
      });
      usedRings.mockResolvedValue(new Set([RING_ID]));
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([makeRing(), makeRing({ id: RING_ID_2 })]) }) }),
      } as any);

      const res = await app.request('/update-rings', { headers: { Authorization: 'Bearer token' } });

      const { data } = await res.json();
      expect(data.map((ring: { usedByPolicy?: boolean }) => ring.usedByPolicy)).toEqual(partnerOrgAccess === 'all' ? [true, false] : [undefined, undefined]);
      if (partnerOrgAccess !== 'all') expect(usedRings).not.toHaveBeenCalled();
    });

    it('should list rings for the partner', async () => {
      const rings = [
        makeRing({ name: 'Default', ringOrder: 0 }),
        makeRing({ id: RING_ID_2, name: 'Pilot', ringOrder: 1 })
      ];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue(rings)
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
    });

    it('should list rings across multiple partners for system scope', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin' },
          scope: 'system',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true
        });
        return next();
      });

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([
              makeRing({ id: RING_ID, partnerId: PARTNER_ID, name: 'Pilot' }),
              makeRing({ id: RING_ID_2, partnerId: PARTNER_ID_2, name: 'Broad' })
            ])
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
    });

    it('should return 403 for org-scope callers', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'org@example.com', name: 'Org User' },
          scope: 'organization',
          orgId: '11111111-1111-1111-1111-111111111111',
          partnerId: null,
          accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
          canAccessOrg: (id: string) => id === '11111111-1111-1111-1111-111111111111'
        });
        return next();
      });

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it('no longer returns sources in ring list responses', async () => {
      // The sources column was dropped (#3151), so a real DB response
      // (and thus this mock) has no `sources` key at all.
      const rings = [makeRing({ name: 'Default', ringOrder: 0 })];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue(rings)
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.length).toBeGreaterThan(0);
      for (const ring of body.data) {
        expect(ring).not.toHaveProperty('sources');
      }

      // The select projection itself must not request the sources column.
      const projection = vi.mocked(db.select).mock.calls[0]![0] as Record<string, unknown>;
      expect(projection).not.toHaveProperty('sources');
    });

    it('returns each ring\'s appRules (#8184)', async () => {
      const rules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([makeRing({ appRules: rules })])
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const projection = vi.mocked(db.select).mock.calls[0]![0] as Record<string, unknown>;
      expect(projection.appRules).toBe('appRules');
      const body = await res.json();
      expect(body.data[0].appRules).toEqual(rules);
    });

    it('returns each ring\'s featureUpdates policy', async () => {
      const pin = { mode: 'pin', product: 'windows-11', targetVersion: '25H2' };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([makeRing({ featureUpdates: pin })])
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const projection = vi.mocked(db.select).mock.calls[0]![0] as Record<string, unknown>;
      expect(projection.featureUpdates).toBe('featureUpdates');
      expect((await res.json()).data[0].featureUpdates).toEqual(pin);
    });

    it('returns each ring\'s holdFailingVersions and restorePreviousOnMissing switches (#14133)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([
              makeRing({ holdFailingVersions: false, restorePreviousOnMissing: true }),
            ])
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const projection = vi.mocked(db.select).mock.calls[0]![0] as Record<string, unknown>;
      expect(projection.holdFailingVersions).toBe('holdFailingVersions');
      expect(projection.restorePreviousOnMissing).toBe('restorePreviousOnMissing');
      const ring = (await res.json()).data[0];
      expect(ring.holdFailingVersions).toBe(false);
      expect(ring.restorePreviousOnMissing).toBe(true);
    });
  });

  // ----------------------------------------------------------------
  // POST / - Create ring
  // ----------------------------------------------------------------
  describe('POST /update-rings', () => {
    it('should create a new ring for the authenticated partner', async () => {
      const created = makeRing();
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([created])
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Test Ring',
          deferralDays: 7,
          ringOrder: 1
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.name).toBe('Test Ring');
    });

    it('persists appRules on create (#8184)', async () => {
      const rules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing({ appRules: rules })])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Ring With Rules', appRules: rules })
      });

      expect(res.status).toBe(201);
      const inserted = valuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.appRules).toEqual(rules);
      expect((await res.json()).appRules).toEqual(rules);
    });

    it('defaults appRules to [] on create when omitted (#8184)', async () => {
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing()])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'No Rules' })
      });

      expect(res.status).toBe(201);
      expect((valuesMock.mock.calls[0]![0] as Record<string, unknown>).appRules).toEqual([]);
    });

    it('defaults featureUpdates to block on create when omitted', async () => {
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing()])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'No Feature Policy' })
      });

      expect(res.status).toBe(201);
      expect((valuesMock.mock.calls[0]![0] as Record<string, unknown>).featureUpdates).toEqual({ mode: 'block' });
    });

    it('persists both ring switches on create (#14133)', async () => {
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          makeRing({ holdFailingVersions: false, restorePreviousOnMissing: false }),
        ])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Switches Off', holdFailingVersions: false, restorePreviousOnMissing: false })
      });

      expect(res.status).toBe(201);
      const inserted = valuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.holdFailingVersions).toBe(false);
      expect(inserted.restorePreviousOnMissing).toBe(false);
      const body = await res.json();
      expect(body.holdFailingVersions).toBe(false);
      expect(body.restorePreviousOnMissing).toBe(false);
    });

    it('defaults both ring switches to true on create when omitted (#14133)', async () => {
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing()])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Defaults' })
      });

      expect(res.status).toBe(201);
      const inserted = valuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.holdFailingVersions).toBe(true);
      expect(inserted.restorePreviousOnMissing).toBe(true);
    });

    it('rejects a non-boolean ring switch on create with 400 (#14133)', async () => {
      vi.mocked(db.insert).mockClear();
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Bad', holdFailingVersions: 'no' })
      });
      expect(res.status).toBe(400);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('persists a feature-update pin on create, upper-casing the release', async () => {
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } })])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Pinned', featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25h2' } })
      });

      expect(res.status).toBe(201);
      expect((valuesMock.mock.calls[0]![0] as Record<string, unknown>).featureUpdates)
        .toEqual({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' });
    });

    it('rejects a feature-update pin without a release with 400', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Bad Pin', featureUpdates: { mode: 'pin', product: 'windows-11' } })
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects duplicate appRules (same canonical key) on create with 400 (#8184)', async () => {
      vi.mocked(db.insert).mockClear();
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Dup',
          appRules: [
            { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
            { source: 'custom', packageId: 'mozilla.firefox', action: 'block' }
          ]
        })
      });

      expect(res.status).toBe(400);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('stamps explicit third-party defaults when an old-shape autoApprove omits them on create', async () => {
      // No stored row to preserve on create: omitted third-party fields become
      // explicit false/null (fail-closed), never schema-defaulted surprises.
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([makeRing()])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Old Shape Ring',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 2 }
        })
      });

      expect(res.status).toBe(201);
      const inserted = valuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.autoApprove).toEqual({
        enabled: true,
        severities: ['critical'],
        deferralDays: 2,
        thirdPartyApps: false,
        thirdPartyDeferralDays: null,
        autoApproveUnrated: false
      });
    });

    it('should resolve partnerId from the query string for system users', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin' },
          scope: 'system',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true
        });
        return next();
      });

      const created = makeRing({ partnerId: PARTNER_ID });
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([created])
        })
      } as any);

      const res = await app.request(`/update-rings?partnerId=${PARTNER_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Test Ring', deferralDays: 7, ringOrder: 1 })
      });

      expect(res.status).toBe(201);
    });

    it('should validate required fields (missing name)', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('should reject partner creating ring for a different partner', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Ring',
          partnerId: PARTNER_ID_2
        })
      });

      expect(res.status).toBe(403);
    });

    it('should reject org-scope callers', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'org@example.com', name: 'Org User' },
          scope: 'organization',
          orgId: '11111111-1111-1111-1111-111111111111',
          partnerId: null,
          accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
          canAccessOrg: (id: string) => id === '11111111-1111-1111-1111-111111111111'
        });
        return next();
      });

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Ring' })
      });

      expect(res.status).toBe(403);
    });

    it('should validate deferralDays range', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Ring',
          deferralDays: 999
        })
      });

      expect(res.status).toBe(400);
    });

    // #1317: ring now owns the typed auto-approve gate.
    it('should accept a typed autoApprove gate', async () => {
      const autoApprove = { enabled: true, severities: ['critical', 'important'], deferralDays: 7 };
      const created = makeRing({ autoApprove });
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([created])
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Ring', autoApprove })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.autoApprove).toEqual(autoApprove);
    });

    it('should reject autoApprove enabled with no severities (fail-closed)', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Ring',
          autoApprove: { enabled: true, severities: [], deferralDays: 0 }
        })
      });

      expect(res.status).toBe(400);
    });

    it('should reject autoApprove deferralDays out of range', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Ring',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 9999 }
        })
      });

      expect(res.status).toBe(400);
    });

    it('creates a third-party-only ring (empty severities + thirdPartyApps)', async () => {
      const autoApprove = {
        enabled: true,
        severities: [] as string[],
        deferralDays: 0,
        thirdPartyApps: true,
        thirdPartyDeferralDays: 14
      };
      const created = makeRing({ autoApprove });
      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([created])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Third Party Ring', autoApprove })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.autoApprove).toEqual(autoApprove);

      const insertValues = valuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(insertValues.autoApprove).toMatchObject({
        thirdPartyApps: true,
        thirdPartyDeferralDays: 14
      });
    });

    it('rejects a third_party_app category rule with a helpful message', async () => {
      const res = await app.request('/update-rings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Ring',
          categoryRules: [{ category: 'third_party_app', autoApprove: true }]
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(JSON.stringify(body)).toContain('thirdPartyApps');
    });
  });

});
