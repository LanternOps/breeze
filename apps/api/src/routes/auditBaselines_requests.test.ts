import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, eq: vi.fn(actual.eq), ne: vi.fn(actual.ne), inArray: vi.fn(actual.inArray) };
});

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
  auditBaselines: {
    id: 'auditBaselines.id',
    orgId: 'auditBaselines.orgId',
    name: 'auditBaselines.name',
    osType: 'auditBaselines.osType',
    profile: 'auditBaselines.profile',
    settings: 'auditBaselines.settings',
    isActive: 'auditBaselines.isActive',
    createdBy: 'auditBaselines.createdBy',
    createdAt: 'auditBaselines.createdAt',
    updatedAt: 'auditBaselines.updatedAt',
  },
  auditBaselineApplyApprovals: {
    id: 'auditBaselineApplyApprovals.id',
    orgId: 'auditBaselineApplyApprovals.orgId',
    baselineId: 'auditBaselineApplyApprovals.baselineId',
    requestedBy: 'auditBaselineApplyApprovals.requestedBy',
    status: 'auditBaselineApplyApprovals.status',
    requestPayload: 'auditBaselineApplyApprovals.requestPayload',
    expiresAt: 'auditBaselineApplyApprovals.expiresAt',
    approvedBy: 'auditBaselineApplyApprovals.approvedBy',
    approvedAt: 'auditBaselineApplyApprovals.approvedAt',
    consumedAt: 'auditBaselineApplyApprovals.consumedAt',
    createdAt: 'auditBaselineApplyApprovals.createdAt',
    updatedAt: 'auditBaselineApplyApprovals.updatedAt',
  },
  auditBaselineResults: {
    orgId: 'auditBaselineResults.orgId',
    deviceId: 'auditBaselineResults.deviceId',
    baselineId: 'auditBaselineResults.baselineId',
    compliant: 'auditBaselineResults.compliant',
    score: 'auditBaselineResults.score',
    deviations: 'auditBaselineResults.deviations',
    checkedAt: 'auditBaselineResults.checkedAt',
    remediatedAt: 'auditBaselineResults.remediatedAt',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    hostname: 'devices.hostname',
    osType: 'devices.osType',
    siteId: 'devices.siteId',
    status: 'devices.status',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => true),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/commandQueue', () => ({
  CommandTypes: { APPLY_AUDIT_POLICY_BASELINE: 'apply_audit_policy_baseline' },
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../services/auditBaselineService', () => ({
  getTemplateSettings: vi.fn().mockReturnValue({ 'auditpol:AccountLogon': 'Success and Failure' }),
}));

vi.mock('../jobs/auditBaselineJobs', () => ({
  enqueueAuditDriftEvaluation: vi.fn(),
}));

vi.mock('./networkShared', () => ({
  resolveOrgId: vi.fn(),
}));

import { eq, inArray, ne } from 'drizzle-orm';
import { db } from '../db';
import { authMiddleware, hasSatisfiedMfa } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { auditBaselineRoutes } from './auditBaselines';
import { resolveOrgId } from './networkShared';
import { queueCommandForExecution } from '../services/commandQueue';
import { baselineApplyRecord } from '../services/auditBaselineApplyBinding';

// ── Constants ──────────────────────────────────────────────────────

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const BASELINE_ID = '33333333-3333-3333-3333-333333333333';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';
const APPROVAL_ID = '55555555-5555-5555-5555-555555555555';

const NOW = new Date('2026-03-13T12:00:00Z');

// The baseline as it is when requests in this file are decided, and what a
// request made against it records.
const BASELINE_ROW = {
  id: BASELINE_ID,
  orgId: ORG_ID,
  name: 'CIS L1',
  osType: 'windows',
  profile: 'cis_l1',
  settings: { 'auditpol:AccountLogon': 'Success and Failure' },
  isActive: true,
  createdAt: NOW,
  updatedAt: NOW,
};
const BASELINE_RECORD = baselineApplyRecord(BASELINE_ROW);

function mockBaselineLookup(row: Record<string, unknown> = BASELINE_ROW) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([row]),
      }),
    }),
  } as any);
}

function setAuth(overrides: Record<string, unknown> = {}) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@test.com', name: 'Test' },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: () => undefined,
      ...overrides,
    });
    return next();
  });
}

