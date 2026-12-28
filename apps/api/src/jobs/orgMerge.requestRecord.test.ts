/**
 * The org-merge worker acts only on a request record held in PostgreSQL.
 *
 * The merge route writes the request (pair, partner, requester, typed name)
 * after its checks; the job names the row. The worker claims it for exactly
 * this pair and partner before anything is fenced, and takes the performer
 * from the row, never from the payload. The claim contract itself is proven
 * on real Postgres in `__tests__/integration/orgJobRequests.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  executeOrgMergeMock,
  enqueueTenantErasureMock,
  createAuditLogMock,
  resolveMergePerformerRefusalMock,
  claimMock,
  closeMock,
  requesterEmailMock,
  ensureSystemErasureRequestMock,
} = vi.hoisted(() => ({
  executeOrgMergeMock: vi.fn(),
  enqueueTenantErasureMock: vi.fn(),
  createAuditLogMock: vi.fn(),
  resolveMergePerformerRefusalMock: vi.fn(),
  claimMock: vi.fn(),
  closeMock: vi.fn(),
  requesterEmailMock: vi.fn(),
  ensureSystemErasureRequestMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class { add = vi.fn(); getJob = vi.fn(); close = vi.fn(); },
  Worker: class { on = vi.fn(); close = vi.fn(); },
  Job: class {},
  UnrecoverableError: class UnrecoverableError extends Error {
    constructor(message?: string) { super(message); this.name = 'UnrecoverableError'; }
  },
}));
vi.mock('../db', () => ({
  runOutsideDbContext: <T,>(fn: () => Promise<T>) => fn(),
  withSystemDbAccessContext: <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../services/orgMergePerformerAuthority', () => ({
  resolveMergePerformerRefusal: (...a: unknown[]) => resolveMergePerformerRefusalMock(...(a as [])),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/orgMerge', () => ({
  executeOrgMerge: (...a: unknown[]) => executeOrgMergeMock(...(a as [])),
}));
vi.mock('./tenantErasure', () => ({
  enqueueTenantErasure: (...a: unknown[]) => enqueueTenantErasureMock(...(a as [])),
}));
vi.mock('../services/auditService', () => ({
  createAuditLog: (...a: unknown[]) => createAuditLogMock(...(a as [])),
}));
vi.mock('../services/orgEvidenceHold', async (importActual) => ({
  ...(await importActual<typeof import('../services/orgEvidenceHold')>()),
  findEvidenceHold: vi.fn(async () => null),
}));
vi.mock('../services/orgOrdering', () => ({ removeOrgFromPartnerOrder: vi.fn(async () => undefined) }));
vi.mock('../services/orgJobRequests', () => ({
  claimOrgJobRequest: (...a: unknown[]) => claimMock(...(a as [])),
  closeOrgJobRequest: (...a: unknown[]) => closeMock(...(a as [])),
  requesterEmail: (...a: unknown[]) => requesterEmailMock(...(a as [])),
  ensureSystemErasureRequest: (...a: unknown[]) => ensureSystemErasureRequestMock(...(a as [])),
}));

import { processOrgMergeJob } from './orgMerge';

const LOSER = '11111111-1111-4111-8111-111111111111';
const SURVIVOR = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const REQUESTER = '44444444-4444-4444-8444-444444444444';
const PAYLOAD_USER = '55555555-5555-4555-8555-555555555555';
const REQUEST = '66666666-6666-4666-8666-666666666666';

const job = (data: Record<string, unknown>) => ({ name: 'org-merge', id: `org-merge-${LOSER}`, data }) as never;
const BASE = { loserOrgId: LOSER, survivorOrgId: SURVIVOR, partnerId: PARTNER, performedBy: PAYLOAD_USER, performedByEmail: 'payload@example.test' };

describe('org merge requires a request record', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    executeOrgMergeMock.mockResolvedValue({ tables: {}, warnings: [], summary: {}, mergeEventId: 'e' });
    enqueueTenantErasureMock.mockResolvedValue({ id: 'erase' });
    ensureSystemErasureRequestMock.mockResolvedValue({ id: 'erase-req' });
    createAuditLogMock.mockResolvedValue(undefined);
    resolveMergePerformerRefusalMock.mockResolvedValue(null);
    closeMock.mockResolvedValue(undefined);
    requesterEmailMock.mockResolvedValue('requester@example.test');
  });

  it('refuses a job with no request id before anything is fenced or checked', async () => {
    await expect(processOrgMergeJob(job(BASE))).rejects.toMatchObject({ name: 'UnrecoverableError' });
    expect(executeOrgMergeMock).not.toHaveBeenCalled();
    expect(enqueueTenantErasureMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'org.merge.failed',
      resourceId: LOSER,
      details: expect.objectContaining({ reason: 'request_missing' }),
    }));
  });

  it('refuses when the request cannot be claimed for this pair and partner', async () => {
    claimMock.mockResolvedValue({ ok: false, reason: 'not_claimable' });
    await expect(processOrgMergeJob(job({ ...BASE, requestId: REQUEST }))).rejects.toMatchObject({ name: 'UnrecoverableError' });
    expect(claimMock).toHaveBeenCalledWith({
      requestId: REQUEST,
      kind: 'org_merge',
      subjectOrgId: LOSER,
      survivorOrgId: SURVIVOR,
      subjectPartnerId: PARTNER,
      jobId: `org-merge-${LOSER}`,
    });
    expect(executeOrgMergeMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'org.merge.failed',
      details: expect.objectContaining({ reason: 'request_not_claimable' }),
    }));
  });

  it('merges on a claimed request with the performer from the record, not the payload', async () => {
    claimMock.mockResolvedValue({
      ok: true,
      request: { id: REQUEST, kind: 'org_merge', subjectOrgId: LOSER, survivorOrgId: SURVIVOR, subjectPartnerId: PARTNER, requestedBy: REQUESTER, basis: 'org_merge' },
    });
    await processOrgMergeJob(job({ ...BASE, requestId: REQUEST }));

    const expected = { loserOrgId: LOSER, survivorOrgId: SURVIVOR, partnerId: PARTNER, performedBy: REQUESTER, performedByEmail: 'requester@example.test' };
    expect(resolveMergePerformerRefusalMock).toHaveBeenCalledWith(expected);
    expect(executeOrgMergeMock).toHaveBeenCalledWith(expected);
    expect(claimMock.mock.invocationCallOrder[0]!).toBeLessThan(resolveMergePerformerRefusalMock.mock.invocationCallOrder[0]!);
    expect(ensureSystemErasureRequestMock).toHaveBeenCalledWith(LOSER, 'merge_shell', REQUESTER);
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `org-merge-${LOSER}`, 'completed', null);
    // The merge is done once it commits: the request closes before the hand-off.
    expect(closeMock.mock.invocationCallOrder[0]!).toBeLessThan(ensureSystemErasureRequestMock.mock.invocationCallOrder[0]!);
  });

  const claimed = () => ({
    ok: true,
    request: { id: REQUEST, kind: 'org_merge', subjectOrgId: LOSER, survivorOrgId: SURVIVOR, subjectPartnerId: PARTNER, requestedBy: REQUESTER, basis: 'org_merge' },
  });

  it('closes the request as refused when the performer no longer qualifies', async () => {
    claimMock.mockResolvedValue(claimed());
    resolveMergePerformerRefusalMock.mockResolvedValue('performer_inactive');
    await expect(processOrgMergeJob(job({ ...BASE, requestId: REQUEST }))).rejects.toMatchObject({ name: 'UnrecoverableError' });
    expect(executeOrgMergeMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `org-merge-${LOSER}`, 'refused', 'performer_no_longer_authorized');
  });

  it('closes the request as failed when the performer check throws', async () => {
    claimMock.mockResolvedValue(claimed());
    resolveMergePerformerRefusalMock.mockRejectedValue(new Error('lookup failed'));
    await expect(processOrgMergeJob(job({ ...BASE, requestId: REQUEST }))).rejects.toThrow('lookup failed');
    expect(executeOrgMergeMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `org-merge-${LOSER}`, 'failed', 'merge_error:performer_check');
  });

  it('closes the request as failed when the merge throws, and still fails the job', async () => {
    claimMock.mockResolvedValue(claimed());
    executeOrgMergeMock.mockRejectedValue(new Error('merge broke'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(processOrgMergeJob(job({ ...BASE, requestId: REQUEST }))).rejects.toThrow('merge broke');
    expect(enqueueTenantErasureMock).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `org-merge-${LOSER}`, 'failed', 'merge_error:merge');
    const closedLines = errorSpy.mock.calls.filter((c) => String(c[0]).includes(`request ${REQUEST} closed failed`));
    expect(closedLines).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('keeps the request completed when the hand-off after a committed merge fails', async () => {
    claimMock.mockResolvedValue(claimed());
    ensureSystemErasureRequestMock.mockRejectedValue(new Error('hand-off failed'));
    await expect(processOrgMergeJob(job({ ...BASE, requestId: REQUEST }))).rejects.toThrow('hand-off failed');
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledWith(REQUEST, `org-merge-${LOSER}`, 'completed', null);
  });
});
