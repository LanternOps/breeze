import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const SITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BASELINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROFILE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  isRedisAvailable: vi.fn(() => true),
}));

vi.mock('../jobs/networkBaselineWorker', () => ({
  runManualBaselineScan: vi.fn().mockResolvedValue({ queued: true, discoveryJobId: 'discovery-123' }),
}));

// These suites cover route/tool behaviour, not the authority
// envelope. Arming is asserted directly in networkBaselineAuthority.arming.test.ts.
vi.mock('../services/networkBaselineAuthority', () => ({
  BaselineAuthorityUnsupportedError: class extends Error {},
  buildBaselineAuthorityEnvelope: vi.fn(async () => ({
    authorityUserId: 'authority-user',
    authoritySiteIds: null,
    authorityPermissionsEpoch: 1,
    authorityMfaEpoch: 1,
    authorityFingerprint: 'fingerprint',
    authorityArmedAt: new Date('2026-10-15T00:00:00.000Z'),
    scheduleBlockedReason: null,
  })),
}));

vi.mock('../services/networkBaseline', () => ({
  normalizeBaselineScanSchedule: vi.fn((s) => s ?? { enabled: false, intervalHours: 24 }),
  normalizeBaselineAlertSettings: vi.fn((s) => s ?? { newDevice: true, disappeared: true, changed: true, rogueDevice: true }),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  networkBaselines: {
    id: 'id',
    orgId: 'org_id',
    siteId: 'site_id',
    subnet: 'subnet',
    knownDevices: 'known_devices',
    scanSchedule: 'scan_schedule',
    alertSettings: 'alert_settings',
    lastScanAt: 'last_scan_at',
    lastScanJobId: 'last_scan_job_id',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
  networkChangeEvents: {
    id: 'id',
    orgId: 'org_id',
    siteId: 'site_id',
    baselineId: 'baseline_id',
    eventType: 'event_type',
    acknowledged: 'acknowledged',
    detectedAt: 'detected_at',
    createdAt: 'created_at',
    acknowledgedAt: 'acknowledged_at',
  },
  sites: {
    id: 'id',
    orgId: 'org_id',
  },
  discoveryProfiles: {
    id: 'id',
    orgId: 'org_id',
    siteId: 'site_id',
    subnets: 'subnets',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
      orgCondition: () => null,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { isRedisAvailable } from '../services/redis';
import { networkBaselineRoutes } from './networkBaselines';
import { runManualBaselineScan } from '../jobs/networkBaselineWorker';
import { writeRouteAudit } from '../services/auditEvents';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBaseline(overrides: Record<string, unknown> = {}) {
  return {
    id: BASELINE_ID,
    orgId: ORG_ID,
    siteId: SITE_ID,
    subnet: '192.168.1.0/24',
    knownDevices: [],
    scanSchedule: { enabled: false, intervalHours: 24 },
    alertSettings: { newDevice: true, disappeared: true, changed: true, rogueDevice: true },
    lastScanAt: null,
    lastScanJobId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

function makeChangeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    orgId: ORG_ID,
    siteId: SITE_ID,
    baselineId: BASELINE_ID,
    profileId: null,
    eventType: 'new_device',
    ipAddress: '192.168.1.50',
    macAddress: 'aa:bb:cc:dd:ee:ff',
    hostname: 'new-host',
    vendor: null,
    deviceData: null,
    previousData: null,
    acknowledged: false,
    acknowledgedBy: null,
    acknowledgedAt: null,
    notes: null,
    alertId: null,
    linkedDeviceId: null,
    detectedAt: new Date('2026-03-01'),
    createdAt: new Date('2026-03-01'),
    ...overrides,
  };
}

function mockSelectChain(result: any) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(result),
          }),
        }),
      }),
    }),
  } as any;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------


