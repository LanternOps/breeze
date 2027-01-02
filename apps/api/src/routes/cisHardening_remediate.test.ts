import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  cisBaselines: {
    id: 'cisBaselines.id',
    orgId: 'cisBaselines.orgId',
    osType: 'cisBaselines.osType',
    isActive: 'cisBaselines.isActive',
    updatedAt: 'cisBaselines.updatedAt',
  },
  cisBaselineResults: {
    id: 'cisBaselineResults.id',
    orgId: 'cisBaselineResults.orgId',
    deviceId: 'cisBaselineResults.deviceId',
    baselineId: 'cisBaselineResults.baselineId',
    checkedAt: 'cisBaselineResults.checkedAt',
    totalChecks: 'cisBaselineResults.totalChecks',
    passedChecks: 'cisBaselineResults.passedChecks',
    failedChecks: 'cisBaselineResults.failedChecks',
    score: 'cisBaselineResults.score',
    findings: 'cisBaselineResults.findings',
    summary: 'cisBaselineResults.summary',
    createdAt: 'cisBaselineResults.createdAt',
  },
  cisRemediationActions: {
    id: 'cisRemediationActions.id',
    orgId: 'cisRemediationActions.orgId',
    deviceId: 'cisRemediationActions.deviceId',
    baselineId: 'cisRemediationActions.baselineId',
    baselineResultId: 'cisRemediationActions.baselineResultId',
    checkId: 'cisRemediationActions.checkId',
    status: 'cisRemediationActions.status',
    approvalStatus: 'cisRemediationActions.approvalStatus',
    createdAt: 'cisRemediationActions.createdAt',
    executedAt: 'cisRemediationActions.executedAt',
    approvedAt: 'cisRemediationActions.approvedAt',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    osType: 'devices.osType',
    hostname: 'devices.hostname',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-111',
      accessibleOrgIds: ['org-111'],
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === 'org-111',
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/cisHardening', () => ({
  extractFailedCheckIds: vi.fn(),
  normalizeCisSchedule: vi.fn((s: any) => s ?? null),
}));

vi.mock('../jobs/cisJobs', () => ({
  scheduleCisScan: vi.fn(),
  scheduleCisRemediation: vi.fn(),
  scheduleCisRemediationWithResult: vi.fn(),
}));

vi.mock('./networkShared', () => ({
  resolveOrgId: vi.fn((auth: any, requestedOrgId?: string) => {
    if (auth.scope === 'organization') {
      return { orgId: auth.orgId };
    }
    if (requestedOrgId) return { orgId: requestedOrgId };
    return { error: 'orgId is required', status: 400 };
  }),
}));

import { cisHardeningRoutes } from './cisHardening';
import { db } from '../db';
import { scheduleCisScan, scheduleCisRemediationWithResult } from '../jobs/cisJobs';
import { extractFailedCheckIds } from '../services/cisHardening';
import { writeRouteAudit } from '../services/auditEvents';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from '../services/cisRollback';

const ORG_ID = 'org-111';
const BASELINE_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = '22222222-2222-2222-2222-222222222222';
const RESULT_ID = '33333333-3333-3333-3333-333333333333';
const ACTION_ID = '44444444-4444-4444-4444-444444444444';