function makeApp() {
  const app = new Hono();
  app.route('/baselines', auditBaselineRoutes);
  return app;
}

// ── Tests ──────────────────────────────────────────────────────────


describe('auditBaselines routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    // Drop queued one-off chains a previous test left unconsumed.
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(hasSatisfiedMfa).mockReturnValue(true);
    setAuth();
    app = makeApp();
  });

  // ────────────────────── POST /apply-requests ──────────────────────
  describe('POST /apply-requests', () => {
    it('creates an apply request for eligible devices', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      // Find baseline
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              osType: 'windows',
              profile: 'cis_l1',
              settings: {},
              isActive: true,
            }]),
          }),
        }),
      } as any);
      // Find target devices
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01' },
          ]),
        }),
      } as any);
      // Insert approval
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: APPROVAL_ID,
            orgId: ORG_ID,
            baselineId: BASELINE_ID,
            requestedBy: 'user-1',
            status: 'pending',
            requestPayload: { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID] },
            expiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
            approvedAt: null,
            consumedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          }]),
        }),
      } as any);

      const res = await app.request('/baselines/apply-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.approval.id).toBe(APPROVAL_ID);
      expect(body.eligibleDeviceIds).toContain(DEVICE_ID);
    });

    it('returns 404 when baseline is not found', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines/apply-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
        }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Baseline not found');
    });

    it('returns 400 for non-Windows baselines', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              osType: 'linux',
              profile: 'cis_l1',
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines/apply-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Windows only');
    });

    it('returns 400 when no devices are eligible due to OS mismatch', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              osType: 'windows',
            }]),
          }),
        }),
      } as any);
      // Devices are all macOS
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'macos', hostname: 'MAC-01' },
          ]),
        }),
      } as any);

      const res = await app.request('/baselines/apply-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('No target devices are eligible');
    });
  });

  // ────────────────────── POST /apply-requests/:approvalId/decision ──────────────────────
  describe('POST /apply-requests/:approvalId/decision', () => {
    it('approves a pending request from a different user', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const futureDate = new Date('2099-01-01T00:00:00Z');
      // Approval request was created by a different user
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: APPROVAL_ID,
              orgId: ORG_ID,
              baselineId: BASELINE_ID,
              requestedBy: 'user-2',
              status: 'pending',
              requestPayload: { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID], eligibleDeviceIds: [DEVICE_ID], ...BASELINE_RECORD },
              expiresAt: futureDate,
              approvedAt: null,
              consumedAt: null,
              createdAt: NOW,
              updatedAt: NOW,
            }]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: DEVICE_ID, siteId: null }]),
        }),
      } as any);
      mockBaselineLookup();
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: APPROVAL_ID,
              orgId: ORG_ID,
              baselineId: BASELINE_ID,
              status: 'approved',
              approvedBy: 'user-1',
              approvedAt: NOW,
              consumedAt: null,
              expiresAt: futureDate,
              createdAt: NOW,
              updatedAt: NOW,
            }]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approval.status).toBe('approved');
    });

    it('lets the requester approve their own request, and the audit entry says so (#15922)', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const futureDate = new Date('2099-01-01T00:00:00Z');
      const own = {
        id: APPROVAL_ID,
        orgId: ORG_ID,
        baselineId: BASELINE_ID,
        requestedBy: 'user-1', // same as current user
        requestPayload: { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID], eligibleDeviceIds: [DEVICE_ID], ...BASELINE_RECORD },
        expiresAt: futureDate,
        consumedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ ...own, status: 'pending', approvedBy: null, approvedAt: null }]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: DEVICE_ID, siteId: null }]),
        }),
      } as any);
      mockBaselineLookup();
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...own, status: 'approved', approvedBy: 'user-1', approvedAt: NOW }]),
        }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set } as any);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(200);
      expect((await res.json()).approval.status).toBe('approved');
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved', approvedBy: 'user-1' }));
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'audit.baseline.apply.approval',
        details: { baselineId: BASELINE_ID, decision: 'approved', requestedBy: 'user-1', ownRequest: true },
      }));
    });

    it('still needs MFA to approve an own request (#15922)', async () => {
      vi.mocked(hasSatisfiedMfa).mockReturnValueOnce(false);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('returns 409 for non-pending request', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: APPROVAL_ID,
              orgId: ORG_ID,
              requestedBy: 'user-2',
              status: 'approved',
              expiresAt: new Date(NOW.getTime() + 3600000),
            }]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain('already approved');
    });

    it('returns 404 when approval not found', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });

      expect(res.status).toBe(404);
    });

    // ── Site-scope guard on the APPROVE path ───────────────────────
    const SITE_S1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const SITE_S2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

    /** Mock: load pending approval, then (optionally) its target devices and its baseline. */
    function mockApprovalThenDevices(
      approval: Record<string, unknown>,
      targetDevices: Array<Record<string, unknown>> | null,
      baseline: Record<string, unknown> | null = null,
    ) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([approval]),
          }),
        }),
      } as any);
      if (targetDevices !== null) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(targetDevices),
          }),
        } as any);
      }
      if (baseline !== null) mockBaselineLookup(baseline);
    }

    function mockDecisionUpdate(returnRow: Record<string, unknown>) {
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([returnRow]),
          }),
        }),
      } as any);
    }

    const futureDate = new Date('2099-01-01T00:00:00Z');
    const pendingApproval = {
      id: APPROVAL_ID,
      orgId: ORG_ID,
      baselineId: BASELINE_ID,
      requestedBy: 'user-2',
      status: 'pending',
      requestPayload: { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID], eligibleDeviceIds: [DEVICE_ID], ...BASELINE_RECORD },
      expiresAt: futureDate,
      approvedAt: null,
      consumedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    };

    it('rejects approval by a site-restricted approver whose scope excludes the target devices', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      // Approver restricted to S2; target device is in S1.
      setAuth({ user: { id: 'user-1', email: 'x', name: 'X' } });
      app = makeApp();
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'x', name: 'X' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
          orgCondition: () => undefined,
        });
        c.set('permissions', { allowedSiteIds: [SITE_S2] });
        return next();
      });

      mockApprovalThenDevices(pendingApproval, [
        { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: SITE_S1 },
      ]);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      // Not listed to this approver, so not found to it either (as a reject).
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Apply approval request not found');
      // No status flip.
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows approval by a site-restricted approver whose scope includes the target devices', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'x', name: 'X' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
          orgCondition: () => undefined,
        });
        c.set('permissions', { allowedSiteIds: [SITE_S1] });
        return next();
      });

      // The site read (shared with the list and reject), then the target load.
      mockApprovalThenDevices(pendingApproval, [
        { id: DEVICE_ID, siteId: SITE_S1 },
      ]);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: SITE_S1 }]),
        }),
      } as any);
      mockBaselineLookup(BASELINE_ROW);
      mockDecisionUpdate({
        ...pendingApproval,
        status: 'approved',
        approvedBy: 'user-1',
        approvedAt: NOW,
      });

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approval.status).toBe('approved');
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('allows approval by an unrestricted approver (no allowedSiteIds)', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'x', name: 'X' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
          orgCondition: () => undefined,
        });
        // no permissions set → unrestricted
        return next();
      });

      mockApprovalThenDevices(pendingApproval, [
        { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: SITE_S1 },
      ], BASELINE_ROW);
      mockDecisionUpdate({
        ...pendingApproval,
        status: 'approved',
        approvedBy: 'user-1',
        approvedAt: NOW,
      });

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approval.status).toBe('approved');
    });

    function restrictTo(siteIds: string[]) {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'x', name: 'X' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
          orgCondition: () => undefined,
        });
        c.set('permissions', { allowedSiteIds: siteIds });
        return next();
      });
    }
    const reject = () => app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'rejected' }),
    });

    it('a site-restricted reader cannot reject a request naming a device outside its sites (not listed to it either)', async () => {
      restrictTo([SITE_S2]);
      mockApprovalThenDevices(pendingApproval, [
        { id: DEVICE_ID, siteId: SITE_S1 },
      ]);

      const res = await reject();

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('a reject outside the reader\'s sites is not found before the expiry check, and marks nothing expired', async () => {
      restrictTo([SITE_S2]);
      mockApprovalThenDevices({ ...pendingApproval, expiresAt: new Date(Date.now() - 60_000) }, [
        { id: DEVICE_ID, siteId: SITE_S1 },
      ]);

      const res = await reject();

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('an approve outside the reader\'s sites answers as a reject does: not found, before the status and expiry checks', async () => {
      restrictTo([SITE_S2]);
      mockApprovalThenDevices({ ...pendingApproval, expiresAt: new Date(Date.now() - 60_000) }, [
        { id: DEVICE_ID, siteId: SITE_S1 },
      ]);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Apply approval request not found' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('a site-restricted reader rejects a request whose devices are all in its sites', async () => {
      restrictTo([SITE_S1]);
      mockApprovalThenDevices(pendingApproval, [
        { id: DEVICE_ID, siteId: SITE_S1 },
      ]);
      mockDecisionUpdate({ ...pendingApproval, status: 'rejected', approvedBy: null, approvedAt: null });

      const res = await reject();

      expect(res.status).toBe(200);
      expect((await res.json()).approval.status).toBe('rejected');
    });

    it('an unrestricted reader rejects with no device load', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      mockApprovalThenDevices(pendingApproval, null);
      mockDecisionUpdate({ ...pendingApproval, status: 'rejected', approvedBy: null, approvedAt: null });

      const res = await reject();

      expect(res.status).toBe(200);
    });

    // ── MFA and target-resolution guards on the APPROVE path ───────
    const DEVICE_ID_2 = '66666666-6666-6666-6666-666666666666';

    it('refuses to approve without a satisfied MFA step, before any lookup or update', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(hasSatisfiedMfa).mockReturnValue(false);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows a reject decision without a satisfied MFA step', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(hasSatisfiedMfa).mockReturnValue(false);

      mockApprovalThenDevices(pendingApproval, null);
      mockDecisionUpdate({
        ...pendingApproval,
        status: 'rejected',
        approvedBy: null,
        approvedAt: null,
      });

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approval.status).toBe('rejected');
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('refuses to approve when a target device no longer exists in the organization', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      // Two devices requested; only one still resolves within the org.
      mockApprovalThenDevices(
        {
          ...pendingApproval,
          requestPayload: {
            baselineId: BASELINE_ID,
            deviceIds: [DEVICE_ID, DEVICE_ID_2],
            eligibleDeviceIds: [DEVICE_ID, DEVICE_ID_2],
          },
        },
        [{ id: DEVICE_ID, siteId: null }],
      );

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain('no longer exist');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses to approve a request whose payload carries no target devices', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      mockApprovalThenDevices({ ...pendingApproval, requestPayload: { baselineId: BASELINE_ID } }, null);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(409);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('approves when every target device resolves and MFA is satisfied (duplicate ids counted once)', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      mockApprovalThenDevices(
        {
          ...pendingApproval,
          requestPayload: {
            baselineId: BASELINE_ID,
            deviceIds: [DEVICE_ID, DEVICE_ID_2, DEVICE_ID],
            eligibleDeviceIds: [DEVICE_ID, DEVICE_ID_2],
            ...BASELINE_RECORD,
          },
        },
        [
          { id: DEVICE_ID, siteId: null },
          { id: DEVICE_ID_2, siteId: null },
        ],
        BASELINE_ROW,
      );
      mockDecisionUpdate({
        ...pendingApproval,
        status: 'approved',
        approvedBy: 'user-1',
        approvedAt: NOW,
      });

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approval.status).toBe('approved');
      expect(hasSatisfiedMfa).toHaveBeenCalled();
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('refuses an API-key principal (no MFA claim) when MFA is enabled', async () => {
      const actualAuth = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth');
      vi.mocked(hasSatisfiedMfa).mockImplementation(actualAuth.hasSatisfiedMfa);
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      setAuth({
        principal: { kind: 'api_key' },
        token: {},
      });

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('MFA_REQUIRED');
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('excludes decommissioned devices when resolving targets, refusing approval', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      // The only target is decommissioned, so the filtered lookup returns nothing.
      mockApprovalThenDevices(pendingApproval, []);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });

      expect(res.status).toBe(409);
      expect(ne).toHaveBeenCalledWith('devices.status', 'decommissioned');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('returns 409 when the request was decided concurrently (conditional update matches no row)', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      mockApprovalThenDevices(pendingApproval, null);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe('Apply request was already decided');
      expect(eq).toHaveBeenCalledWith('auditBaselineApplyApprovals.status', 'pending');
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  // ────────────────────── GET /apply-requests ──────────────────────
  describe('GET /apply-requests', () => {
    it('lists apply requests', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue([
                {
                  approval: {
                    id: APPROVAL_ID,
                    orgId: ORG_ID,
                    baselineId: BASELINE_ID,
                    requestedBy: 'user-1',
                    status: 'pending',
                    expiresAt: new Date(NOW.getTime() + 3600000),
                    approvedAt: null,
                    consumedAt: null,
                    createdAt: NOW,
                    updatedAt: NOW,
                  },
                  baselineName: 'CIS L1',
                },
              ]),
            }),
          }),
        }),
      } as any);

      const res = await app.request('/baselines/apply-requests');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].baselineName).toBe('CIS L1');
    });

    describe('a site-restricted reader', () => {
      const SITE_IN = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const SITE_OUT = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const DEVICE_OUT = '66666666-6666-6666-6666-666666666666';
      const DEVICE_GONE = '77777777-7777-7777-7777-777777777777';
      const request = (id: string, deviceIds: string[]) => ({
        approval: {
          id, orgId: ORG_ID, baselineId: BASELINE_ID, requestedBy: 'user-2', approvedBy: 'user-3', status: 'pending',
          requestPayload: { deviceIds }, expiresAt: new Date(NOW.getTime() + 3600000), approvedAt: null,
          consumedAt: null, createdAt: NOW, updatedAt: NOW,
        },
        baselineName: 'CIS L1',
      });

      function mockListThenDevices(rows: unknown[], deviceRows: unknown[]) {
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(rows) }),
              }),
            }),
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(deviceRows) }),
          } as any);
      }

      function restrictTo(siteIds: string[]) {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-1', email: 'x', name: 'X' }, scope: 'organization', orgId: ORG_ID, partnerId: null,
            accessibleOrgIds: [ORG_ID], canAccessOrg: (id: string) => id === ORG_ID, orgCondition: () => undefined,
            allowedSiteIds: siteIds,
          });
          c.set('permissions', { allowedSiteIds: siteIds });
          return next();
        });
      }

      it('sees only requests whose every device is inside its sites', async () => {
        vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
        restrictTo([SITE_IN]);
        mockListThenDevices(
          [
            request('req-inside', [DEVICE_ID]),
            request('req-outside', [DEVICE_OUT]),
            request('req-mixed', [DEVICE_ID, DEVICE_OUT]),
            request('req-gone', [DEVICE_GONE]),
          ],
          [
            { id: DEVICE_ID, siteId: SITE_IN },
            { id: DEVICE_OUT, siteId: SITE_OUT },
          ],
        );

        const res = await makeApp().request('/baselines/apply-requests');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((r: { id: string }) => r.id)).toEqual(['req-inside']);
        expect(JSON.stringify(body)).not.toContain(DEVICE_OUT);
      });

      it('looks devices up in bounded batches when the requests name more ids than one query can bind', async () => {
        vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
        restrictTo([SITE_IN]);
        const idsA = Array.from({ length: 6000 }, (_, i) => `a-${String(i).padStart(5, '0')}`);
        const idsB = Array.from({ length: 6000 }, (_, i) => `b-${String(i).padStart(5, '0')}`);
        const outsideId = idsB[4321];
        vi.mocked(inArray).mockClear();
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockResolvedValue([request('req-a', idsA), request('req-b', idsB)]),
              }),
            }),
          }),
        } as any);
        // Each device lookup answers for exactly the ids bound to it.
        vi.mocked(db.select).mockImplementation((() => ({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(async () => {
              const ids = vi.mocked(inArray).mock.lastCall?.[1] as string[];
              return ids.map((id) => ({ id, siteId: id === outsideId ? SITE_OUT : SITE_IN }));
            }),
          }),
        })) as any);

        const res = await makeApp().request('/baselines/apply-requests');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((r: { id: string }) => r.id)).toEqual(['req-a']);

        const deviceLookups = vi.mocked(inArray).mock.calls.filter(([column]) => (column as unknown) === 'devices.id');
        expect(deviceLookups.length).toBeGreaterThan(1);
        for (const [, ids] of deviceLookups) {
          expect((ids as string[]).length).toBeLessThanOrEqual(5000);
        }
        expect(new Set(deviceLookups.flatMap(([, ids]) => ids as string[])).size).toBe(12000);
      });
    });
  });

});