describe('networkBaseline routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => null,
      });
      return next();
    });
    app = new Hono();
    app.route('/baselines', networkBaselineRoutes);
  });

  // ----------------------------------------------------------------
  // GET /:id - Get single baseline
  // ----------------------------------------------------------------

  describe('GET /baselines/:id', () => {
    it('should return a baseline by ID', async () => {
      const baseline = makeBaseline();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([baseline]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(BASELINE_ID);
    });

    it('should return 404 when baseline not found', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // PATCH /:id - Update baseline
  // ----------------------------------------------------------------

  describe('PATCH /baselines/:id', () => {
    it('should update scanSchedule', async () => {
      const baseline = makeBaseline();
      // getBaselineWithAccess
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([baseline]),
          }),
        }),
      } as any);

      const updated = makeBaseline({ scanSchedule: { enabled: true, intervalHours: 12 } });
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([updated]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ scanSchedule: { enabled: true, intervalHours: 12 } }),
      });

      expect(res.status).toBe(200);
    });

    it('recomputes nextScanAt from the new interval instead of carrying the stale one forward (#6103)', async () => {
      // normalizeBaselineScanSchedule is mocked as a passthrough (`(s) => s ?? default`)
      // in this file, so whatever schedule object the route builds and hands it is
      // exactly what a real caller (the DB write) would receive. That lets this test
      // assert the route's OWN merge logic — the stale-carry-forward bug lives there,
      // not inside normalizeBaselineScanSchedule itself.
      const staleNextScanAt = '2026-01-01T00:00:00.000Z';
      const baseline = makeBaseline({
        scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: staleNextScanAt },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([baseline]),
          }),
        }),
      } as any);

      let capturedSet: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((value: Record<string, unknown>) => {
          capturedSet = value;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([baseline]),
            }),
          };
        }),
      } as any);

      // Interval changes; the web form never sends nextScanAt.
      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ scanSchedule: { enabled: true, intervalHours: 6 } }),
      });

      expect(res.status).toBe(200);
      const writtenSchedule = capturedSet?.scanSchedule as Record<string, unknown> | undefined;
      expect(writtenSchedule?.intervalHours).toBe(6);
      // The stale nextScanAt from the pre-edit interval must NOT survive the merge —
      // it must be cleared so the (real, unmocked in production) normalizer computes
      // a fresh one from the new interval.
      expect(writtenSchedule?.nextScanAt).not.toBe(staleNextScanAt);
    });

    it('keeps the existing nextScanAt when intervalHours is unchanged (#6103)', async () => {
      // The other half of the branch introduced by the fix: an edit that
      // touches scanSchedule but NOT the interval (e.g. toggling `enabled`)
      // must not reset the schedule clock. An off-by-one here (clearing
      // nextScanAt whenever any scanSchedule field changes) would silently
      // push out every baseline's next run on unrelated edits.
      const frozenNextScanAt = '2026-02-01T00:00:00.000Z';
      const baseline = makeBaseline({
        scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: frozenNextScanAt },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([baseline]),
          }),
        }),
      } as any);

      let capturedSet: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((value: Record<string, unknown>) => {
          capturedSet = value;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([baseline]),
            }),
          };
        }),
      } as any);

      // Same intervalHours as the stored schedule; only `enabled` flips.
      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ scanSchedule: { enabled: false, intervalHours: 24 } }),
      });

      expect(res.status).toBe(200);
      const writtenSchedule = capturedSet?.scanSchedule as Record<string, unknown> | undefined;
      expect(writtenSchedule?.enabled).toBe(false);
      expect(writtenSchedule?.nextScanAt).toBe(frozenNextScanAt);
    });

    it('respects an explicit nextScanAt override even when intervalHours also changes (#6103)', async () => {
      // The override path: a caller (e.g. a manual reschedule) that supplies
      // its own nextScanAt must win over the recompute-from-new-interval
      // behavior, not get silently discarded.
      const explicitNextScanAt = '2026-03-15T12:00:00.000Z';
      const baseline = makeBaseline({
        scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: '2026-01-01T00:00:00.000Z' },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([baseline]),
          }),
        }),
      } as any);

      let capturedSet: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((value: Record<string, unknown>) => {
          capturedSet = value;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([baseline]),
            }),
          };
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          scanSchedule: { enabled: true, intervalHours: 6, nextScanAt: explicitNextScanAt },
        }),
      });

      expect(res.status).toBe(200);
      const writtenSchedule = capturedSet?.scanSchedule as Record<string, unknown> | undefined;
      expect(writtenSchedule?.intervalHours).toBe(6);
      expect(writtenSchedule?.nextScanAt).toBe(explicitNextScanAt);
    });

    it('should return 400 when neither scanSchedule nor alertSettings provided', async () => {
      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when baseline not found', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ alertSettings: { newDevice: false } }),
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // POST /:id/scan - Trigger scan
  // ----------------------------------------------------------------

  describe('POST /baselines/:id/scan', () => {
    it('should trigger a baseline scan', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeBaseline()]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}/scan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.baselineId).toBe(BASELINE_ID);
      // The request dispatches the scan itself (it writes the discovery job);
      // no manual-trigger payload is queued for a worker to trust.
      expect(runManualBaselineScan).toHaveBeenCalledWith(BASELINE_ID);
      expect(body.discoveryJobId).toBe('discovery-123');
      expect(body.queueJobId).toBe('discovery-123');
      // The audit entry keeps the key earlier entries used, beside the new one.
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'network.baseline.scan.trigger',
        details: { discoveryJobId: 'discovery-123', queueJobId: 'discovery-123' },
      }));
    });

    it('should return 404 when baseline not found', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}/scan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });

    it('should return 503 when Redis is unavailable', async () => {
      vi.mocked(isRedisAvailable).mockReturnValue(false);

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeBaseline()]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/${BASELINE_ID}/scan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toContain('Redis');
    });
  });

});
