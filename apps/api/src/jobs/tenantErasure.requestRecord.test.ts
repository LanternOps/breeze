/**
 * The tenant-erasure worker acts only on a request record held in PostgreSQL.
 *
 * The job payload names a request (`requestId`); the worker claims that row
 * (single use, unexpired, for this organization) before any destructive step,
 * and takes the requester from the row, never from the payload. A job with no
 * request, or one whose claim fails, is refused and audited with nothing
 * touched. The claim itself (atomic, single use, retries of the same job) is
 * proven on real Postgres in
 * `__tests__/integration/orgJobRequests.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  cascadeDeleteOrgMock,
  createAuditLogMock,
  orgStateRows,
  actorStateRows,
  capturedWorkerProcessor,
  claimMock,
  refusalMock,
  closeMock,
  markStaleMock,
} = vi.hoisted(() => ({
  cascadeDeleteOrgMock: vi.fn(),
  createAuditLogMock: vi.fn(),
  orgStateRows: [] as Array<unknown[] | Error>,
  actorStateRows: [] as unknown[][],
  capturedWorkerProcessor: {
    current: null as null | ((job: unknown) => Promise<unknown>),
  },
  claimMock: vi.fn(),
  refusalMock: vi.fn(async (): Promise<string | null> => null),
  closeMock: vi.fn(),
  markStaleMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn();
    getJob = vi.fn();
    close = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

vi.mock('../services/tenantCascade', () => ({
  cascadeDeleteOrg: (...args: unknown[]) => cascadeDeleteOrgMock(...(args as [])),
  hasActiveBackupLegalHold: vi.fn(async () => false),
  TenantCascadeRefusalError: class extends Error { code = 'X'; },
}));

vi.mock('../services/auditService', () => ({
  createAuditLog: (...args: unknown[]) => createAuditLogMock(...(args as [])),
}));

vi.mock('../services/fixMemory/store', () => ({
  markFixMemoryStaleForOrgErasure: (...a: unknown[]) => markStaleMock(...(a as [])),
  markPartnerFixMemoryStale: vi.fn(),
  rebuildFixMemory: vi.fn(),
  clearOrgErasureRequest: vi.fn(),
}));

vi.mock('../services/orgJobRequests', () => ({
  adminErasureRefusal: (...a: unknown[]) => refusalMock(...(a as [])),
  claimOrgJobRequest: (...a: unknown[]) => claimMock(...(a as [])),
  closeOrgJobRequest: (...a: unknown[]) => closeMock(...(a as [])),
  closedRequestReason: vi.fn(async () => null),
  nothingDeletedNote: vi.fn(async () => 'nothing was deleted'),
  confirmErasureClaim: vi.fn(async () => undefined),
  ErasureClaimLostError: class ErasureClaimLostError extends Error {},
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn((fields: Record<string, unknown>) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            const rows = 'isPlatformAdmin' in fields
              ? actorStateRows.shift() ?? []
              : orgStateRows.shift() ?? [];
            if (rows instanceof Error) throw rows;
            return rows;
          }),
        })),
      })),
    })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { createTenantErasureWorker } from './tenantErasure';
import { TenantCascadeRefusalError } from '../services/tenantCascade';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const OTHER_USER = '33333333-3333-4333-8333-333333333333';
const REQUEST = '44444444-4444-4444-8444-444444444444';

function adminRequest(overrides: Record<string, unknown> = {}) {
  return {
    ok: true as const,
    request: {
      id: REQUEST,
      kind: 'tenant_erasure',
      subjectOrgId: ORG,
      survivorOrgId: null,
      subjectPartnerId: null,
      requestedBy: ADMIN,
      basis: 'platform_admin',
      ...overrides,
    },
  };
}

async function run(data: Record<string, unknown>, id = `tenant-erasure-${ORG}`) {
  createTenantErasureWorker();
  return capturedWorkerProcessor.current!({ name: 'tenant-erasure', id, data });
}

describe('tenant erasure requires a request record', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    cascadeDeleteOrgMock.mockResolvedValue({ orgId: ORG, totalRowsDeleted: 1 });
    createAuditLogMock.mockResolvedValue(undefined);
    markStaleMock.mockResolvedValue(null);
    closeMock.mockResolvedValue(undefined);
    orgStateRows.length = 0;
    actorStateRows.length = 0;
  });

  it('refuses a live-organization job that carries no request id, even with a platform-admin actor and source', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    actorStateRows.push([{ isPlatformAdmin: true, status: 'active', email: 'admin@example.test' }]);

    const result = await run({ orgId: ORG, performedBy: ADMIN, source: 'platform_admin' });

    expect(result).toMatchObject({ skipped: true, reason: 'request_missing' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(markStaleMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tenant.erasure.refused_no_request',
      resourceId: ORG,
      result: 'failure',
    }));
  });

  it('refuses a soft-deleted-organization job that carries no request id', async () => {
    orgStateRows.push([{ status: 'archived', deletedAt: new Date('2026-12-01T00:00:00Z') }]);

    const result = await run({ orgId: ORG, performedBy: OTHER_USER });

    expect(result).toMatchObject({ skipped: true, reason: 'request_missing' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
  });

  it('refuses when the named request cannot be claimed (expired, used, or for another organization)', async () => {
    orgStateRows.push([{ status: 'purging', deletedAt: null }]);
    claimMock.mockResolvedValue({ ok: false, reason: 'not_claimable' });

    const result = await run({ orgId: ORG, requestId: REQUEST, performedBy: OTHER_USER });

    expect(claimMock).toHaveBeenCalledWith(expect.objectContaining({
      requestId: REQUEST,
      kind: 'tenant_erasure',
      subjectOrgId: ORG,
      jobId: `tenant-erasure-${ORG}`,
    }));
    expect(result).toMatchObject({ skipped: true, reason: 'request_not_claimable' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(markStaleMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tenant.erasure.refused_no_request',
      result: 'failure',
    }));
  });

  it('does nothing, and records no failure, when an erasure of the organization has begun already', async () => {
    claimMock.mockResolvedValue({ ok: false, reason: 'already_begun' });

    expect(await run({ orgId: ORG, requestId: REQUEST })).toEqual({ skipped: true, reason: 'already_begun' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(markStaleMock).not.toHaveBeenCalled();
    expect(closeMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).not.toHaveBeenCalled();
  });

  it('erases a live organization on a claimed platform-admin request, attributing the requester from the record', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    actorStateRows.push([{ isPlatformAdmin: true, status: 'active', email: 'admin@example.test' }]);
    claimMock.mockResolvedValue(adminRequest());

    // The payload names a different performer; the record wins.
    const result = await run({ orgId: ORG, requestId: REQUEST, performedBy: OTHER_USER, performedByEmail: 'other@example.test' });

    expect(result).toMatchObject({ totalRowsDeleted: 1 });
    expect(cascadeDeleteOrgMock).toHaveBeenCalledWith(ORG, ADMIN, 'admin@example.test', expect.anything());
    expect(claimMock.mock.invocationCallOrder[0]!).toBeLessThan(markStaleMock.mock.invocationCallOrder[0]!);
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'completed', null);
  });

  it('refuses a live organization when the claimed request is system-initiated (no requester)', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));

    const result = await run({ orgId: ORG, requestId: REQUEST });

    expect(result).toMatchObject({ skipped: true, reason: 'status_guard' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'refused', 'status_guard');
  });

  it('refuses a live organization when the requester on the record is no longer a platform admin', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    actorStateRows.push([{ isPlatformAdmin: false, email: 'admin@example.test' }]);
    claimMock.mockResolvedValue(adminRequest());

    const result = await run({ orgId: ORG, requestId: REQUEST });

    expect(result).toMatchObject({ skipped: true, reason: 'status_guard' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
  });

  it('deletes nothing when the organization is no longer the one that was confirmed', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    actorStateRows.push([{ isPlatformAdmin: true, status: 'active', email: 'admin@example.test' }]);
    claimMock.mockResolvedValue(adminRequest());
    refusalMock.mockResolvedValue('organization_changed');

    const result = await run({ orgId: ORG, requestId: REQUEST });

    expect(refusalMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`);
    expect(result).toMatchObject({ skipped: true, reason: 'organization_changed' });
    expect(markStaleMock).not.toHaveBeenCalled();
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'refused', 'organization_changed');
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.erasure.refused_changed', result: 'failure' }));
  });

  it('refuses a live organization when the account of the requester was disabled', async () => {
    orgStateRows.push([{ status: 'active', deletedAt: null }]);
    actorStateRows.push([{ isPlatformAdmin: true, status: 'disabled', email: 'admin@example.test' }]);
    claimMock.mockResolvedValue(adminRequest());

    expect(await run({ orgId: ORG, requestId: REQUEST })).toMatchObject({ skipped: true, reason: 'status_guard' });
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
  });

  it('erases a purging organization on a claimed system request', async () => {
    orgStateRows.push([{ status: 'purging', deletedAt: null }]);
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));

    const result = await run({ orgId: ORG, requestId: REQUEST });

    expect(result).toMatchObject({ totalRowsDeleted: 1 });
    expect(cascadeDeleteOrgMock).toHaveBeenCalledWith(ORG, '00000000-0000-0000-0000-000000000000', undefined, expect.anything());
  });

  it('closes the request as refused when the erasure is refused by a precondition (legal hold)', async () => {
    orgStateRows.push([{ status: 'purging', deletedAt: null }]);
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));
    cascadeDeleteOrgMock.mockRejectedValue(new TenantCascadeRefusalError('legal_hold' as never, 'held'));

    const result = await run({ orgId: ORG, requestId: REQUEST });

    expect(result).toMatchObject({ skipped: true, reason: 'X' });
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'refused', 'X');
  });

  it('closes the request as failed when the erasure throws, and still fails the job', async () => {
    orgStateRows.push([{ status: 'purging', deletedAt: null }]);
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));
    cascadeDeleteOrgMock.mockRejectedValue(new Error('cascade broke'));

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run({ orgId: ORG, requestId: REQUEST })).rejects.toThrow('cascade broke');
    // The cascade commits table by table, so the closed row says where it stopped.
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'failed', 'erasure_error:cascade');
    const closedLines = errorSpy.mock.calls.filter((c) => String(c[0]).includes(`request ${REQUEST} closed failed`));
    expect(closedLines).toHaveLength(1);
    expect(String(closedLines[0]![0])).toContain('erasure_error:cascade');
    errorSpy.mockRestore();
  });

  it('closes the request as failed at the fix-memory step when that step throws before any delete', async () => {
    orgStateRows.push([{ status: 'purging', deletedAt: null }]);
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));
    markStaleMock.mockRejectedValue(new Error('mark broke'));

    await expect(run({ orgId: ORG, requestId: REQUEST })).rejects.toThrow('mark broke');
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'failed', 'erasure_error:fix_memory_mark');
  });

  it('closes the request as failed when a read after the claim throws', async () => {
    orgStateRows.push(new Error('db down'));
    claimMock.mockResolvedValue(adminRequest({ requestedBy: null, basis: 'archive_purge' }));

    await expect(run({ orgId: ORG, requestId: REQUEST })).rejects.toThrow('db down');
    expect(cascadeDeleteOrgMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `tenant-erasure-${ORG}`, 'failed', 'erasure_error:before_delete');
  });
});
