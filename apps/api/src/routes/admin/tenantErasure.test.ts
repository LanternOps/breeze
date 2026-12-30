import { describe, it, expect, vi, beforeEach } from 'vitest';

// The cascade body runs in a BullMQ job — the route only validates +
// enqueues. We mock everything below it.

const { enqueueMock, createAuditLogMock, createAuditLogAsyncMock } = vi.hoisted(() => ({
  enqueueMock: vi.fn(async () => ({ id: 'mock-job-id' })),
  createAuditLogMock: vi.fn(async () => undefined),
  createAuditLogAsyncMock: vi.fn(async () => undefined),
}));

vi.mock('../../jobs/tenantErasure', () => ({
  enqueueTenantErasure: enqueueMock,
}));

const { createRequestMock, withdrawMock, knownMergesMock } = vi.hoisted(() => ({
  knownMergesMock: vi.fn(async (_orgId: string) => ['merge-1']),
  withdrawMock: vi.fn(async (..._args: unknown[]): Promise<{ withdrawn: Array<{ id: string }>; begun: boolean; partlyErased?: boolean; bySystem?: boolean }> => ({ withdrawn: [], begun: false })),
  createRequestMock: vi.fn(async (_input: unknown) => ({ id: '55555555-5555-4555-8555-555555555555' })),
}));

vi.mock('../../services/orgJobRequests', () => ({
  // The audit rows belong to the transaction that writes the request.
  createConfirmedErasureRequest: async (input: unknown, audit: (confirmed: unknown) => unknown[]) => {
    const confirmed = { request: await createRequestMock(input), existing: false };
    for (const row of audit(confirmed)) (createAuditLogMock as (row: unknown) => unknown)(row);
    return confirmed;
  },
  knownMergeIds: knownMergesMock,
  withdrawConfirmedErasure: withdrawMock,
  OrganizationBusyError: class OrganizationBusyError extends Error {},
}));

vi.mock('../../services/auditService', () => ({
  createAuditLog: createAuditLogMock,
  createAuditLogAsync: createAuditLogAsyncMock,
}));

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn(() => '127.0.0.1'),
}));

const { legalHoldMock, isolationMock, findEvidenceHoldMock } = vi.hoisted(() => ({
  legalHoldMock: vi.fn(async () => false),
  isolationMock: vi.fn(async () => false),
  findEvidenceHoldMock: vi.fn(async (_orgId: string): Promise<null | { survivorOrgId: string; mergeEventId: string; reason: string }> => null),
}));

vi.mock('../../services/orgEvidenceHold', () => ({
  EVIDENCE_HOLD_DEFERRED_ACTION: 'tenant.erasure.deferred_evidence_hold',
  findEvidenceHold: findEvidenceHoldMock,
}));

vi.mock('../../services/tenantCascade', () => ({
  hasActiveBackupLegalHold: legalHoldMock,
  hasUnresolvedNetworkIsolations: isolationMock,
  LEGAL_HOLD_ACTIVE_MESSAGE:
    'This organization has one or more backup snapshots under legal hold. '
    + 'Release the hold before erasing the organization.',
}));

// Stub authMiddleware: tests inject their own `auth` context via the
// pre-route middleware shim below.
vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<any>('../../middleware/auth');
  return {
    ...actual,
    authMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
    requireMfa: vi.fn(() => async (c: any, next: () => Promise<void>) => {
      const auth = c.get('auth');
      if (!auth) {
        // Mirror real behavior: 401 when no auth, 403 when MFA missing.
        return c.json({ error: 'Not authenticated' }, 401);
      }
      if (auth.token?.mfa === false) {
        return c.json({ error: 'MFA required' }, 403);
      }
      await next();
    }),
  };
});

const { orgLookup } = vi.hoisted(() => ({
  orgLookup: {
    current: null as null | { id: string; name: string; partnerId: string },
  },
}));

vi.mock('../../db', () => ({
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve(orgLookup.current ? [orgLookup.current] : []),
        }),
      }),
    })),
  },
}));

vi.mock('../../db/schema', async (importOriginal) => ({
  // Spread the real schema so transitive imports resolve; override the tables
  // this suite asserts on with opaque tokens below.
  ...(await importOriginal<typeof import('../../db/schema')>()),
  organizations: {
    id: 'organizations.id',
    name: 'organizations.name',
    partnerId: 'organizations.partnerId',
  },
}));

import { Hono } from 'hono';
import { adminRoutes } from './index';

type FakeAuth = {
  user: { id: string; email: string; name: string; isPlatformAdmin: boolean };
  token: { mfa: boolean };
};

function buildApp(authToInject: FakeAuth | null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (authToInject) {
      c.set('auth', authToInject as never);
    }
    await next();
  });
  app.route('/admin', adminRoutes);
  return app;
}

const platformAdminAuth: FakeAuth = {
  user: {
    id: 'admin-1',
    email: 'admin@breeze.test',
    name: 'PA',
    isPlatformAdmin: true,
  },
  token: { mfa: true },
};

