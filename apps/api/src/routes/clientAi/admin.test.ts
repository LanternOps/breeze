import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const {
  dbSelectMock,
  dbInsertMock,
  dbDeleteMock,
  dbExecuteMock,
  writeRouteAuditMock,
  getOrgPolicyMock,
  txEvents,
  testAuth,
  busyPatterns,
  env,
} = vi.hoisted(() => ({
  env: { CLIENT_AI_ENTRA_CLIENT_ID: '00000000-aaaa-bbbb-cccc-000000000001' },
  dbSelectMock: vi.fn(),
  dbInsertMock: vi.fn(),
  dbDeleteMock: vi.fn(),
  dbExecuteMock: vi.fn(),
  writeRouteAuditMock: vi.fn(),
  getOrgPolicyMock: vi.fn(),
  /** Savepoint boundaries, recorded beside the statements a test cares about. */
  txEvents: [] as string[],
  /** Org-scope caller overrides; `null` keeps the default partner-scope caller. */
  testAuth: { ceiling: null as null | { allowedSiteIds?: string[]; allowedDeviceIds?: string[] } },
  /** Custom-rule patterns whose check is refused as though the turn's probe budget were spent. */
  busyPatterns: new Set<string>(),
}));

// The probe budget is shared by everything in one event-loop turn, so a
// route test cannot spend it on demand. Patterns in `busyPatterns` get the
// refusal the shared schema adds when the budget is spent.
vi.mock('@breeze/shared/validators', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/validators')>();
  return {
    ...actual,
    dlpConfigSchema: actual.dlpConfigSchema.superRefine((config, ctx) => {
      config.customRules.forEach((rule, index) => {
        if (!busyPatterns.has(rule.pattern)) return;
        ctx.addIssue({
          code: 'custom',
          message: 'unsafe or invalid pattern: pattern_check_budget_exceeded',
          params: { patternCheck: 'pattern_check_budget_exceeded' },
          path: ['customRules', index, 'pattern'],
        });
      });
    }),
  };
});

// Accessible org for the partner-scoped test auth context. Literal because
// vi.mock factories are hoisted.
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    if (!c.req.header('authorization')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('auth', testAuth.ceiling === null
      ? {
        scope: 'partner',
        partnerId: 'f0f0f0f0-1111-4222-8333-444455556666',
        orgId: null,
        accessibleOrgIds: ['0c0c0c0c-1111-4222-8333-444455556666'],
        user: { id: 'ce11ce11-1111-4222-8333-444455556666', email: 'msp@example.com' },
      }
      : {
        scope: 'organization',
        partnerId: 'f0f0f0f0-1111-4222-8333-444455556666',
        orgId: '0c0c0c0c-1111-4222-8333-444455556666',
        accessibleOrgIds: ['0c0c0c0c-1111-4222-8333-444455556666'],
        user: { id: 'ce11ce11-1111-4222-8333-444455556666', email: 'msp@example.com' },
        ...testAuth.ceiling,
      });
    return next();
  }),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  // A request carrying `x-test-mfa: missing` stands in for a session without MFA.
  requireMfa: vi.fn(() => (c: any, next: any) => (
    c.req.header('x-test-mfa') === 'missing' ? c.json({ error: 'MFA required' }, 403) : next()
  )),
}));

vi.mock('../../config/env', () => ({
  get CLIENT_AI_ENTRA_CLIENT_ID() { return env.CLIENT_AI_ENTRA_CLIENT_ID; },
}));

vi.mock('../../db', () => ({
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: async (fn: () => Promise<unknown>) => {
    txEvents.push('tx:open');
    try {
      return await fn();
    } finally {
      txEvents.push('tx:close');
    }
  },
  assertInTransaction: vi.fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: dbSelectMock, insert: dbInsertMock, delete: dbDeleteMock, execute: dbExecuteMock },
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: writeRouteAuditMock }));
vi.mock('../../services/clientAiPolicy', () => ({ getOrgPolicy: getOrgPolicyMock }));

import { clientAiAdminRoutes } from './admin';

const ORG_ID = '0c0c0c0c-1111-4222-8333-444455556666';
const OTHER_ORG_ID = '9d9d9d9d-1111-4222-8333-444455556666'; // not accessible
const TID = '6f4f4f4f-1111-4222-8333-444455556666';

const MAPPING_ROW = {
  id: 'a1a1a1a1-1111-4222-8333-444455556666',
  orgId: ORG_ID,
  entraTenantId: TID,
  createdAt: new Date(),
  updatedAt: new Date(),
  aiForOfficeEnabled: true,
};

function selectChain(rows: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(rows)) })),
    })),
  };
}

function buildApp() {
  const app = new Hono();
  app.route('/client-ai/admin', clientAiAdminRoutes);
  return app;
}

