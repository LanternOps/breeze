import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, ne: vi.fn(actual.ne) };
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
    displayName: 'devices.displayName',
    osType: 'devices.osType',
    siteId: 'devices.siteId',
    status: 'devices.status',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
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

import { db } from '../db';
import { ne } from 'drizzle-orm';
import { authMiddleware } from '../middleware/auth';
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
    setAuth();
    app = makeApp();
  });

  // ────────────────────── POST /apply ──────────────────────
  describe('POST /apply', () => {
    it('returns dry run result when dryRun is true', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              osType: 'windows',
              settings: {},
            }]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01' },
          ]),
        }),
      } as any);

      const res = await app.request('/baselines/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
          dryRun: true,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.dryRun).toBe(true);
      expect(body.approvalRequired).toBe(true);
    });

    // #14589: the skipped list names a device by display name, else hostname.
    it('dry run reports the display name next to the hostname for a skipped device (#14589)', async () => {
      const DEVICE_ID_2 = '66666666-6666-6666-6666-666666666666';
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: BASELINE_ID, orgId: ORG_ID, osType: 'windows', settings: {} }]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', displayName: null, siteId: null },
            { id: DEVICE_ID_2, osType: 'macos', hostname: 'MAC-02', displayName: 'Front desk Mac', siteId: null },
          ]),
        }),
      } as any);

      const res = await app.request('/baselines/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baselineId: BASELINE_ID, deviceIds: [DEVICE_ID, DEVICE_ID_2], dryRun: true }),
      });

      expect(res.status).toBe(200);
      const selected = vi.mocked(db.select).mock.calls[1]![0] as Record<string, unknown>;
      expect(selected.hostname).toBe('devices.hostname');
      expect(selected.displayName).toBe('devices.displayName');
      expect((await res.json()).skipped).toEqual([
        { deviceId: DEVICE_ID_2, hostname: 'MAC-02', displayName: 'Front desk Mac', reason: 'OS mismatch (macos)' },
      ]);
    });

    it('returns 400 when approvalRequestId is missing for non-dry-run', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              osType: 'windows',
              settings: {},
            }]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01' },
          ]),
        }),
      } as any);

      const res = await app.request('/baselines/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID],
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('approvalRequestId is required');
    });

    it('refuses to consume an approval when an approved device no longer resolves', async () => {
      const DEVICE_ID_2 = '66666666-6666-6666-6666-666666666666';
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: BASELINE_ID,
              orgId: ORG_ID,
              name: 'Baseline',
              osType: 'windows',
              profile: 'cis_l1',
              settings: {},
            }]),
          }),
        }),
      } as any);
      // Two devices were approved; one has since been removed or decommissioned.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: null },
          ]),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: APPROVAL_ID,
              orgId: ORG_ID,
              baselineId: BASELINE_ID,
              requestedBy: 'user-2',
              status: 'approved',
              requestPayload: { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID, DEVICE_ID_2] },
              expiresAt: new Date('2099-01-01T00:00:00Z'),
              approvedBy: 'user-3',
              approvedAt: NOW,
              consumedAt: null,
              createdAt: NOW,
              updatedAt: NOW,
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID, DEVICE_ID_2],
          approvalRequestId: APPROVAL_ID,
        }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain('no longer exist');
      expect(ne).toHaveBeenCalledWith('devices.status', 'decommissioned');
      expect(db.update).not.toHaveBeenCalled();
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    });

    it('marks a device whose organization or partner is not active as failed with code TENANT_INACTIVE and still queues the others', async () => {
      const DEVICE_ID_2 = '66666666-6666-6666-6666-666666666666';
      const BASELINE_ROW = {
        id: BASELINE_ID,
        orgId: ORG_ID,
        name: 'Baseline',
        osType: 'windows',
        profile: 'cis_l1',
        settings: {},
      };
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([BASELINE_ROW]),
          }),
        }),
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: null },
            { id: DEVICE_ID_2, osType: 'windows', hostname: 'PC-02', siteId: null },
          ]),
        }),
      } as any);
      const approvalRow = {
        id: APPROVAL_ID,
        orgId: ORG_ID,
        baselineId: BASELINE_ID,
        requestedBy: 'user-2',
        status: 'approved',
        // The request records the baseline it was approved for; apply refuses
        // one whose baseline no longer matches.
        requestPayload: {
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID, DEVICE_ID_2],
          ...baselineApplyRecord(BASELINE_ROW as never),
        },
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        approvedBy: 'user-3',
        approvedAt: NOW,
        consumedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([approvalRow]),
          }),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...approvalRow, status: 'consumed', consumedAt: NOW }]),
          }),
        }),
      } as any);
      vi.mocked(queueCommandForExecution).mockImplementation(async (deviceId: string) =>
        deviceId === DEVICE_ID
          ? {
              error: 'This device belongs to an organization or partner that is not active; it can only receive removal and stop commands',
              refusal: 'tenant_inactive',
            } as any
          : { command: { id: 'cmd-2' } } as any);

      const res = await app.request('/baselines/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineId: BASELINE_ID,
          deviceIds: [DEVICE_ID, DEVICE_ID_2],
          approvalRequestId: APPROVAL_ID,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.queued).toEqual([{ deviceId: DEVICE_ID_2, commandId: 'cmd-2' }]);
      expect(body.failed).toHaveLength(1);
      expect(body.failed[0]).toMatchObject({ deviceId: DEVICE_ID, code: 'TENANT_INACTIVE' });
    });
  });

  // ────────────────────── Multi-tenant isolation ──────────────────────
  describe('multi-tenant isolation', () => {
    it('partner scope: returns 403 when orgId resolution fails', async () => {
      setAuth({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (id: string) => id === ORG_ID,
      });
      vi.mocked(resolveOrgId).mockReturnValue({ error: 'Access denied', status: 403 } as any);

      const res = await app.request(`/baselines?orgId=${ORG_ID_2}`);
      expect(res.status).toBe(403);
    });

    it('system scope: returns error when orgId is required', async () => {
      setAuth({
        scope: 'system',
        orgId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      });
      vi.mocked(resolveOrgId).mockReturnValue({ error: 'orgId is required for system scope', status: 400 } as any);

      const res = await app.request('/baselines');
      expect(res.status).toBe(400);
    });
  });

});