const platformAdminAuthNoMfa: FakeAuth = {
  user: {
    id: 'admin-1',
    email: 'admin@breeze.test',
    name: 'PA',
    isPlatformAdmin: true,
  },
  token: { mfa: false },
};

const partnerAdminAuth: FakeAuth = {
  user: {
    id: 'pa-1',
    email: 'partner@x.com',
    name: 'PartnerAdmin',
    isPlatformAdmin: false,
  },
  token: { mfa: true },
};

const ORG_ID = '11111111-1111-1111-1111-111111111111';

describe('POST /admin/tenant-erasure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgLookup.current = { id: ORG_ID, name: 'Acme Inc', partnerId: 'p-1' };
    legalHoldMock.mockResolvedValue(false);
    isolationMock.mockResolvedValue(false);
    findEvidenceHoldMock.mockResolvedValue(null);
  });

  it('enqueues a held org (erasure is scoped), audits what the hold retains, and says so in the 202', async () => {
    findEvidenceHoldMock.mockResolvedValue({ survivorOrgId: 'survivor-1', mergeEventId: 'merge-evt-1', reason: 'pam_evidence' });
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('accepted');
    expect(body.evidenceHold).toEqual({ retained: true, survivorOrgId: 'survivor-1' });
    expect(findEvidenceHoldMock).toHaveBeenCalledWith(ORG_ID);
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID, source: 'platform_admin' }));
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.deferred_evidence_hold',
        resourceId: ORG_ID,
        result: 'success',
        details: expect.objectContaining({
          stage: 'admin_request',
          survivorOrgId: 'survivor-1',
          mergeEventId: 'merge-evt-1',
          holdReason: 'pam_evidence',
        }),
      }),
    );
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.enqueued',
        details: expect.objectContaining({ evidenceHoldScoped: true }),
      }),
    );
  });

  it('writes a platform-admin request record before enqueueing, and the job names only that record', async () => {
    const res = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'Admin@Breeze.test' }),
    });
    expect(res.status).toBe(202);
    expect(createRequestMock).toHaveBeenCalledTimes(1);
    expect(createRequestMock).toHaveBeenCalledWith({
      subjectPartnerId: 'p-1',
      subjectOrgId: ORG_ID,
      requestedBy: 'admin-1',
      confirmation: 'admin@breeze.test',
      mergesSeen: ['merge-1'],
    });
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID,
      requestId: '55555555-5555-4555-8555-555555555555',
    }));
    expect(createRequestMock.mock.invocationCallOrder[0]!).toBeLessThan(enqueueMock.mock.invocationCallOrder[0]!);
  });

  // A merge that ends during any of the checks is then missing from the list, and refuses the confirmation.
  it('reads the merges of the organization before the organization itself', async () => {
    const { db } = await import('../../db');
    await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    const looks = vi.mocked(db.select).mock.invocationCallOrder;
    expect(looks.length).toBeGreaterThan(0);
    expect(knownMergesMock.mock.invocationCallOrder[0]!).toBeLessThan(looks[0]!);
  });

  it('uses the spelling of the database for an id that is typed in capitals', async () => {
    const typed = 'ABCDEF01-2345-4678-9ABC-DEF012345678';
    const id = typed.toLowerCase();
    orgLookup.current = { id, name: 'Acme Inc', partnerId: 'p-1' };
    const res = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: typed, confirmEmail: 'admin@breeze.test' }),
    });
    expect(await res.json()).toMatchObject({ orgId: id, jobId: `tenant-erasure-${id}` });
    expect(createRequestMock).toHaveBeenCalledWith(expect.objectContaining({ subjectOrgId: id }));
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: id }));
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.erasure.enqueued', resourceId: id }));
    withdrawMock.mockResolvedValueOnce({ withdrawn: [{ id: 'r-1' }], begun: false });
    await buildApp(platformAdminAuth).request('/admin/tenant-erasure/withdraw', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orgId: typed }),
    });
    expect(withdrawMock).toHaveBeenCalledWith(id, expect.anything());
  });

  it('answers 409 and queues nothing while a merge holds the organization', async () => {
    const { OrganizationBusyError } = await import('../../services/orgJobRequests');
    createRequestMock.mockRejectedValueOnce(new OrganizationBusyError(ORG_ID));
    const res = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'ORGANIZATION_BUSY' });
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  // The request is committed: the sweep carries it out, so an error here would be wrong.
  it.each([
    ['refuses', () => Promise.reject(new Error('Redis is not reachable'))],
    ['does not answer', () => {
      setImmediate(() => vi.advanceTimersByTime(5_000));
      return new Promise<never>(() => undefined);
    }],
  ])('accepts the erasure when the queue %s, after 5 seconds at most, and says that it starts by itself', async (_name, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    enqueueMock.mockImplementationOnce(answer);
    const res = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(202);
    vi.useRealTimers();
    expect(await res.json()).toMatchObject({
      status: 'accepted', jobId: `tenant-erasure-${ORG_ID}`, message: expect.stringMatching(/starts by itself.*Do not confirm it again/),
    });
    expect(createAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.erasure.enqueued' }));
    expect(createAuditLogMock.mock.invocationCallOrder[0]!).toBeLessThan(enqueueMock.mock.invocationCallOrder[0]!);
  });

  it('writes no request record when a check refuses (wrong confirmation, legal hold)', async () => {
    const wrong = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'someone-else@breeze.test' }),
    });
    expect(wrong.status).toBe(400);
    legalHoldMock.mockResolvedValue(true);
    const held = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(held.status).toBe(409);
    expect(createRequestMock).not.toHaveBeenCalled();
  });

  it('returns 409 and does not enqueue while network isolation is unresolved', async () => {
    isolationMock.mockResolvedValue(true);
    const res = await buildApp(platformAdminAuth).request('/admin/tenant-erasure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'isolation_unresolved', message: 'Release network isolation first' });
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns 409 and does not enqueue when the org has a snapshot under legal hold', async () => {
    legalHoldMock.mockResolvedValue(true);
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('LEGAL_HOLD_ACTIVE');
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.refused_legal_hold',
        resourceId: ORG_ID,
        result: 'failure',
      }),
    );
  });

  it('returns 403 when caller is not a platform admin', async () => {
    const app = buildApp(partnerAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'partner@x.com' }),
    });
    expect(res.status).toBe(403);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns 401/403 when caller has not completed MFA', async () => {
    const app = buildApp(platformAdminAuthNoMfa);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(403);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns 400 when confirmEmail does not match the caller email', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'wrong@example.com' }),
    });
    expect(res.status).toBe(400);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid body (non-UUID orgId)', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: 'not-a-uuid', confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 404 when the org does not exist', async () => {
    orgLookup.current = null;
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(404);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('enqueues a job and returns 202 with the jobId on success', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, confirmEmail: 'admin@breeze.test' }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('accepted');
    expect(body.jobId).toBe(`tenant-erasure-${ORG_ID}`);
    expect(body.orgId).toBe(ORG_ID);
    expect(body.orgName).toBe('Acme Inc');
    expect(enqueueMock).toHaveBeenCalledWith({
      orgId: ORG_ID,
      requestId: '55555555-5555-4555-8555-555555555555',
      performedBy: 'admin-1',
      performedByEmail: 'admin@breeze.test',
      source: 'platform_admin',
    });
    expect(createAuditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.erasure.enqueued',
        resourceId: ORG_ID,
        resourceName: 'Acme Inc',
      }),
    );
  });

  it('treats confirmEmail comparison as case-insensitive', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/tenant-erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orgId: ORG_ID,
        confirmEmail: 'ADMIN@breeze.TEST',
      }),
    });
    expect(res.status).toBe(202);
  });
});

