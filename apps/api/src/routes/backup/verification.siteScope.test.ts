import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const state = vi.hoisted(() => ({
  allowedSiteIds: undefined as string[] | undefined,
  // Which context key carries the ceiling. `permissions` is only set by
  // requirePermission; `auth` is always populated by the auth middleware.
  ceilingSource: 'both' as 'both' | 'auth-only' | 'permissions-only',
}));
const listBackupVerificationsMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>(async () => []));
const countBackupVerificationsMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0));
const listRecoveryReadinessMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>(async () => []));
const getBackupHealthSummaryMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
  verification: { total: 0, passedLast24h: 0, failedLast24h: 0, partialLast24h: 0, coveragePercent: 100 },
  readiness: { averageScore: 0, lowReadinessCount: 0, criticalDevicesAtRisk: 0 },
  escalations: { verificationFailures: 0, criticalVerificationFailures: 0 },
})));
const recalculateReadinessScoresMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0));

vi.mock('../../middleware/auth', () => ({
  requirePermission: vi.fn(() => (c: any, next: any) => {
    c.set('auth', {
      orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      scope: 'organization',
      user: { id: 'user-1' },
      ...(state.ceilingSource === 'permissions-only' ? {} : { allowedSiteIds: state.allowedSiteIds }),
    });
    if (state.ceilingSource !== 'auth-only') {
      c.set('permissions', { allowedSiteIds: state.allowedSiteIds });
    }
    return next();
  }),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'organizations', action: 'read' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
  },
  canAccessSite: vi.fn(() => true),
}));

vi.mock('../../db', () => ({ db: { select: vi.fn() } }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('./helpers', () => ({
  resolveScopedOrgId: (auth: { orgId?: string }) => auth.orgId,
  toDateOrNull: () => null,
}));
vi.mock('./verificationService', () => {
  class BackupVerificationDispatchError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number) {
      super(message);
      this.statusCode = statusCode;
    }
  }
  class BackupVerificationTenantInactiveError extends BackupVerificationDispatchError {
    constructor(message: string) {
      super(message, 409);
    }
  }
  return {
  BACKUP_HIGH_READINESS_THRESHOLD: 85,
  BACKUP_LOW_READINESS_THRESHOLD: 60,
  BackupVerificationDispatchError,
  BackupVerificationTenantInactiveError,
  getBackupHealthSummary: (...args: unknown[]) => getBackupHealthSummaryMock(...args),
  listBackupVerifications: (...args: unknown[]) => listBackupVerificationsMock(...args),
  countBackupVerifications: (...args: unknown[]) => countBackupVerificationsMock(...args),
  listRecoveryReadiness: (...args: unknown[]) => listRecoveryReadinessMock(...args),
  recalculateReadinessScores: (...args: unknown[]) => recalculateReadinessScoresMock(...args),
  runBackupVerification: vi.fn(),
  // Mirrors the real toVerificationListItem (apps/api/src/routes/backup/
  // verificationService.ts) — kept here rather than imported via
  // vi.importActual because the real module transitively pulls in
  // commandResultHandlers/auditEvents, which this suite doesn't otherwise
  // mock. The real projection logic itself is unit-tested directly in
  // verificationService.test.ts; this only needs to prove the ROUTE wires
  // the projection through to the HTTP response unmodified. Keep in sync
  // with the real implementation if that logic changes (#6146).
  toVerificationListItem: (row: { status?: string; details?: Record<string, unknown> | null }) => {
    const details: Record<string, unknown> = {};
    if (row.details?.simulated === true) details.simulated = true;
    if (row.status === 'failed' && typeof row.details?.reason === 'string') {
      const reason = row.details.reason.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (reason) details.reason = reason;
    }
    return { ...row, details: Object.keys(details).length > 0 ? details : null };
  },
  };
});

vi.mock('./deviceNames', () => ({
  attachDeviceNames: async (_orgId: string, rows: unknown[]) => rows,
}));

import { backupVerificationRoutes } from './verification';
import { BackupVerificationDispatchError, BackupVerificationTenantInactiveError, runBackupVerification } from './verificationService';
import { db } from '../../db';
import { canAccessSite } from '../../services/permissions';