function makeBaseline(overrides: Record<string, any> = {}) {
  return {
    id: BASELINE_ID,
    orgId: ORG_ID,
    name: 'Windows L1',
    osType: 'windows',
    benchmarkVersion: '3.0.0',
    level: 'l1',
    customExclusions: [],
    scanSchedule: null,
    isActive: true,
    createdBy: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}


describe('CIS hardening routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/cis', cisHardeningRoutes);
  });

  // ============================================
  // POST /remediate
  // ============================================
  describe('POST /cis/remediate', () => {
    it('creates remediation actions pending approval', async () => {
      // Device access
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: DEVICE_ID,
              orgId: ORG_ID,
              osType: 'windows',
              hostname: 'SRV-01',
            }]),
          }),
        }),
      } as any);
      // Latest baseline result
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: RESULT_ID,
                baselineId: BASELINE_ID,
                findings: [{ checkId: '1.1.1', status: 'fail' }],
              }]),
            }),
          }),
        }),
      } as any);
      vi.mocked(extractFailedCheckIds).mockReturnValueOnce(new Set(['1.1.1']));
      // Baseline lookup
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
      // Insert remediation actions
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { id: ACTION_ID, checkId: '1.1.1' },
          ]),
        }),
      } as any);

      const res = await app.request('/cis/remediate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          checkIds: ['1.1.1'],
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.actionIds).toHaveLength(1);
      expect(body.approvalStatus).toBe('pending');
    });

    it('returns 404 for nonexistent device', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request('/cis/remediate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          checkIds: ['1.1.1'],
        }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 400 when checkIds are not failing', async () => {
      // Device access
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: DEVICE_ID,
              orgId: ORG_ID,
              osType: 'windows',
              hostname: 'SRV-01',
            }]),
          }),
        }),
      } as any);
      // Latest baseline result
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: RESULT_ID,
                baselineId: BASELINE_ID,
                findings: [{ checkId: '1.1.1', status: 'fail' }],
              }]),
            }),
          }),
        }),
      } as any);
      vi.mocked(extractFailedCheckIds).mockReturnValueOnce(new Set(['1.1.1']));
      // Baseline lookup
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

      const res = await app.request('/cis/remediate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          checkIds: ['2.2.2'], // Not in the failing set
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.invalidCheckIds).toContain('2.2.2');
    });

    it('rejects empty checkIds array', async () => {
      const res = await app.request('/cis/remediate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          checkIds: [],
        }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // POST /remediate/approve
  // ============================================
  describe('POST /cis/remediate/approve', () => {
    it('approves pending remediation actions', async () => {
      // Lookup actions
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: ACTION_ID, orgId: ORG_ID, status: 'pending_approval', approvalStatus: 'pending' },
          ]),
        }),
      } as any);
      // Update approved
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: ACTION_ID }]) }),
        }),
      } as any);
      vi.mocked(scheduleCisRemediationWithResult).mockResolvedValueOnce({
        queuedActionIds: [ACTION_ID],
        failedActionIds: [],
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          actionIds: [ACTION_ID],
          approved: true,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approved).toBe(true);
      expect(body.queued).toBe(1);
    });

    it('lets the requester approve their own actions, and the audit entry names them (#15922)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: ACTION_ID, orgId: ORG_ID, status: 'pending_approval', approvalStatus: 'pending', requestedBy: 'user-1' },
          ]),
        }),
      } as any);
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: ACTION_ID }]) }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set } as any);
      vi.mocked(scheduleCisRemediationWithResult).mockResolvedValueOnce({
        queuedActionIds: [ACTION_ID],
        failedActionIds: [],
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ actionIds: [ACTION_ID], approved: true }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ approved: true, queued: 1 });
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ approvalStatus: 'approved', approvedBy: 'user-1' }));
      expect(scheduleCisRemediationWithResult).toHaveBeenCalledWith([ACTION_ID]);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'cis.remediation.approve',
        details: expect.objectContaining({ approved: true, ownRequestActionIds: [ACTION_ID] }),
      }));
    });

    it('names only the own, still pending actions, each under its own organization (#15922)', async () => {
      const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
      const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
      const action = (n: number, orgId: string, requestedBy: string, extra: Record<string, unknown> = {}) =>
        ({ id: id(n), orgId, requestedBy, action: 'apply', status: 'pending_approval', approvalStatus: 'pending', ...extra });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            action(1, ORG_ID, 'user-1'),
            action(2, ORG_ID, 'user-2'),
            action(3, ORG_ID, 'user-1', { status: 'completed', approvalStatus: 'approved' }),
            action(4, OTHER_ORG, 'user-1'),
          ]),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([id(1), id(2), id(4)].map((actionId) => ({ id: actionId }))) }),
        }),
      } as any);
      vi.mocked(scheduleCisRemediationWithResult).mockResolvedValueOnce({
        queuedActionIds: [id(1), id(2), id(4)],
        failedActionIds: [],
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ actionIds: [1, 2, 3, 4].map(id), approved: true }),
      });

      expect(res.status).toBe(200);
      const own = Object.fromEntries(vi.mocked(writeRouteAudit).mock.calls.map(([, entry]) =>
        [entry.orgId, (entry.details as Record<string, unknown>).ownRequestActionIds]));
      expect(own).toEqual({ [ORG_ID]: [id(1)], [OTHER_ORG]: [id(4)] });
    });

    it('lets the requester reject their own actions', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: ACTION_ID, orgId: ORG_ID, status: 'pending_approval', approvalStatus: 'pending', requestedBy: 'user-1' },
          ]),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: ACTION_ID }]) }) }),
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ actionIds: [ACTION_ID], approved: false }),
      });

      expect(res.status).toBe(200);
      expect((await res.json()).approved).toBe(false);
    });

    it('rejects remediation actions', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: ACTION_ID, orgId: ORG_ID, status: 'pending_approval', approvalStatus: 'pending' },
          ]),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: ACTION_ID }]) }),
        }),
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          actionIds: [ACTION_ID],
          approved: false,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approved).toBe(false);
      expect(body.rejected).toBe(1);
    });

    it('returns 404 when actions not found', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          actionIds: [ACTION_ID],
          approved: true,
        }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.missingIds).toContain(ACTION_ID);
    });

    it('returns 400 when no pending actions eligible', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: ACTION_ID, orgId: ORG_ID, status: 'completed', approvalStatus: 'approved' },
          ]),
        }),
      } as any);

      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          actionIds: [ACTION_ID],
          approved: true,
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('No pending');
    });

    it.each([true, false])('decides nothing that has ended since it was read (approved: %s)', async (approved) => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: ACTION_ID, orgId: ORG_ID, status: 'pending_approval', approvalStatus: 'pending', requestedBy: 'user-2' }]),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
      } as any);
      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ actionIds: [ACTION_ID], approved }),
      });
      expect(res.status).toBe(400);
      expect(scheduleCisRemediationWithResult).not.toHaveBeenCalled();
    });

    it('rejects empty actionIds', async () => {
      const res = await app.request('/cis/remediate/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          actionIds: [],
          approved: true,
        }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // #15501: a rollback would apply the fix again
  // ============================================
  describe('rollback is refused', () => {
    const post = (path: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });
    const rows = (result: unknown[]) => {
      const p: any = Promise.resolve(result);
      for (const m of ['from', 'where', 'orderBy', 'limit']) p[m] = () => p;
      return p;
    };
    /** Everything a request needs to be created, up to the insert. */
    const arrangeRequest = (device: unknown[] = [{ id: DEVICE_ID, orgId: ORG_ID, osType: 'windows', hostname: 'SRV-01' }]) => {
      vi.mocked(db.select).mockReset()
        .mockReturnValueOnce(rows(device))
        .mockReturnValueOnce(rows([{ id: RESULT_ID, baselineId: BASELINE_ID, findings: [] }]))
        .mockReturnValueOnce(rows([makeBaseline()]));
      vi.mocked(extractFailedCheckIds).mockReset().mockReturnValue(new Set(['1.1.1']));
      vi.mocked(db.insert).mockReset().mockReturnValue({
        values: () => ({ returning: async () => [{ id: ACTION_ID, checkId: '1.1.1' }] }),
      } as any);
    };
    const request = (extra: Record<string, unknown>) =>
      post('/cis/remediate', { deviceId: DEVICE_ID, checkIds: ['1.1.1'], ...extra });

    it('POST /remediate answers 501 with the code, and writes no row and no audit entry', async () => {
      arrangeRequest();
      const res = await request({ action: 'rollback' });
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({ error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, code: CIS_ROLLBACK_NOT_AVAILABLE_CODE });
      expect(db.insert).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('the same request with apply is created (control)', async () => {
      arrangeRequest();
      expect((await request({ action: 'apply' })).status).toBe(201);
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it('the answers for an unknown device, another organization and a check that is not failing come first', async () => {
      arrangeRequest([]);
      expect((await request({ action: 'rollback' })).status).toBe(404);
      arrangeRequest();
      expect((await request({ action: 'rollback', orgId: '99999999-9999-4999-8999-999999999999' })).status).toBe(400);
      arrangeRequest();
      const res = await request({ action: 'rollback', checkIds: ['2.2.2'] });
      expect(res.status).toBe(400);
      expect((await res.json()).invalidCheckIds).toEqual(['2.2.2']);
    });

    const ROLLBACK_ID = '55555555-5555-4555-8555-555555555555';
    const pending = (id: string, action: string, extra: Record<string, unknown> = {}) =>
      ({ id, orgId: ORG_ID, action, status: 'pending_approval', approvalStatus: 'pending', ...extra });
    const decide = (actions: any[], approved: boolean) => {
      vi.mocked(db.select).mockReset().mockReturnValueOnce(rows(actions));
      vi.mocked(db.update).mockReset().mockReturnValue({ set: () => ({ where: () => ({ returning: async () => actions.map(({ id }) => ({ id })) }) }) } as any);
      vi.mocked(scheduleCisRemediationWithResult).mockReset().mockResolvedValue({ queuedActionIds: [ACTION_ID], failedActionIds: [] });
      return post('/cis/remediate/approve', { actionIds: actions.map((a) => a.id), approved });
    };

    it.each([
      ['a rollback alone', [pending(ROLLBACK_ID, 'rollback')]],
      ['a rollback beside an apply', [pending(ACTION_ID, 'apply'), pending(ROLLBACK_ID, 'rollback')]],
      ['a decided rollback beside an apply', [pending(ACTION_ID, 'apply'), pending(ROLLBACK_ID, 'rollback', { status: 'cancelled', approvalStatus: 'rejected' })]],
    ])('POST /remediate/approve answers 409 for %s and changes nothing', async (_name, actions) => {
      const res = await decide(actions, true);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE,
        code: CIS_ROLLBACK_NOT_AVAILABLE_CODE,
        rollbackActionIds: [ROLLBACK_ID],
      });
      expect(db.update).not.toHaveBeenCalled();
      expect(scheduleCisRemediationWithResult).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('approving the apply alone works (control)', async () => {
      expect((await decide([pending(ACTION_ID, 'apply')], true)).status).toBe(200);
      expect(scheduleCisRemediationWithResult).toHaveBeenCalledWith([ACTION_ID]);
    });

    it('a mixed list can still be rejected', async () => {
      const res = await decide([pending(ACTION_ID, 'apply'), pending(ROLLBACK_ID, 'rollback')], false);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ approved: false, rejected: 2 });
      expect(scheduleCisRemediationWithResult).not.toHaveBeenCalled();
    });

    it('refuses an own rollback request the same way (#15922)', async () => {
      const res = await decide([pending(ROLLBACK_ID, 'rollback', { requestedBy: 'user-1' })], true);
      expect(res.status).toBe(409);
      expect((await res.json()).rollbackActionIds).toEqual([ROLLBACK_ID]);
    });
  });

});
