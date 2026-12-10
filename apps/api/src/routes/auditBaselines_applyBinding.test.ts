import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, eq: vi.fn(actual.eq), ne: vi.fn(actual.ne) };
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


import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { auditBaselineRoutes } from './auditBaselines';
import { resolveOrgId } from './networkShared';
import { queueCommandForExecution } from '../services/commandQueue';

// An apply request must cover the audit settings that are later applied: the
// request records what the baseline held when it was made, and the approve
// and apply steps refuse when the baseline no longer matches.

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const BASELINE_ID = '33333333-3333-3333-3333-333333333333';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';
const APPROVAL_ID = '55555555-5555-5555-5555-555555555555';
const NOW = new Date('2026-03-13T12:00:00Z');
const FUTURE = new Date('2099-01-01T00:00:00Z');

const BASELINE_AT_REQUEST = {
  id: BASELINE_ID,
  orgId: ORG_ID,
  name: 'Windows audit',
  osType: 'windows',
  profile: 'custom',
  settings: {
    'auditpol:Logon': 'Success and Failure',
    'auditpol:Account Lockout': 'Failure',
  } as Record<string, unknown>,
  isActive: true,
  createdAt: NOW,
  updatedAt: NOW,
};

const BASELINE_EDITED = {
  ...BASELINE_AT_REQUEST,
  settings: {
    'auditpol:Logon': 'No Auditing',
    'auditpol:Account Lockout': 'No Auditing',
  } as Record<string, unknown>,
  updatedAt: new Date(NOW.getTime() + 60_000),
};

// Same settings as at request time, keys in a different order.
const BASELINE_REORDERED = {
  ...BASELINE_AT_REQUEST,
  settings: {
    'auditpol:Account Lockout': 'Failure',
    'auditpol:Logon': 'Success and Failure',
  } as Record<string, unknown>,
};

function setAuth(userId: string) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: userId, email: `${userId}@example.test`, name: userId },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: () => undefined,
    });
    return next();
  });
}

function makeApp() {
  const app = new Hono();
  app.route('/baselines', auditBaselineRoutes);
  return app;
}

function mockSelectLimit(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
    }),
  } as any);
}

function mockSelectWhere(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
  } as any);
}

function mockUpdateReturning(rows: unknown[]) {
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(rows) }),
    }),
  } as any);
}

/** Runs POST /apply-requests against `baseline` and returns the stored request payload. */
async function createRequestPayload(baseline: Record<string, unknown>): Promise<Record<string, unknown>> {
  setAuth('requester');
  const app = makeApp();
  mockSelectLimit([baseline]);
  mockSelectWhere([{ id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: null }]);
  let stored: Record<string, unknown> | undefined;
  vi.mocked(db.insert).mockReturnValueOnce({
    values: vi.fn().mockImplementation((values: Record<string, unknown>) => {
      stored = values.requestPayload as Record<string, unknown>;
      return {
        returning: vi.fn().mockResolvedValue([{
          id: APPROVAL_ID, orgId: ORG_ID, baselineId: BASELINE_ID, requestedBy: 'requester',
          approvedBy: null, status: 'pending', requestPayload: stored, expiresAt: FUTURE,
          approvedAt: null, consumedAt: null, createdAt: NOW, updatedAt: NOW,
        }]),
      };
    }),
  } as any);
  const res = await app.request('/baselines/apply-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baselineId: BASELINE_ID, deviceIds: [DEVICE_ID] }),
  });
  expect(res.status).toBe(201);
  expect(stored).toBeDefined();
  return stored!;
}

function approvalRow(status: string, requestPayload: Record<string, unknown>) {
  return {
    id: APPROVAL_ID, orgId: ORG_ID, baselineId: BASELINE_ID, requestedBy: 'requester',
    approvedBy: status === 'approved' ? 'approver' : null, status, requestPayload,
    expiresAt: FUTURE, approvedAt: status === 'approved' ? NOW : null, consumedAt: null,
    createdAt: NOW, updatedAt: NOW,
  };
}

async function decide(payload: Record<string, unknown>, baselineNow: Record<string, unknown>) {
  setAuth('approver');
  const app = makeApp();
  mockSelectLimit([approvalRow('pending', payload)]);
  mockSelectWhere([{ id: DEVICE_ID, siteId: null }]);
  mockSelectLimit([baselineNow]);
  mockUpdateReturning([{ ...approvalRow('approved', payload), approvedAt: NOW }]);
  return app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approved' }),
  });
}

async function apply(payload: Record<string, unknown>, baselineNow: Record<string, unknown>) {
  setAuth('requester');
  const app = makeApp();
  mockSelectLimit([baselineNow]);
  mockSelectWhere([{ id: DEVICE_ID, osType: 'windows', hostname: 'PC-01', siteId: null }]);
  mockSelectLimit([approvalRow('approved', payload)]);
  mockUpdateReturning([{ ...approvalRow('consumed', payload), consumedAt: NOW }]);
  vi.mocked(queueCommandForExecution).mockResolvedValue({ command: { id: 'cmd-1' } } as any);
  return app.request('/baselines/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baselineId: BASELINE_ID, deviceIds: [DEVICE_ID], approvalRequestId: APPROVAL_ID }),
  });
}

