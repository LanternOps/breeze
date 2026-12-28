import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { updateRingRoutes } from './updateRings';

const RING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const PARTNER_ID_2 = '44444444-4444-4444-4444-444444444444';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

const { linkedMock } = vi.hoisted(() => ({ linkedMock: vi.fn() }));
vi.mock('./updateRingLinkedPolicies', () => ({
  getRingLinkedPolicies: linkedMock,
  linkedPolicyPayload: (l: unknown[]) => ({ linkedPolicies: l, linkedPolicyCount: l.length }),
}));
import { writeRouteAudit } from '../services/auditEvents';

const { cancelQueuedMock } = vi.hoisted(() => ({ cancelQueuedMock: vi.fn() }));
vi.mock('../services/updateRingQueuedWork', () => ({
  cancelQueuedRingPatchWork: cancelQueuedMock,
}));

vi.mock('./updateRingsHelpers', () => ({
  resolveRingDeviceCounts: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIds: vi.fn().mockResolvedValue([]),
  resolveRingDeviceCountsWithWarnings: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIdsWithWarnings: vi.fn().mockResolvedValue({ deviceIds: [], warnings: [] }),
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
    linkedMock.mockResolvedValue([]);
    cancelQueuedMock.mockResolvedValue({ cancelledJobIds: [], cancelledInstallCount: 0 });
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
  // GET /:id - Ring detail
  // ----------------------------------------------------------------
  describe('GET /update-rings/:id', () => {
    it('should return ring detail with compliance summary', async () => {
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeRing()])
            })
          })
        } as any)
        // approval counts
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { patchId: 'p1', status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
              { patchId: 'p2', status: 'pending', ringId: RING_ID, updatedAt: new Date('2026-02-01') }
            ])
          })
        } as any)
        // recent jobs
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              })
            })
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(RING_ID);
      expect(body.approvalSummary).toBeDefined();
      expect(body.recentJobs).toBeDefined();
    });

    it('returns the ring appRules (#8184) — the lookup reads every column', async () => {
      const rules = [{ source: 'custom', packageId: 'acme.tool', action: 'pin', pinnedVersion: '1.2' }];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeRing({ appRules: rules })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // No explicit projection: a future one must remember app_rules.
      expect(vi.mocked(db.select).mock.calls[0]).toEqual([]);
      const body = await res.json();
      expect(body.appRules).toEqual(rules);
    });

    it('should return 404 for non-existent ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 for ring from a different partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeRing({ partnerId: PARTNER_ID_2 })])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it('should reject invalid UUID param', async () => {
      const res = await app.request('/update-rings/not-a-uuid', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
    });

    it('no longer returns sources in ring detail responses', async () => {
      vi.mocked(db.select)
        // ring lookup — the sources column was dropped (#3151), so a real
        // full-row select never returns it and neither must the response.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeRing()])
            })
          })
        } as any)
        // approval rows
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any)
        // recent jobs
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              })
            })
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).not.toHaveProperty('sources');
    });
  });

  // ----------------------------------------------------------------
  // PATCH /:id - Update ring
  // ----------------------------------------------------------------
  describe('PATCH /update-rings/:id', () => {
    it('should update a ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([makeRing({ name: 'Updated Ring' })])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated Ring' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated Ring');
    });

    it('should return 404 for non-existent ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 for ring from a different partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID_2 }])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Hack' })
      });

      expect(res.status).toBe(403);
    });

    // #1317: ring update accepts the typed auto-approve gate.
    it('should update a ring autoApprove gate', async () => {
      const autoApprove = { enabled: true, severities: ['critical'], deferralDays: 3 };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([makeRing({ autoApprove })])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.autoApprove).toEqual(autoApprove);
    });

    it('should reject a PATCH autoApprove enabled with no severities', async () => {
      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove: { enabled: true, severities: [], deferralDays: 0 } })
      });

      expect(res.status).toBe(400);
    });

    it('PATCH persists thirdPartyApps and thirdPartyDeferralDays', async () => {
      const autoApprove = {
        enabled: true,
        severities: [] as string[],
        deferralDays: 0,
        thirdPartyApps: true,
        thirdPartyDeferralDays: 21
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing({ autoApprove })])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.autoApprove).toEqual(autoApprove);

      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toMatchObject({
        thirdPartyApps: true,
        thirdPartyDeferralDays: 21
      });
    });

    it('accepts autoApproveUnrated on the default rule and persists it in auto_approve', async () => {
      const autoApprove = {
        enabled: true,
        severities: ['critical'] as string[],
        deferralDays: 0,
        autoApproveUnrated: true
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing({ autoApprove })])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.autoApprove.autoApproveUnrated).toBe(true);

      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toMatchObject({ autoApproveUnrated: true });
    });

    it('accepts autoApproveUnrated on a category rule override and persists it in category_rules', async () => {
      const categoryRules = [
        { category: 'security', autoApprove: true, autoApproveSeverities: ['critical'], autoApproveUnrated: true }
      ];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing({ categoryRules })])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ categoryRules })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.categoryRules[0].autoApproveUnrated).toBe(true);

      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect((updateFields.categoryRules as Array<Record<string, unknown>>)[0]).toMatchObject({
        autoApproveUnrated: true
      });
    });

    it('PATCH with an old-shape autoApprove preserves a stored autoApproveUnrated: true (merge, not replace)', async () => {
      // Mirrors the thirdPartyApps preservation test above: a pre-W02 client
      // replaying {enabled, severities, deferralDays} must not silently reset
      // a ring's unrated-patch opt-in it doesn't know about.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: RING_ID,
              partnerId: PARTNER_ID,
              autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, autoApproveUnrated: true }
            }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing()])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove: { enabled: true, severities: ['important'], deferralDays: 5 } })
      });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toMatchObject({ autoApproveUnrated: true });
    });

    it('PATCH with an old-shape autoApprove preserves the stored third-party opt-in (merge, not replace)', async () => {
      // A pre-2026-08 client replays {enabled, severities, deferralDays} — the
      // absent third-party fields must carry the stored row's values instead
      // of resetting a toggle the client doesn't know about.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: RING_ID,
              partnerId: PARTNER_ID,
              autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: true, thirdPartyDeferralDays: 9 }
            }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing()])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove: { enabled: true, severities: ['important'], deferralDays: 5 } })
      });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toEqual({
        enabled: true,
        severities: ['important'],
        deferralDays: 5,
        thirdPartyApps: true,
        thirdPartyDeferralDays: 9,
        autoApproveUnrated: false
      });
    });

    it('PATCH derives the preserved third-party opt-in from a legacy stored row without the field', async () => {
      // Stored pre-backfill severity ring: absent thirdPartyApps derives true
      // (the old #2218 exemption), so an old-shape write keeps 3P on.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: RING_ID,
              partnerId: PARTNER_ID,
              autoApprove: { enabled: true, severities: ['critical'] }
            }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing()])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove: { enabled: true, severities: ['critical'], deferralDays: 3 } })
      });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toMatchObject({ thirdPartyApps: true, thirdPartyDeferralDays: null });
    });

    it('PATCH with an explicit thirdPartyApps:false overrides the stored opt-in', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: RING_ID,
              partnerId: PARTNER_ID,
              autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: true, thirdPartyDeferralDays: 9 }
            }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing()])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null } })
      });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.autoApprove).toMatchObject({ thirdPartyApps: false, thirdPartyDeferralDays: null });
    });

    it('PATCH silently strips a sources payload (unknown key) — the DB update never sees it', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing()])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        // Zod strips unknown keys by default, so `sources` is silently dropped
        // rather than rejected — assert the DB update call never sees it.
        body: JSON.stringify({ sources: ['third_party'] })
      });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields).not.toHaveProperty('sources');
    });

    const patchRing = (row: Record<string, unknown>) => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeRing(row)])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);
      return { setMock };
    };
    const patch = (body: Record<string, unknown>) =>
      app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(body)
      });

    it('PATCH persists appRules (#8184)', async () => {
      const rules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
      const { setMock } = patchRing({ appRules: rules });

      const res = await patch({ name: 'Renamed', appRules: rules });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.name).toBe('Renamed');
      expect(updateFields.appRules).toEqual(rules);
      expect((await res.json()).appRules).toEqual(rules);
    });

    it('PATCH can clear appRules with an empty array (#8184)', async () => {
      const { setMock } = patchRing({ appRules: [] });
      const res = await patch({ appRules: [] });
      expect(res.status).toBe(200);
      expect((setMock.mock.calls[0]![0] as Record<string, unknown>).appRules).toEqual([]);
    });

    it('PATCH omitting appRules leaves the column untouched (#8184)', async () => {
      const { setMock } = patchRing({});
      const res = await patch({ name: 'Renamed' });
      expect(res.status).toBe(200);
      expect(setMock.mock.calls[0]![0]).not.toHaveProperty('appRules');
    });

    it('PATCH persists both ring switches and returns them (#14133)', async () => {
      const { setMock } = patchRing({ holdFailingVersions: false, restorePreviousOnMissing: false });

      const res = await patch({ holdFailingVersions: false, restorePreviousOnMissing: false });

      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.holdFailingVersions).toBe(false);
      expect(updateFields.restorePreviousOnMissing).toBe(false);
      const body = await res.json();
      expect(body.holdFailingVersions).toBe(false);
      expect(body.restorePreviousOnMissing).toBe(false);
    });

    it('PATCH can turn one switch back on without touching the other (#14133)', async () => {
      const { setMock } = patchRing({ holdFailingVersions: true });
      const res = await patch({ holdFailingVersions: true });
      expect(res.status).toBe(200);
      const updateFields = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(updateFields.holdFailingVersions).toBe(true);
      expect(updateFields).not.toHaveProperty('restorePreviousOnMissing');
    });

    it('PATCH omitting the ring switches leaves both columns untouched (#14133)', async () => {
      const { setMock } = patchRing({});
      const res = await patch({ name: 'Renamed' });
      expect(res.status).toBe(200);
      expect(setMock.mock.calls[0]![0]).not.toHaveProperty('holdFailingVersions');
      expect(setMock.mock.calls[0]![0]).not.toHaveProperty('restorePreviousOnMissing');
    });

    it('PATCH rejects duplicate appRules (same canonical key) with 400 (#8184)', async () => {
      vi.mocked(db.update).mockClear();
      const res = await patch({
        appRules: [
          { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
          { source: 'custom', packageId: 'mozilla.firefox', action: 'block' }
        ]
      });
      expect(res.status).toBe(400);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // DELETE /:id - Soft delete ring
  // ----------------------------------------------------------------
  describe('DELETE /update-rings/:id', () => {
    it('should soft-delete (disable) a ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('should return 404 for non-existent ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 for ring from a different partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID_2, name: 'Ring' }])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });
  });


  describe('linked policies (#8909)', () => {
    const LINKED = [
      { id: 'pol-partner', name: 'Partner-wide policy', orgId: null },
      { id: 'pol-org', name: 'Org policy', orgId: 'org-1' },
    ];
    const ringSelect = (row: Record<string, unknown>) =>
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([row]) })
        })
      } as any);
    const updateOk = (returning?: unknown) =>
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([returning ?? makeRing({ enabled: false })])
          }))
        })
      } as any);

    beforeEach(() => { linkedMock.mockReset(); vi.mocked(writeRouteAudit).mockClear(); });

    it('DELETE returns linkedPolicies + count and audits the count and ids', async () => {
      linkedMock.mockResolvedValue(LINKED);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' });
      updateOk();
      const res = await app.request(`/update-rings/${RING_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.linkedPolicyCount).toBe(2);
      expect(body.linkedPolicies).toEqual(LINKED);
      expect(linkedMock).toHaveBeenCalledWith(RING_ID);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'update_ring.delete',
        details: expect.objectContaining({ linkedPolicyCount: 2, linkedPolicyIds: ['pol-partner', 'pol-org'] }),
      }));
    });

    it('DELETE/PATCH-disable: a failing lookup is a 500 and the ring is not written', async () => {
      linkedMock.mockRejectedValue(new Error('boom'));
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' });
      const del = await app.request(`/update-rings/${RING_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
      expect(del.status).toBe(500);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, autoApprove: {}, enabled: true });
      const patch = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(patch.status).toBe(500);
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('DELETE with no links reports zero', async () => {
      linkedMock.mockResolvedValue([]);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' });
      updateOk();
      const res = await app.request(`/update-rings/${RING_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
      const body = await res.json();
      expect(body.linkedPolicyCount).toBe(0);
      expect(body.linkedPolicies).toEqual([]);
    });

    it('PATCH enabled:false returns linked policies and audits the count', async () => {
      linkedMock.mockResolvedValue(LINKED);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, autoApprove: {}, enabled: true });
      updateOk(makeRing({ enabled: false }));
      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.linkedPolicyCount).toBe(2);
      expect(body.linkedPolicies).toEqual(LINKED);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'update_ring.update',
        details: expect.objectContaining({ linkedPolicyCount: 2, linkedPolicyIds: ['pol-partner', 'pol-org'] }),
      }));
    });

    it('PATCH that does not disable the ring does not look up links', async () => {
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID, autoApprove: {}, enabled: true });
      updateOk(makeRing({ name: 'x' }));
      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      });
      expect(res.status).toBe(200);
      expect(linkedMock).not.toHaveBeenCalled();
      expect((await res.json()).linkedPolicyCount).toBeUndefined();
    });

    it('GET /:id/linked-policies returns the payload', async () => {
      linkedMock.mockResolvedValue(LINKED);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID });
      const res = await app.request(`/update-rings/${RING_ID}/linked-policies`, { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ linkedPolicies: LINKED, linkedPolicyCount: 2 });
    });

    it('GET /:id/linked-policies is 404 for unknown ring and 403 for another partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any);
      expect((await app.request(`/update-rings/${RING_ID}/linked-policies`)).status).toBe(404);
      ringSelect({ id: RING_ID, partnerId: PARTNER_ID_2 });
      expect((await app.request(`/update-rings/${RING_ID}/linked-policies`)).status).toBe(403);
      expect(linkedMock).not.toHaveBeenCalled();
    });

    describe('queued patch work (#8909 item 2)', () => {
      const CANCELLED = { cancelledJobIds: ['job-1', 'job-2'], cancelledInstallCount: 3 };

      it('DELETE cancels queued work AFTER disabling the ring, and reports + audits it', async () => {
        linkedMock.mockResolvedValue([]);
        cancelQueuedMock.mockResolvedValue(CANCELLED);
        ringSelect({ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' });
        updateOk();
        const res = await app.request(`/update-rings/${RING_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
        expect(res.status).toBe(200);
        expect(cancelQueuedMock).toHaveBeenCalledWith(RING_ID, 'ring_deleted');
        // The sweep must run after the ring row is written: it is the write's
        // row lock that waits out in-flight dispatches.
        expect(vi.mocked(db.update).mock.invocationCallOrder[0]!)
          .toBeLessThan(cancelQueuedMock.mock.invocationCallOrder[0]!);
        const body = await res.json();
        expect(body.cancelledPatchJobCount).toBe(2);
        expect(body.cancelledDeviceInstallCount).toBe(3);
        expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          action: 'update_ring.delete',
          details: expect.objectContaining({
            cancelledPatchJobCount: 2,
            cancelledPatchJobIds: ['job-1', 'job-2'],
            cancelledDeviceInstallCount: 3,
            cancelReason: 'ring_deleted',
          }),
        }));
      });

      it('PATCH enabled:false cancels with ring_disabled and audits it', async () => {
        linkedMock.mockResolvedValue([]);
        cancelQueuedMock.mockResolvedValue(CANCELLED);
        ringSelect({ id: RING_ID, partnerId: PARTNER_ID, autoApprove: {}, enabled: true });
        updateOk(makeRing({ enabled: false }));
        const res = await app.request(`/update-rings/${RING_ID}`, {
          method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        expect(res.status).toBe(200);
        expect(cancelQueuedMock).toHaveBeenCalledWith(RING_ID, 'ring_disabled');
        expect(vi.mocked(db.update).mock.invocationCallOrder[0]!)
          .toBeLessThan(cancelQueuedMock.mock.invocationCallOrder[0]!);
        const body = await res.json();
        expect(body.cancelledPatchJobCount).toBe(2);
        expect(body.cancelledDeviceInstallCount).toBe(3);
        expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          action: 'update_ring.update',
          details: expect.objectContaining({ cancelledPatchJobIds: ['job-1', 'job-2'], cancelReason: 'ring_disabled' }),
        }));
      });

      it('PATCH that does not disable the ring cancels nothing', async () => {
        ringSelect({ id: RING_ID, partnerId: PARTNER_ID, autoApprove: {}, enabled: true });
        updateOk(makeRing({ name: 'x' }));
        const res = await app.request(`/update-rings/${RING_ID}`, {
          method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'x', enabled: true }),
        });
        expect(res.status).toBe(200);
        expect(cancelQueuedMock).not.toHaveBeenCalled();
        expect((await res.json()).cancelledPatchJobCount).toBeUndefined();
      });

      it('a failing sweep fails the request (the transaction rolls the disable back) and writes no audit', async () => {
        linkedMock.mockResolvedValue([]);
        cancelQueuedMock.mockRejectedValue(new Error('sweep failed'));
        ringSelect({ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' });
        updateOk();
        const res = await app.request(`/update-rings/${RING_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });
        expect(res.status).toBe(500);
        expect(writeRouteAudit).not.toHaveBeenCalled();
      });
    });
  });

});