const AUTHED = { Authorization: 'Bearer token', 'Content-Type': 'application/json' };

beforeEach(() => {
  vi.clearAllMocks();
  busyPatterns.clear();
  txEvents.length = 0;
  testAuth.ceiling = null;
  env.CLIENT_AI_ENTRA_CLIENT_ID = '00000000-aaaa-bbbb-cccc-000000000001';
  dbExecuteMock.mockImplementation(async () => []);
  dbSelectMock.mockImplementation(() => selectChain([MAPPING_ROW]));
  dbInsertMock.mockImplementation(() => ({
    values: vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([MAPPING_ROW])),
      })),
    })),
  }));
  dbDeleteMock.mockImplementation(() => ({
    where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([MAPPING_ROW])) })),
  }));
});

describe('client-ai admin — tenant mapping', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`);
    expect(res.status).toBe(401);
  });

  it('404s when the caller partner has AI for Office disabled', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ aiForOfficeEnabled: false }]));
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      headers: AUTHED,
    });
    expect(res.status).toBe(404);
    // An older page knows the sentence only, so it stays; the code says which switch it is.
    expect(await res.json()).toEqual({ error: 'Breeze AI for Office is not enabled', code: 'client_ai_partner_not_enabled' });
  });

  it('404s with a code of its own when the server has no app registration', async () => {
    env.CLIENT_AI_ENTRA_CLIENT_ID = '';
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, { headers: AUTHED });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Breeze AI for Office is not enabled', code: 'client_ai_not_configured' });
  });

  it('404s for an org outside the caller scope (no existence oracle)', async () => {
    const res = await buildApp().request(
      `/client-ai/admin/orgs/${OTHER_ORG_ID}/tenant-mapping`,
      { headers: AUTHED }
    );
    expect(res.status).toBe(404);
  });

  it('GET returns the mapping when present', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      headers: AUTHED,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mapping).toMatchObject({ orgId: ORG_ID, entraTenantId: TID });
  });

  it('GET returns mapping: null when absent', async () => {
    // First db.select is the partner entitlement gate; second is the mapping lookup.
    dbSelectMock
      .mockImplementationOnce(() => selectChain([{ aiForOfficeEnabled: true }]))
      .mockImplementationOnce(() => selectChain([]));
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      headers: AUTHED,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).mapping).toBeNull();
  });

  it('PUT rejects a non-GUID tenant id with 400', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ entraTenantId: 'contoso.onmicrosoft.com' }),
    });
    expect(res.status).toBe(400);
  });

  it('PUT upserts the mapping and audits', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ entraTenantId: TID }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).mapping).toMatchObject({ entraTenantId: TID });
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'client_ai.tenant_mapping.upsert',
        resourceType: 'client_ai_tenant_mapping',
      })
    );
  });

  // Org merge race (portal registration W4, plan D8 / OD7): the PUT can create
  // the org's mapping, which no FOR UPDATE can lock in advance, so it takes the
  // per-org portal Entra lock a merge holds, in the upsert's own savepoint.
  it('PUT takes the per-org portal Entra lock inside the upsert savepoint, before the upsert', async () => {
    dbExecuteMock.mockImplementation(async () => {
      txEvents.push('lock');
      return [];
    });
    dbInsertMock.mockImplementation(() => {
      txEvents.push('upsert');
      return {
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([MAPPING_ROW])) })),
        })),
      };
    });

    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ entraTenantId: TID }),
    });

    expect(res.status).toBe(200);
    expect(txEvents).toEqual(['tx:open', 'lock', 'upsert', 'tx:close']);
    const lock = new PgDialect().sqlToQuery(dbExecuteMock.mock.calls[0]![0] as never);
    expect(lock.sql).toBe(`SELECT pg_advisory_xact_lock(hashtext('portal-entra-org:' || $1::uuid::text))`);
    expect(lock.params).toEqual([ORG_ID]);
  });

  it('PUT maps a DrizzleQueryError-wrapped tenant-uniqueness violation to 409 tenant_already_mapped', async () => {
    // DrizzleQueryError shape: generic outer error, real PostgresError (with
    // code + constraint_name) on .cause — mirrors what postgres.js + Drizzle
    // actually produce. Note this fixture is the same one-level depth the old
    // hand-rolled `.cause?.code` check also handled; the constraint-name
    // discrimination this PR adds is what the NEXT test actually guards.
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint_name: 'client_ai_tenant_mappings_tenant_uniq',
    });
    const drizzleErr = Object.assign(new Error('Failed query: insert into "client_ai_tenant_mappings" ...'), {
      cause: pgErr,
    });
    dbInsertMock.mockImplementation(() => ({
      values: vi.fn(() => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(() => Promise.reject(drizzleErr)),
        })),
      })),
    }));
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ entraTenantId: TID }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'tenant_already_mapped' });
  });

  it('PUT does NOT map a 23505 on a different constraint to 409 — it propagates', async () => {
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint_name: 'client_ai_tenant_mappings_pkey',
    });
    const drizzleErr = Object.assign(new Error('Failed query: insert into "client_ai_tenant_mappings" ...'), {
      cause: pgErr,
    });
    dbInsertMock.mockImplementation(() => ({
      values: vi.fn(() => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(() => Promise.reject(drizzleErr)),
        })),
      })),
    }));
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ entraTenantId: TID }),
    });
    // Not the deliberately-opaque 409 mapping; the raw error surfaces instead.
    expect(res.status).toBe(500);
  });

  it('DELETE removes the mapping and audits', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/tenant-mapping`, {
      method: 'DELETE',
      headers: AUTHED,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).mapping).toBeNull();
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'client_ai.tenant_mapping.delete' })
    );
  });
});

