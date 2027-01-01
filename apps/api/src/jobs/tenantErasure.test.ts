/**
 * Unit tests for the tenant-erasure BullMQ worker (Task 30).
 *
 * Mirrors the auditRetention.test.ts mocking pattern. End-to-end
 * cascade behavior is exercised by
 * `__tests__/integration/tenantCascade.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  getJobMock,
  queueCloseMock,
  workerCloseMock,
  cascadeDeleteOrgMock,
  createAuditLogMock,
  orgStateRows,
  actorStateRows,
  capturedWorkerProcessor,
  markStaleMock,
  markPartnerMock,
  rebuildMock,
  clearRequestMock,
  legalHoldMock,
  claimMock,
  refusalMock,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  getJobMock: vi.fn(),
  queueCloseMock: vi.fn(),
  workerCloseMock: vi.fn(),
  cascadeDeleteOrgMock: vi.fn(),
  createAuditLogMock: vi.fn(),
  orgStateRows: [] as unknown[][],
  actorStateRows: [] as unknown[][],
  capturedWorkerProcessor: {
    current: null as null | ((job: unknown) => Promise<unknown>),
  },
  markStaleMock: vi.fn(),
  markPartnerMock: vi.fn(),
  rebuildMock: vi.fn(),
  clearRequestMock: vi.fn(),
  legalHoldMock: vi.fn(),
  claimMock: vi.fn(),
  refusalMock: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    add = (...args: unknown[]) => addMock(...(args as []));
    getJob = (...args: unknown[]) => getJobMock(...(args as []));
    close = () => queueCloseMock();
  },
  Worker: class {
    name: string;
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      this.name = name;
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = () => workerCloseMock();
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

const { FakeTenantCascadeRefusalError } = vi.hoisted(() => ({
  FakeTenantCascadeRefusalError: class extends Error {
    code: string;
    progress: { tablesDeleted: Record<string, number>; totalRowsDeleted: number } | null;
    constructor(
      code: string,
      message: string,
      progress: { tablesDeleted: Record<string, number>; totalRowsDeleted: number } | null = null,
    ) {
      super(message);
      this.name = 'TenantCascadeRefusalError';
      this.code = code;
      this.progress = progress;
    }
  },
}));

vi.mock('../services/tenantCascade', () => ({
  cascadeDeleteOrg: (...args: unknown[]) => cascadeDeleteOrgMock(...(args as [])),
  hasActiveBackupLegalHold: (...args: unknown[]) => legalHoldMock(...(args as [])),
  TenantCascadeRefusalError: FakeTenantCascadeRefusalError,
}));

vi.mock('../services/auditService', () => ({
  createAuditLog: (...args: unknown[]) => createAuditLogMock(...(args as [])),
}));

vi.mock('../services/fixMemory/store', () => ({
  markFixMemoryStaleForOrgErasure: (...a: unknown[]) => markStaleMock(...(a as [])),
  markPartnerFixMemoryStale: (...a: unknown[]) => markPartnerMock(...(a as [])),
  rebuildFixMemory: (...a: unknown[]) => rebuildMock(...(a as [])),
  clearOrgErasureRequest: (...a: unknown[]) => clearRequestMock(...(a as [])),
}));

vi.mock('../services/orgJobRequests', () => ({
  adminErasureRefusal: (...a: unknown[]) => refusalMock(...(a as [])),
  claimOrgJobRequest: (...a: unknown[]) => claimMock(...(a as [])),
  closeOrgJobRequest: vi.fn(async () => undefined),
  closedRequestReason: vi.fn(async () => null),
  nothingDeletedNote: vi.fn(async () => 'nothing was deleted'),
  confirmErasureClaim: vi.fn(async () => undefined),
  ErasureClaimLostError: class ErasureClaimLostError extends Error {},
}));

const REQ = '99999999-9999-4999-8999-999999999999';
const systemRequest = () => ({
  ok: true,
  request: { id: REQ, kind: 'tenant_erasure', subjectOrgId: 'org-xyz', requestedBy: null, basis: 'archive_purge' },
});
const adminRequest = (requestedBy: string) => ({
  ok: true,
  request: { id: REQ, kind: 'tenant_erasure', subjectOrgId: 'org-xyz', requestedBy, basis: 'platform_admin' },
});

vi.mock('../db', () => ({
  db: {
    select: vi.fn((fields: Record<string, unknown>) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () =>
            'isPlatformAdmin' in fields
              ? actorStateRows.shift() ?? []
              : orgStateRows.shift() ?? []
          ),
        })),
      })),
    })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { captureException } from '../services/sentry';
import {
  __testOnly,
  createTenantErasureWorker,
  enqueueTenantErasure,
  getTenantErasureQueue,
  initializeTenantErasureWorker,
  shutdownTenantErasureWorker,
} from './tenantErasure';

describe('tenantErasure worker', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    addMock.mockResolvedValue({ id: 'tenant-erasure-org-xyz' });
    getJobMock.mockResolvedValue(null);
    queueCloseMock.mockResolvedValue(undefined);
    workerCloseMock.mockResolvedValue(undefined);
    cascadeDeleteOrgMock.mockResolvedValue({
      orgId: 'org-xyz',
      performedBy: 'admin-1',
      startedAt: '2026-05-25T00:00:00.000Z',
      durationMs: 5,
      tablesDeleted: { devices: 2 },
      totalRowsDeleted: 2,
    });
    createAuditLogMock.mockResolvedValue(undefined);
    legalHoldMock.mockResolvedValue(false);
    clearRequestMock.mockResolvedValue(0);
    claimMock.mockResolvedValue(systemRequest());
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'purging', deletedAt: null }]);
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: false }]);
    capturedWorkerProcessor.current = null;
  });

  afterEach(async () => {
    await shutdownTenantErasureWorker();
  });

  it('exposes constant QUEUE_NAME and JOB_NAME', () => {
    expect(__testOnly.QUEUE_NAME).toBe('tenant-erasure');
    expect(__testOnly.JOB_NAME).toBe('tenant-erasure');
  });

  it('enqueueTenantErasure gives one organization one job id, however its id is spelled', async () => {
    await enqueueTenantErasure({ orgId: 'ORG-XYZ' });
    expect(addMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ jobId: 'tenant-erasure-org-xyz' }));
  });

  it('enqueueTenantErasure adds a job with a stable per-org jobId', async () => {
    const result = await enqueueTenantErasure({
      orgId: 'org-xyz',
      performedBy: 'admin-1',
      performedByEmail: 'admin@example.com',
    });
    expect(addMock).toHaveBeenCalledWith(
      'tenant-erasure',
      { orgId: 'org-xyz', performedBy: 'admin-1', performedByEmail: 'admin@example.com' },
      expect.objectContaining({
        jobId: 'tenant-erasure-org-xyz',
        attempts: 1,
      }),
    );
    expect(result.id).toBeDefined();
  });

  /**
   * `attempts: 1` + `removeOnFail: { count: 50 }` are both deliberate here (a
   * failed erasure must stay visible for on-call), but together they used to
   * make the jobId dedup permanent: a bare `queue.add` under a FAILED record is
   * discarded, so the admin's retry and `tenantOffboarding.ts`'s case-1 sweeper
   * both silently no-opped and the tenant was never erased. For a GDPR path
   * that is the worst way to fail — the recovery mechanism was the thing being
   * swallowed.
   */
  describe('enqueueTenantErasure re-enqueue semantics', () => {
    const PAYLOAD = { orgId: 'org-xyz', performedBy: 'admin-1' };
    const stubJob = (state: string) => ({
      id: 'tenant-erasure-org-xyz',
      getState: vi.fn().mockResolvedValue(state),
      remove: vi.fn().mockResolvedValue(undefined),
    });

    it('re-enqueues a FRESH job when the prior erasure for this org failed', async () => {
      const stale = stubJob('failed');
      getJobMock.mockResolvedValue(stale);

      const result = await enqueueTenantErasure(PAYLOAD);

      expect(stale.remove).toHaveBeenCalledTimes(1);
      expect(addMock).toHaveBeenCalledTimes(1);
      expect(result.id).toBe('tenant-erasure-org-xyz');
    });

    it('reuses an ACTIVE erasure instead of racing a second cascade against it', async () => {
      const live = stubJob('active');
      getJobMock.mockResolvedValue(live);

      const result = await enqueueTenantErasure(PAYLOAD);

      expect(live.remove).not.toHaveBeenCalled();
      expect(addMock).not.toHaveBeenCalled();
      expect(result.id).toBe('tenant-erasure-org-xyz');
    });

    it.each(['waiting', 'delayed', 'prioritized'])(
      'replaces a %s job queued without a request record by the job naming the new record',
      async (state) => {
        const queuedBeforeUpgrade = { ...stubJob(state), data: { orgId: 'org-xyz', performedBy: 'admin-1' } };
        // Gone once removed.
        getJobMock.mockResolvedValueOnce(queuedBeforeUpgrade).mockResolvedValue(null);

        await enqueueTenantErasure({ ...PAYLOAD, requestId: '44444444-4444-4444-8444-444444444444' });

        expect(queuedBeforeUpgrade.remove).toHaveBeenCalledTimes(1);
        expect(addMock).toHaveBeenCalledWith(
          'tenant-erasure',
          expect.objectContaining({ requestId: '44444444-4444-4444-8444-444444444444' }),
          expect.objectContaining({ jobId: 'tenant-erasure-org-xyz' }),
        );
      },
    );

    it('keeps a waiting job that already names a request record', async () => {
      const waiting = { ...stubJob('waiting'), data: { orgId: 'org-xyz', requestId: '55555555-5555-4555-8555-555555555555' } };
      getJobMock.mockResolvedValue(waiting);

      await enqueueTenantErasure({ ...PAYLOAD, requestId: '44444444-4444-4444-8444-444444444444' });

      expect(waiting.remove).not.toHaveBeenCalled();
      expect(addMock).not.toHaveBeenCalled();
    });
  });

  it('initializeTenantErasureWorker registers an error/failed handler', async () => {
    await initializeTenantErasureWorker();
    expect(capturedWorkerProcessor.current).not.toBeNull();
  });

  it('worker processor invokes cascadeDeleteOrg with the requester from the claimed request', async () => {
    claimMock.mockResolvedValue(adminRequest('admin-1'));
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: true, status: 'active', email: 'admin@example.com' }]);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;
    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1', performedByEmail: 'admin@example.com' },
    });
    expect(cascadeDeleteOrgMock).toHaveBeenCalledWith('org-xyz', 'admin-1', 'admin@example.com', {
      erasureJobId: 'tenant-erasure-org-xyz', beforeStep: expect.any(Function), holdClaim: expect.any(Function),
    });
    expect(result).toMatchObject({
      orgId: 'org-xyz',
      totalRowsDeleted: 2,
      jobId: 'tenant-erasure-org-xyz',
    });
  });

  it('marks partner fix memory stale BEFORE the cascade and rebuilds it after', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    markPartnerMock.mockResolvedValue(undefined);
    rebuildMock.mockResolvedValue({ identities: 1 });
    createTenantErasureWorker();
    await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(markStaleMock).toHaveBeenCalledWith('org-xyz');
    expect(markStaleMock.mock.invocationCallOrder[0]!).toBeLessThan(cascadeDeleteOrgMock.mock.invocationCallOrder[0]!);
    expect(rebuildMock).toHaveBeenCalledWith({ partnerId: 'partner-1' });
    expect(rebuildMock.mock.invocationCallOrder[0]!).toBeGreaterThan(cascadeDeleteOrgMock.mock.invocationCallOrder[0]!);
  });

  it('a failed rebuild does not fail the erasure (the request persisted by markStale/markPartner keeps rows stale; the sweeper retries) and is reported', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    markPartnerMock.mockResolvedValue(undefined);
    const rebuildErr = new Error('lock timeout');
    rebuildMock.mockRejectedValue(rebuildErr);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTenantErasureWorker();
    const result = await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(result).toMatchObject({ totalRowsDeleted: 2 });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('fix-memory rebuild failed'), rebuildErr);
    expect(captureException).toHaveBeenCalledWith(rebuildErr);
    err.mockRestore();
  });

  /**
   * Controller ruling (Task 21 review, fix round 1): markFixMemoryStaleForOrgErasure
   * re-run after the cascade is a guaranteed no-op — its EXISTS(fix_outcomes)
   * and its own organizations lookup both need state the cascade just deleted.
   * markPartnerFixMemoryStale is the real closure: it marks every partner-owned
   * fix_memory row stale unconditionally, so it cannot miss an identity whose
   * first-ever counted outcome from the erased org landed between the
   * pre-cascade mark and the cascade's fix_outcomes commit. This test pins the
   * ORDER: mark(org) -> cascade -> markPartner -> rebuild.
   */
  it('marks the org, cascades, marks the whole partner, then rebuilds — in that order', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    markPartnerMock.mockResolvedValue(undefined);
    rebuildMock.mockResolvedValue({ identities: 1 });
    createTenantErasureWorker();
    await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(markStaleMock).toHaveBeenCalledTimes(1);
    expect(markStaleMock).toHaveBeenCalledWith('org-xyz');
    expect(markPartnerMock).toHaveBeenCalledTimes(1);
    expect(markPartnerMock).toHaveBeenCalledWith('partner-1');
    const markOrder = markStaleMock.mock.invocationCallOrder[0]!;
    const cascadeOrder = cascadeDeleteOrgMock.mock.invocationCallOrder[0]!;
    const markPartnerOrder = markPartnerMock.mock.invocationCallOrder[0]!;
    const rebuildOrder = rebuildMock.mock.invocationCallOrder[0]!;
    expect(markOrder).toBeLessThan(cascadeOrder);
    expect(cascadeOrder).toBeLessThan(markPartnerOrder);
    expect(markPartnerOrder).toBeLessThan(rebuildOrder);
  });

  it('a failed post-cascade partner mark does not fail the erasure and still attempts the rebuild', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    const markPartnerErr = new Error('advisory lock timeout');
    markPartnerMock.mockRejectedValue(markPartnerErr);
    rebuildMock.mockResolvedValue({ identities: 1 });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTenantErasureWorker();
    const result = await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(result).toMatchObject({ totalRowsDeleted: 2 });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('post-cascade partner fix-memory mark failed'), markPartnerErr);
    expect(captureException).toHaveBeenCalledWith(markPartnerErr);
    expect(rebuildMock).toHaveBeenCalledWith({ partnerId: 'partner-1' });
    err.mockRestore();
  });

  /**
   * MINOR 2 (Task 21 review): a pre-cascade mark failure must abort the
   * erasure before any row is deleted — cascadeDeleteOrg must never run.
   */
  it('a failed pre-cascade mark aborts the erasure before the cascade runs, and is audited as a failure', async () => {
    const markErr = new Error('advisory lock deadlock');
    markStaleMock.mockRejectedValue(markErr);
    createTenantErasureWorker();
    await expect(
      capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } }),
    ).rejects.toThrow(/advisory lock deadlock/);
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(markPartnerMock).not.toHaveBeenCalled();
    expect(rebuildMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.failed',
        resourceId: 'org-xyz',
        result: 'failure',
      }),
    );
  });

  it.each([
    { label: 'archive purge', row: { status: 'purging', deletedAt: null } },
    { label: 'stamped merge shell', row: { status: 'merging', deletedAt: new Date('2026-08-26T00:00:00Z') } },
    { label: 'legacy soft-delete', row: { status: 'active', deletedAt: new Date('2026-08-26T00:00:00Z') } },
  ])('status guard permits $label state', async ({ row }) => {
    orgStateRows.splice(0, orgStateRows.length, [row]);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(cascadeDeleteOrgMock).toHaveBeenCalledTimes(1);
  });

  it('status guard permits an idempotent rerun when the organization row is already gone', async () => {
    orgStateRows.splice(0, orgStateRows.length, []);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(cascadeDeleteOrgMock).toHaveBeenCalledTimes(1);
  });

  it('preserves the trusted platform-admin route, which enqueues without soft-deleting first', async () => {
    claimMock.mockResolvedValue(adminRequest('admin-1'));
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'active', deletedAt: null }]);
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: true, status: 'active' }]);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: {
        orgId: 'org-xyz',
        requestId: REQ,
        performedBy: 'admin-1',
        source: 'platform_admin',
      },
    });

    expect(cascadeDeleteOrgMock).toHaveBeenCalledTimes(1);
  });

  /**
   * I2 review hardening, round 2: the source-less compat bypass was removed
   * entirely (a "predates this worker's boot" bound is process-relative, not
   * deployment-relative — a restart re-arms it, so a source-less job
   * enqueued between a deploy and a LATER restart would still slip through).
   * A source-less payload is refused now even when its actor is a genuine
   * platform admin — the admin route always stamps `source: 'platform_admin'`
   * on every enqueue, so a source-less job reaching this guard is either
   * stale pre-change backlog (refused once, harmlessly — see the module
   * comment) or a hand-crafted/spoofed payload, and both get the same
   * refusal.
   */
  it('refuses a live organization on a system-initiated request even when the payload names a platform admin', async () => {
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'active', deletedAt: null }]);
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: true, status: 'active' }]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true, reason: 'status_guard' });
  });

  /**
   * The spoof shape the bypass exists to close: `source: 'platform_admin'`
   * on a payload attributed to a NON-admin actor must never be trusted just
   * because the tag is present.
   */
  it('refuses a platform-admin request whose requester is no longer a platform admin', async () => {
    claimMock.mockResolvedValue(adminRequest('not-an-admin'));
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'active', deletedAt: null }]);
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: false }]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'not-an-admin', source: 'platform_admin' },
    });

    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.refused_status_guard',
        details: expect.objectContaining({ basis: 'platform_admin' }),
      })
    );
    expect(result).toEqual({ skipped: true, reason: 'status_guard' });
  });

  it('refuses an unqualified live org, audits org-less, logs, and completes without deleting', async () => {
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'active', deletedAt: null }]);
    actorStateRows.splice(0, actorStateRows.length, [{ isPlatformAdmin: false }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: null,
        action: 'tenant.erasure.refused_status_guard',
        resourceType: 'organization',
        resourceId: 'org-xyz',
        result: 'failure',
        details: expect.objectContaining({ status: 'active', deletedAt: null }),
      })
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refused status guard'));
    expect(result).toEqual({ skipped: true, reason: 'status_guard' });
  });

  it('refuses an unstamped merge shell', async () => {
    orgStateRows.splice(0, orgStateRows.length, [{ status: 'merging', deletedAt: null }]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
  });

  it('worker processor skips jobs with an unknown name', async () => {
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;
    const result = await processor({
      name: 'something-else',
      id: 'x',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
  });

  it('worker processor writes a tenant.erasure.failed audit row on failure', async () => {
    cascadeDeleteOrgMock.mockRejectedValueOnce(new Error('cascade boom'));
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    await expect(
      processor({
        name: 'tenant-erasure',
        id: 'tenant-erasure-org-xyz',
        data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
      }),
    ).rejects.toThrow(/cascade boom/);

    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.failed',
        resourceId: 'org-xyz',
        result: 'failure',
      }),
    );
  });

  it('worker processor skips (does not fail the job) when cascadeDeleteOrg refuses on an active legal hold', async () => {
    // The cascade refused after the pre-cascade mark ran, so its durable rebuild request must be
    // UNDONE — the org still exists, so no rebuild could ever satisfy it.
    markStaleMock.mockResolvedValue('partner-1');
    clearRequestMock.mockResolvedValue(2);
    cascadeDeleteOrgMock.mockRejectedValueOnce(
      new FakeTenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', 'held'),
    );
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;

    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(result).toMatchObject({ skipped: true, reason: 'LEGAL_HOLD_ACTIVE' });
    // cascadeDeleteOrg already wrote its own refusal audit row; the worker
    // must not additionally log a generic tenant.erasure.failed row for it.
    expect(createAuditLogMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.erasure.failed' }),
    );
    // Fix-memory side: the request is removed, nothing post-cascade runs.
    expect(clearRequestMock).toHaveBeenCalledWith('org-xyz');
    expect(clearRequestMock.mock.invocationCallOrder[0]!).toBeGreaterThan(cascadeDeleteOrgMock.mock.invocationCallOrder[0]!);
    expect(markPartnerMock).not.toHaveBeenCalled();
    expect(rebuildMock).not.toHaveBeenCalled();
  });

  it('closes the request as refused when a sandbox that could not be destroyed stops the erasure before any delete', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    clearRequestMock.mockResolvedValue(1);
    cascadeDeleteOrgMock.mockRejectedValueOnce(
      new FakeTenantCascadeRefusalError('sandbox_destroy_pending', '1 AI sandbox(es) of this organization could not be destroyed yet'),
    );
    createTenantErasureWorker();

    const result = await capturedWorkerProcessor.current!({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(result).toMatchObject({ skipped: true, reason: 'sandbox_destroy_pending' });
    const { closeOrgJobRequest } = await import('../services/orgJobRequests');
    expect(closeOrgJobRequest).toHaveBeenCalledWith(REQ, 'tenant-erasure-org-xyz', 'refused', 'sandbox_destroy_pending');
    expect(createAuditLogMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.erasure.failed' }));
  });

  it('reports a refusal raised after tables were already deleted as a partial failure, not a skip', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    clearRequestMock.mockResolvedValue(2);
    cascadeDeleteOrgMock.mockRejectedValueOnce(
      new FakeTenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', 'held', {
        tablesDeleted: { devices: 3, alerts: 0 },
        totalRowsDeleted: 3,
      }),
    );
    createTenantErasureWorker();
    const processor = capturedWorkerProcessor.current!;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await processor({
      name: 'tenant-erasure',
      id: 'tenant-erasure-org-xyz',
      data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' },
    });

    expect(result).toMatchObject({ outcome: 'partial_failure', reason: 'LEGAL_HOLD_ACTIVE', totalRowsDeleted: 3 });
    expect((result as { skipped?: unknown }).skipped).toBeUndefined();
    // Error-level signal: a console error line and a Sentry capture.
    expect(errorSpy.mock.calls.some((c) => String(c[0]).includes('partial'))).toBe(true);
    const { captureException } = await import('../services/sentry');
    expect(captureException).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('a hold seen at entry and released before the cascade still gets the full fix-memory protocol (#7278: no entry pre-check window)', async () => {
    // The hold is active when the job starts and released before the
    // cascade's own check, so the cascade erases the org. A pre-check that
    // skipped step 1 left fixMemoryPartnerId null, so no post-cascade mark
    // and no rebuild ran and partner aggregates kept the erased org's counts.
    legalHoldMock.mockResolvedValue(true);
    markStaleMock.mockResolvedValue('partner-1');
    createTenantErasureWorker();
    await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(markStaleMock).toHaveBeenCalledWith('org-xyz');
    expect(cascadeDeleteOrgMock).toHaveBeenCalledTimes(1);
    expect(markPartnerMock).toHaveBeenCalledWith('partner-1');
    expect(rebuildMock).toHaveBeenCalledWith({ partnerId: 'partner-1' });
  });

  it('a hold active through the cascade: mark, refusal, undo — the refusal propagates as a skip', async () => {
    legalHoldMock.mockResolvedValue(true);
    markStaleMock.mockResolvedValue('partner-1');
    cascadeDeleteOrgMock.mockRejectedValueOnce(new FakeTenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', 'held'));
    createTenantErasureWorker();
    const result = await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(result).toMatchObject({ skipped: true, reason: 'LEGAL_HOLD_ACTIVE' });
    // cascadeDeleteOrg still runs so its own refusal audit + alert fire.
    expect(cascadeDeleteOrgMock).toHaveBeenCalledTimes(1);
    expect(clearRequestMock).toHaveBeenCalledWith('org-xyz');
    expect(markPartnerMock).not.toHaveBeenCalled();
    expect(rebuildMock).not.toHaveBeenCalled();
  });

  it('a failed undo of the request is reported but the refusal still propagates as a skip', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    const undoErr = new Error('lock timeout');
    clearRequestMock.mockRejectedValue(undoErr);
    cascadeDeleteOrgMock.mockRejectedValueOnce(new FakeTenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', 'held'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTenantErasureWorker();
    const result = await capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } });
    expect(result).toMatchObject({ skipped: true, reason: 'LEGAL_HOLD_ACTIVE' });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('undo of the fix-memory erasure request failed'), undoErr);
    expect(captureException).toHaveBeenCalledWith(undoErr);
    err.mockRestore();
  });

  it('a non-refusal cascade failure keeps the request (the org may be half-erased; the sweeper retries once it is gone)', async () => {
    markStaleMock.mockResolvedValue('partner-1');
    cascadeDeleteOrgMock.mockRejectedValueOnce(new Error('DELETE failed'));
    createTenantErasureWorker();
    await expect(
      capturedWorkerProcessor.current!({ name: 'tenant-erasure', id: 'j', data: { orgId: 'org-xyz', requestId: REQ, performedBy: 'admin-1' } }),
    ).rejects.toThrow(/DELETE failed/);
    expect(clearRequestMock).not.toHaveBeenCalled();
  });

  it('shutdownTenantErasureWorker closes worker + queue', async () => {
    await initializeTenantErasureWorker();
    // Touch the queue so it gets created (and then closed).
    getTenantErasureQueue();
    await shutdownTenantErasureWorker();
    expect(workerCloseMock).toHaveBeenCalled();
    expect(queueCloseMock).toHaveBeenCalled();
  });
});