describe('backup verification read site scope', () => {
  // The read gate (#13578) needs an authenticated caller before it probes
  // organizations:read; the requirePermission mock above then sets the full
  // auth and permissions the routes read.
  const app = new Hono()
    .use('*', async (c, next) => {
      c.set('auth', { orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', scope: 'organization', user: { id: 'user-1' } } as never);
      await next();
    })
    .route('/backup', backupVerificationRoutes);

  beforeEach(() => {
    vi.clearAllMocks();
    state.allowedSiteIds = undefined;
    state.ceilingSource = 'both';
  });

  it('lists the current failures with their number, inside the site ceiling', async () => {
    state.allowedSiteIds = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'];
    listBackupVerificationsMock.mockResolvedValueOnce([{ id: 'v-1', status: 'failed' }]);
    countBackupVerificationsMock.mockResolvedValueOnce(130);
    const res = await app.request('/backup/verifications?currentFailures=true&limit=1');
    expect(await res.json()).toMatchObject({ data: [{ id: 'v-1' }], total: 130 });
    const filters = expect.objectContaining({ currentFailures: true, allowedSiteIds: state.allowedSiteIds });
    expect(listBackupVerificationsMock).toHaveBeenCalledWith(expect.any(String), filters);
    expect(countBackupVerificationsMock).toHaveBeenCalledWith(expect.any(String), filters);
  });

  it('gives no number of current failures when it could not be read', async () => {
    listBackupVerificationsMock.mockResolvedValueOnce([{ id: 'v-1', status: 'failed' }]);
    countBackupVerificationsMock.mockImplementationOnce(async (_org, filters) => {
      (filters as { onDbReadFailure: () => void }).onDbReadFailure();
      return 0;
    });
    const body = await (await app.request('/backup/verifications?currentFailures=true&limit=1')).json();
    expect(body).toMatchObject({ readFailed: true });
    expect(body).not.toHaveProperty('total');
  });

  it('propagates a selected-site ceiling through lists, aggregates, and refresh', async () => {
    state.allowedSiteIds = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'];

    expect((await app.request('/backup/verifications')).status).toBe(200);
    expect((await app.request('/backup/recovery-readiness?refresh=true')).status).toBe(200);
    expect((await app.request('/backup/health?refresh=true')).status).toBe(200);

    expect(listBackupVerificationsMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expect.objectContaining({ allowedSiteIds: state.allowedSiteIds }),
    );
    expect(listRecoveryReadinessMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      state.allowedSiteIds,
      expect.any(Function),
    );
    expect(getBackupHealthSummaryMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      state.allowedSiteIds,
    );
    expect(recalculateReadinessScoresMock).toHaveBeenCalledTimes(2);
    expect(recalculateReadinessScoresMock).toHaveBeenNthCalledWith(
      1,
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      state.allowedSiteIds,
    );
  });

  it('says when a list could not be read, instead of answering with an empty one', async () => {
    listBackupVerificationsMock.mockImplementationOnce(async (_org: unknown, filters: any) => { filters.onDbReadFailure(); return []; });
    listRecoveryReadinessMock.mockImplementationOnce(async (_org: unknown, _sites: unknown, failed: any) => { failed(); return []; });
    expect(await (await app.request('/backup/verifications')).json()).toEqual({ data: [], readFailed: true });
    expect((await (await app.request('/backup/recovery-readiness')).json()).data.readFailed).toBe(true);

    expect(await (await app.request('/backup/verifications')).json()).not.toHaveProperty('readFailed');
    expect((await (await app.request('/backup/recovery-readiness')).json()).data).not.toHaveProperty('readFailed');
  });

  it('returns zero-safe shapes for an empty ceiling without service or DB work', async () => {
    state.allowedSiteIds = [];

    const list = await (await app.request('/backup/verifications')).json();
    const readiness = await (await app.request('/backup/recovery-readiness?refresh=true')).json();
    const health = await (await app.request('/backup/health?refresh=true')).json();

    expect(list.data).toEqual([]);
    expect(readiness.data).toEqual({
      summary: { devices: 0, averageScore: 0, lowReadiness: 0, highReadiness: 0 },
      devices: [],
    });
    expect(health.data.verification.total).toBe(0);
    // A reader who can see nothing has NOT observed a healthy fleet. Reporting
    // 100% coverage / 'healthy' off zero visible devices is a false assurance.
    expect(health.data.status).toBe('unknown');
    expect(health.data.verification.coveragePercent).toBeNull();
    expect(getBackupHealthSummaryMock).not.toHaveBeenCalled();
    expect(listBackupVerificationsMock).not.toHaveBeenCalled();
    expect(listRecoveryReadinessMock).not.toHaveBeenCalled();
    expect(recalculateReadinessScoresMock).not.toHaveBeenCalled();
  });

  it('preserves unrestricted behavior with an undefined ceiling', async () => {
    await app.request('/backup/verifications');
    await app.request('/backup/recovery-readiness');
    await app.request('/backup/health');

    expect(listBackupVerificationsMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expect.objectContaining({ allowedSiteIds: undefined }),
    );
    expect(listRecoveryReadinessMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      undefined,
      expect.any(Function),
    );
    expect(getBackupHealthSummaryMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      undefined,
    );
  });

  it('reads the ceiling from auth when no requirePermission populated permissions', async () => {
    state.ceilingSource = 'auth-only';
    state.allowedSiteIds = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'];

    await app.request('/backup/verifications');
    await app.request('/backup/recovery-readiness');
    await app.request('/backup/health');

    expect(listBackupVerificationsMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expect.objectContaining({ allowedSiteIds: state.allowedSiteIds }),
    );
    expect(listRecoveryReadinessMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      state.allowedSiteIds,
      expect.any(Function),
    );
    expect(getBackupHealthSummaryMock).toHaveBeenCalledWith(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      state.allowedSiteIds,
    );
  });

  it('still finds a permissions-only ceiling (route mounted without auth-carried sites)', async () => {
    state.ceilingSource = 'permissions-only';
    state.allowedSiteIds = [];

    const list = await (await app.request('/backup/verifications')).json();

    expect(list.data).toEqual([]);
    expect(listBackupVerificationsMock).not.toHaveBeenCalled();
  });

  it('projects verification details to the shipped simulated marker only', async () => {
    listBackupVerificationsMock.mockResolvedValueOnce([
      {
        id: 'verification-1',
        details: {
          simulated: true,
          restorePath: '/private/customer/restore',
          failedFiles: ['/private/customer/secret.txt'],
          commandId: 'command-internal',
          stdout: 'agent-controlled output',
        },
      },
      {
        id: 'verification-2',
        details: {
          simulated: false,
          restorePath: '/private/customer/other',
          commandId: 'other-command',
        },
      },
      {
        id: 'verification-3',
        status: 'failed',
        details: {
          reason: 'Verification timed out after 30 minutes',
          restorePath: '/private/customer/timeout-restore',
          commandId: 'command-timeout',
        },
      },
    ]);

    const response = await app.request('/backup/verifications');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toEqual([
      { id: 'verification-1', details: { simulated: true } },
      { id: 'verification-2', details: null },
      { id: 'verification-3', status: 'failed', details: { reason: 'Verification timed out after 30 minutes' } },
    ]);
    expect(JSON.stringify(body)).not.toContain('restorePath');
    expect(JSON.stringify(body)).not.toContain('failedFiles');
    expect(JSON.stringify(body)).not.toContain('command-internal');
    expect(JSON.stringify(body)).not.toContain('command-timeout');
    expect(JSON.stringify(body)).not.toContain('agent-controlled output');
  });
});

describe('POST /backup/verify for a device whose organization or partner is not active', () => {
  const app = new Hono().route('/backup', backupVerificationRoutes);
  const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const post = () => app.request('/backup/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: DEVICE_ID }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.allowedSiteIds = undefined;
    state.ceilingSource = 'both';
  });

  it('answers 409 TENANT_INACTIVE with the shared body', async () => {
    const message = 'This device belongs to an organization or partner that is not active; it can only receive removal and stop commands';
    vi.mocked(runBackupVerification).mockRejectedValueOnce(new BackupVerificationTenantInactiveError(message));

    const res = await post();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: message, message, code: 'TENANT_INACTIVE' });
  });

  it('keeps any other dispatch failure as before', async () => {
    vi.mocked(runBackupVerification).mockRejectedValueOnce(new BackupVerificationDispatchError('Failed to queue command', 502));

    const res = await post();

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to queue command' });
  });

  it('a caller denied the device\'s site still gets 403, and nothing is dispatched', async () => {
    state.allowedSiteIds = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'];
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: async () => [{ siteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] }) }),
    } as never);
    vi.mocked(canAccessSite).mockReturnValueOnce(false);
    vi.mocked(runBackupVerification).mockRejectedValue(new BackupVerificationTenantInactiveError('not active'));

    const res = await post();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    expect(runBackupVerification).not.toHaveBeenCalled();
  });
});