describe('client-ai admin — policy', () => {
  it('GET returns the effective policy (defaults when no row)', async () => {
    getOrgPolicyMock.mockResolvedValue({
      orgId: ORG_ID,
      enabled: false,
      userAccess: 'all',
      selectedUserIds: [],
      allowedProviders: ['anthropic'],
      writeMode: 'readwrite',
      dlpConfig: {},
      dailyBudgetCents: null,
      monthlyBudgetCents: null,
      perUserMessagesPerMinute: 10,
      orgMessagesPerHour: 500,
      retentionDays: null,
      branding: {},
    });
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      headers: AUTHED,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.policy).toMatchObject({ enabled: false, allowedProviders: ['anthropic'] });
  });

  it('GET names the organization whose policy it is', async () => {
    getOrgPolicyMock.mockResolvedValue({ orgId: ORG_ID });
    dbSelectMock.mockImplementation(() => selectChain([{ aiForOfficeEnabled: true, name: 'Contoso Accounting' }]));
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, { headers: AUTHED });
    expect((await res.json()).orgName).toBe('Contoso Accounting');
  });

  it.each([
    ['perUserMessagesPerMinute', 0], ['perUserMessagesPerMinute', 601], ['orgMessagesPerHour', 0],
    ['orgMessagesPerHour', 100_001], ['dailyBudgetCents', -1], ['monthlyBudgetCents', -1],
    ['dailyBudgetCents', 2_147_483_648], ['monthlyBudgetCents', 2_147_483_648],
    ['retentionDays', 0], ['retentionDays', 3651], ['perUserMessagesPerMinute', null],
  ])('PUT answers 400 for %s = %s and writes nothing', async (field, value) => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ [field]: value }),
    });
    expect(res.status).toBe(400);
    expect(dbInsertMock).not.toHaveBeenCalled();
  });

  it('PUT rejects unknown fields (strict schema)', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ enabled: true, surprise: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it('PUT upserts provided knobs only and audits the changed keys', async () => {
    getOrgPolicyMock.mockResolvedValue({ orgId: ORG_ID, enabled: true });
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ enabled: true, writeMode: 'readonly', dailyBudgetCents: 500 }),
    });
    expect(res.status).toBe(200);
    expect(dbInsertMock).toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'client_ai.policy.update',
        details: expect.objectContaining({
          changedKeys: expect.arrayContaining(['enabled', 'writeMode', 'dailyBudgetCents']),
        }),
      })
    );
  });

  it('PUT /client-ai/admin/orgs/:orgId/policy with allowedModels → 400 naming office_chat; nothing is written', async () => {
    for (const allowedModels of [['x'], [], null]) {
      const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
        method: 'PUT',
        headers: AUTHED,
        body: JSON.stringify({ enabled: true, allowedModels }),
      });
      expect(res.status).toBe(400);
      const text = JSON.stringify(await res.json());
      expect(text).toContain('allowedModels');
      expect(text).toContain('office_chat');
    }
    expect(dbInsertMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  const customRule = (pattern: string, n = 1) => ({
    id: `0b8f8f54-5555-4222-8333-${String(n).padStart(12, '0')}`,
    name: `rule ${n}`,
    pattern,
    action: 'redact',
  });

  it('PUT answers 503 with Retry-After when pattern checks are refused only for a spent probe budget; nothing is written', async () => {
    busyPatterns.add('EMP-[0-9]{6}');
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ dlpConfig: { customRules: [customRule('EMP-[0-9]{6}')] } }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(await res.json()).toMatchObject({ code: 'pattern_check_busy' });
    expect(dbInsertMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('PUT still answers 400 when a spent-budget refusal comes with a pattern refused outright', async () => {
    busyPatterns.add('EMP-[0-9]{6}');
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ dlpConfig: { customRules: [customRule('EMP-[0-9]{6}'), customRule('(a+)+$', 2)] } }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('Retry-After')).toBeNull();
    expect(dbInsertMock).not.toHaveBeenCalled();
  });

  it('PUT persists writeApproval and audits it as a changed key', async () => {
    getOrgPolicyMock.mockResolvedValue({ orgId: ORG_ID, enabled: true });
    const valuesMock = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([MAPPING_ROW])),
      })),
    }));
    dbInsertMock.mockImplementation(() => ({ values: valuesMock }));

    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ writeApproval: 'allow_auto' }),
    });

    expect(res.status).toBe(200);
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ writeApproval: 'allow_auto' })
    );
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({
          changedKeys: expect.arrayContaining(['writeApproval']),
        }),
      })
    );
  });

  it('PUT rejects an invalid writeApproval value (400)', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/policy`, {
      method: 'PUT',
      headers: AUTHED,
      body: JSON.stringify({ writeApproval: 'force_auto' }),
    });
    expect(res.status).toBe(400);
  });

  it('404s policy routes for an inaccessible org', async () => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${OTHER_ORG_ID}/policy`, {
      headers: AUTHED,
    });
    expect(res.status).toBe(404);
  });
});