describe('POST /admin/tenant-erasure/withdraw', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const withdraw = (auth: FakeAuth | null, body: unknown = { orgId: ORG_ID }) => buildApp(auth).request('/admin/tenant-erasure/withdraw', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it.each([
    ['withdrawn', { withdrawn: [{ id: 'r-1' }], begun: false }, 200, { status: 'withdrawn', requestIds: ['r-1'], message: expect.stringMatching(/Nothing was deleted/) }],
    ['withdrawn after an earlier one was interrupted', { withdrawn: [{ id: 'r-1' }], begun: false, partlyErased: true }, 200, { status: 'withdrawn', message: expect.stringMatching(/may be deleted already/) }],
    ['called for by the state of the organization', { withdrawn: [], begun: false, bySystem: true }, 409, { code: 'ERASURE_BY_SYSTEM' }],
    ['begun already', { withdrawn: [], begun: true }, 409, { code: 'ERASURE_BEGUN', error: expect.stringMatching(/may be deleted already/) }],
    ['never confirmed', { withdrawn: [], begun: false }, 404, { code: 'NO_OPEN_ERASURE' }],
  ])('answers clearly for an erasure that is %s', async (_name, outcome, status, body) => {
    withdrawMock.mockResolvedValueOnce(outcome);
    const res = await withdraw(platformAdminAuth);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject(body);
    expect(withdrawMock).toHaveBeenCalledExactlyOnceWith(ORG_ID, expect.objectContaining({
      actorId: 'admin-1', actorEmail: 'admin@breeze.test', why: 'withdrawn_by_admin',
    }));
  });

  it.each([
    ['is not a platform admin', partnerAdminAuth],
    ['has no second factor', platformAdminAuthNoMfa],
  ])('refuses a caller who %s', async (_name, auth) => {
    expect((await withdraw(auth)).status).toBe(403);
    expect(withdrawMock).not.toHaveBeenCalled();
  });

  it('refuses an id that is not one', async () => {
    expect((await withdraw(platformAdminAuth, { orgId: 'x' })).status).toBe(400);
    expect(withdrawMock).not.toHaveBeenCalled();
  });
});