const LEGACY_PAYLOAD = { baselineId: BASELINE_ID, deviceIds: [DEVICE_ID], eligibleDeviceIds: [DEVICE_ID] };

describe('audit baseline apply requests cover the baseline settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop queued one-off chains a previous test left unconsumed.
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(queueCommandForExecution).mockReset();
    vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
  });

  it('records the baseline settings and a settings digest on the request', async () => {
    const payload = await createRequestPayload(BASELINE_AT_REQUEST);
    expect(typeof payload.baselineDigest).toBe('string');
    expect((payload.baselineDigest as string).length).toBeGreaterThan(0);
    expect(payload.baselineSnapshot).toEqual({
      name: 'Windows audit',
      osType: 'windows',
      profile: 'custom',
      settings: BASELINE_AT_REQUEST.settings,
    });
  });

  it('records the same digest whatever the key order of the settings', async () => {
    const first = await createRequestPayload(BASELINE_AT_REQUEST);
    const second = await createRequestPayload(BASELINE_REORDERED);
    expect(first.baselineDigest).toBeDefined();
    expect(first.baselineDigest).toBe(second.baselineDigest);
  });

  it('records a different digest when a setting value differs', async () => {
    const first = await createRequestPayload(BASELINE_AT_REQUEST);
    const second = await createRequestPayload(BASELINE_EDITED);
    expect(first.baselineDigest).toBeDefined();
    expect(first.baselineDigest).not.toBe(second.baselineDigest);
  });

  it('records a different digest when the profile differs', async () => {
    const first = await createRequestPayload(BASELINE_AT_REQUEST);
    const second = await createRequestPayload({ ...BASELINE_AT_REQUEST, profile: 'cis_l1' });
    expect(first.baselineDigest).toBeDefined();
    expect(first.baselineDigest).not.toBe(second.baselineDigest);
  });

  describe('approve step', () => {
    it('approves when the baseline still matches the request', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      const res = await decide(payload, BASELINE_REORDERED);
      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('refuses to approve when the baseline was edited after the request', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      const res = await decide(payload, BASELINE_EDITED);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('BASELINE_CHANGED');
      expect(body.error).toMatch(/baseline has changed/i);
      expect(body.error).toMatch(/new apply request/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses to approve a request that recorded no baseline digest', async () => {
      const res = await decide(LEGACY_PAYLOAD, BASELINE_AT_REQUEST);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('BASELINE_NOT_RECORDED');
      expect(body.error).toMatch(/new apply request/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('still allows rejecting a request whose baseline changed', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      setAuth('approver');
      const app = makeApp();
      mockSelectLimit([approvalRow('pending', payload)]);
      mockUpdateReturning([approvalRow('rejected', payload)]);
      const res = await app.request(`/baselines/apply-requests/${APPROVAL_ID}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected' }),
      });
      expect(res.status).toBe(200);
    });
  });

  describe('apply step', () => {
    it('applies the recorded settings when the baseline still matches', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      const res = await apply(payload, BASELINE_REORDERED);
      expect(res.status).toBe(200);
      expect(queueCommandForExecution).toHaveBeenCalledTimes(1);
      const sent = vi.mocked(queueCommandForExecution).mock.calls[0]![2] as Record<string, unknown>;
      expect(sent.settings).toEqual(BASELINE_AT_REQUEST.settings);
    });

    it('refuses to apply when the baseline was edited after approval, and leaves the request unconsumed', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      const res = await apply(payload, BASELINE_EDITED);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('BASELINE_CHANGED');
      expect(body.error).toMatch(/baseline has changed/i);
      expect(db.update).not.toHaveBeenCalled();
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    });

    it('refuses to apply an approved request that recorded no baseline digest', async () => {
      const res = await apply(LEGACY_PAYLOAD, BASELINE_AT_REQUEST);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('BASELINE_NOT_RECORDED');
      expect(db.update).not.toHaveBeenCalled();
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    });

    it('refuses to apply when the stored digest matches nothing', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      const res = await apply({ ...payload, baselineDigest: 'f'.repeat(64) }, BASELINE_AT_REQUEST);
      expect(res.status).toBe(409);
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    });
  });

  describe('request list', () => {
    function mockList(rows: unknown[]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(rows) }),
          }),
        }),
      } as any);
    }

    function listRow(payload: Record<string, unknown>, baselineNow: typeof BASELINE_AT_REQUEST, status = 'pending') {
      return {
        approval: approvalRow(status, payload),
        baselineName: baselineNow.name,
        baselineOsType: baselineNow.osType,
        baselineProfile: baselineNow.profile,
        baselineSettings: baselineNow.settings,
      };
    }

    it('marks each request as matching, changed or not recorded against the current baseline', async () => {
      const payload = await createRequestPayload(BASELINE_AT_REQUEST);
      setAuth('approver');
      const app = makeApp();
      mockList([
        listRow(payload, BASELINE_REORDERED),
        listRow(payload, BASELINE_EDITED, 'approved'),
        listRow(LEGACY_PAYLOAD, BASELINE_AT_REQUEST),
      ]);
      const res = await app.request('/baselines/apply-requests');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((row: { baselineMatch: string }) => row.baselineMatch))
        .toEqual(['matches', 'changed', 'not_recorded']);
    });
  });
});