describe('client-ai admin — transcript retention preview (#4342 W4)', () => {
  const dialect = new PgDialect();
  const previewUrl = (orgId: string, qs: string) =>
    `/client-ai/admin/orgs/${orgId}/policy/transcript-retention-preview${qs}`;

  it.each([
    ['days=0', '?days=0'],
    ['days=abc', '?days=abc'],
    ['missing days', ''],
    ['days above 3650', '?days=3651'],
    ['fractional days', '?days=1.5'],
  ])('400s %s and counts nothing', async (_n, qs) => {
    const res = await buildApp().request(previewUrl(ORG_ID, qs), { headers: AUTHED });
    expect(res.status).toBe(400);
    expect(dbExecuteMock).not.toHaveBeenCalled();
  });

  it("counts the org's client sessions at window N, with enforced:false", async () => {
    dbExecuteMock.mockResolvedValueOnce([{ n: 4 }]);
    const res = await buildApp().request(previewUrl(ORG_ID, '?days=30'), { headers: AUTHED });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ eligible: 4, capped: false, enforced: false });
    expect(dbExecuteMock).toHaveBeenCalledTimes(1);
    const q = dialect.sqlToQuery(dbExecuteMock.mock.calls[0]![0]);
    // The CLIENT predicate (type IN the client types), not the technician one.
    expect(q.sql).toContain('ai_sessions.type IN (');
    expect(q.sql).not.toContain('NOT IN');
    expect(q.params).toContain(ORG_ID);
  });

  it('404s an org outside the caller scope and counts nothing (no existence oracle)', async () => {
    const res = await buildApp().request(previewUrl(OTHER_ORG_ID, '?days=30'), { headers: AUTHED });
    expect(res.status).toBe(404);
    expect(dbExecuteMock).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests', async () => {
    const res = await buildApp().request(previewUrl(ORG_ID, '?days=30'));
    expect(res.status).toBe(401);
  });
});

describe('client-ai admin organization-wide settings', () => {
  const WRITES = [
    ['PUT', 'tenant-mapping', { entraTenantId: TID }],
    ['DELETE', 'tenant-mapping', undefined],
    ['PUT', 'policy', { enabled: true }],
  ] as const;

  it.each([
    [{ allowedSiteIds: ['11111111-1111-4111-8111-111111111111'] }],
    [{ allowedSiteIds: [] }],
    [{ allowedDeviceIds: ['22222222-2222-4222-8222-222222222222'] }],
  ])('refuses mapping and policy writes from a restricted organization user %j', async (ceiling) => {
    testAuth.ceiling = ceiling;
    for (const [method, path, body] of WRITES) {
      dbInsertMock.mockClear();
      dbDeleteMock.mockClear();
      const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/${path}`, {
        method, headers: AUTHED, body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(dbInsertMock).not.toHaveBeenCalled();
      expect(dbDeleteMock).not.toHaveBeenCalled();
    }
  });

  it('allows mapping and policy writes from an unrestricted organization user', async () => {
    testAuth.ceiling = {};
    getOrgPolicyMock.mockResolvedValue({ enabled: true });
    for (const [method, path, body] of WRITES) {
      const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/${path}`, {
        method, headers: AUTHED, body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(200);
    }
  });

  it.each(WRITES)('requires MFA for %s %s', async (method, path, body) => {
    const res = await buildApp().request(`/client-ai/admin/orgs/${ORG_ID}/${path}`, {
      method, headers: { ...AUTHED, 'x-test-mfa': 'missing' }, body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(403);
    expect(dbInsertMock).not.toHaveBeenCalled();
    expect(dbDeleteMock).not.toHaveBeenCalled();
  });
});
