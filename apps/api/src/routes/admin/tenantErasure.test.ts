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

const { createRequestMock } = vi.hoisted(() => ({
  createRequestMock: vi.fn(async (_input: unknown) => ({ id: '55555555-5555-4555-8555-555555555555' })),
}));

vi.mock('../../services/orgJobRequests', () => ({
  createOrgJobRequest: createRequestMock,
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
      kind: 'tenant_erasure',
      subjectOrgId: ORG_ID,
      requestedBy: 'admin-1',
      basis: 'platform_admin',
      confirmation: 'admin@breeze.test',
    });
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID,
      requestId: '55555555-5555-4555-8555-555555555555',
    }));
    expect(createRequestMock.mock.invocationCallOrder[0]!).toBeLessThan(enqueueMock.mock.invocationCallOrder[0]!);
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
    expect(body.jobId).toBe('mock-job-id');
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
