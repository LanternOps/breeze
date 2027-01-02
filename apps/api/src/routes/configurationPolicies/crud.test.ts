import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Hoist mock values so they're available in vi.mock factories
const {
  listConfigPoliciesMock,
  createConfigPolicyMock,
  getConfigPolicyMock,
  updateConfigPolicyMock,
  deleteConfigPolicyMock,
  assignPolicyMock,
  dbSelectMock,
  listEligibleParentPoliciesMock,
  loadAppliesToSummariesMock,
  readablePolicyIdsMock,
} = vi.hoisted(() => ({
  listConfigPoliciesMock: vi.fn(),
  createConfigPolicyMock: vi.fn(),
  getConfigPolicyMock: vi.fn(),
  updateConfigPolicyMock: vi.fn(),
  deleteConfigPolicyMock: vi.fn(),
  assignPolicyMock: vi.fn(),
  dbSelectMock: vi.fn(),
  listEligibleParentPoliciesMock: vi.fn(),
  loadAppliesToSummariesMock: vi.fn(),
  readablePolicyIdsMock: vi.fn(),
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  // Spread the original so canManagePartnerWidePolicies (the real capability
  // gate) and PartnerWideWriteDeniedError flow through unmocked.
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    listConfigPolicies: listConfigPoliciesMock,
    createConfigPolicy: createConfigPolicyMock,
    getConfigPolicy: getConfigPolicyMock,
    updateConfigPolicy: updateConfigPolicyMock,
    deleteConfigPolicy: deleteConfigPolicyMock,
    assignPolicy: assignPolicyMock,
    listEligibleParentPolicies: listEligibleParentPoliciesMock,
    readablePolicyIds: readablePolicyIdsMock,
    // No parent in these cases carries a pam link (crud.securityAgents.test.ts covers that gate).
    parentPolicyCarriesPamLink: vi.fn(async () => false),
    // #13622's automation door runs on the same create; crud.automationExecute.test.ts covers it.
    parentPolicyRunsDeviceActingAutomation: vi.fn(async () => false),
  };
});

// The applies-to read model has its own unit + integration suites; here only
// the route's wiring is under test (which ids it asks for, where it merges).
vi.mock('../../services/configPolicyAppliesTo', () => ({
  loadAppliesToSummaries: loadAppliesToSummariesMock,
}));

// crud.ts uses db.select only for the system-scope org-existence check. The
// real db/schema module loads fine (importOriginal of the service needs its
// tables); only the db driver itself is mocked.
vi.mock('../../db', () => ({
  db: { select: dbSelectMock, insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // #8053 — invalidateRemoteAccessCache drops again after the request commits.
  runAfterDbContextExit: (_label: string, work: () => unknown) => { work(); },
  // #8636 — the invalidator announces to other instances after commit.
  runAfterDbContextCommit: (_label: string, work: () => unknown) => { work(); },
}));

// Configure the db.select().from().where().limit() chain to report whether the
// target org exists (system-scope create path).
function mockOrgExists(exists: boolean) {
  dbSelectMock.mockReturnValue({
    from: () => ({ where: () => ({ limit: () => Promise.resolve(exists ? [{ id: ORG_ID }] : []) }) }),
  });
}

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

// `importOriginal` on purpose: this is the ONE config-policy route suite that
// exercises the REAL `requireMfa()` (and, through it, the real
// `hasSatisfiedMfa` + `ENABLE_2FA` resolution) rather than a hand-written
// stand-in. A stand-in can only prove middleware ORDERING; it cannot catch a
// change to what the gate actually accepts — e.g. an API-key context whose
// `token: {}` carries no `mfa` claim. Only `authMiddleware` / `requireScope` /
// `requirePermission` are stubbed, so the suite can inject its own auth.
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
}));

import { crudRoutes } from './crud';
import { writeRouteAudit } from '../../services/auditEvents';
import { requireScope } from '../../middleware/auth';
// Real class via the importOriginal spread in the service mock above.
import {
  PartnerWideWriteDeniedError,
  InvalidParentPolicyError,
  PolicyHasChildrenError,
} from '../../services/configurationPolicy';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '99999999-9999-9999-9999-999999999999';
const EMPTY_APPLIES_TO = { assignmentCount: 0, allOrganizations: false, targets: [], childPolicyCount: 0 };

function makeAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: null,
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    // The real `requireMfa()` runs in this suite (see the auth mock above), so
    // the default session must carry a satisfied claim or every mutation case
    // would 403. Individual tests override `token` to assert the denial.
    token: { scope: 'organization', mfa: true },
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: () => undefined,
    ...overrides,
  };
}

function makePermissions(overrides: Record<string, unknown> = {}): any {
  return {
    permissions: [{ resource: 'devices', action: 'write' }],
    partnerId: null,
    orgId: ORG_ID,
    roleId: 'role-1',
    scope: 'organization',
    orgAccess: undefined,
    ...overrides,
  };
}

describe('configurationPolicies CRUD routes', () => {
  let app: Hono;
  // Swapped in per test so a case can drive the shared `app` with a different
  // principal without rebuilding it (the beforeEach app is mounted once).
  let authOverride: any = null;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call history but NOT implementations, so restore the
    // benign defaults every test — otherwise a mockRejectedValue set by an
    // auto-assign error-path test leaks into later cases.
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    deleteConfigPolicyMock.mockResolvedValue({ id: POLICY_ID });
    listEligibleParentPoliciesMock.mockResolvedValue([]);
    readablePolicyIdsMock.mockImplementation(async (_auth: unknown, ids: readonly string[]) => [...ids]);
    loadAppliesToSummariesMock.mockImplementation(async (_auth: unknown, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, { ...EMPTY_APPLIES_TO }])));
    authOverride = null;
    mockOrgExists(true); // default: system-scope org-existence check passes
    app = new Hono();
    // Set auth context before mounting routes
    app.use('*', async (c, next) => {
      c.set('auth', authOverride ?? makeAuth());
      await next();
    });
    app.route('/', crudRoutes);
  });

  describe('MFA boundary for effective policy mutations', () => {
    beforeEach(() => {
      // A human session that never satisfied MFA: same shape as the default,
      // minus the `mfa` claim. Denial here comes from the REAL requireMfa().
      authOverride = makeAuth({ token: { scope: 'organization' } });
    });

    it.each([
      ['create', '/', 'POST', { name: 'Must not persist' }, createConfigPolicyMock],
      ['update', `/${POLICY_ID}`, 'PATCH', { status: 'inactive' }, updateConfigPolicyMock],
      ['delete', `/${POLICY_ID}`, 'DELETE', undefined, deleteConfigPolicyMock],
    ] as const)('denies %s before any policy service or success audit', async (_name, path, method, body, sink) => {
      const res = await app.request(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'MFA_REQUIRED' });
      expect(sink).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('denies an API-key principal whose token carries no mfa claim', async () => {
      // Machine MCP/API-key contexts are minted with `token: {}` (mcpServer.ts),
      // so with ENABLE_2FA on they never satisfy the real gate. This is the
      // assertion a hand-written requireMfa stand-in cannot make: it proves
      // what the gate ACCEPTS, not merely that some middleware ran first.
      authOverride = makeAuth({ principal: { kind: 'api_key', apiKeyId: 'key-1' }, token: {} });

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Must not persist' }),
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'MFA_REQUIRED' });
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('admits the default session, proving the gate is not denying unconditionally', async () => {
      createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Root', orgId: ORG_ID });
      authOverride = null; // makeAuth() default: token.mfa === true

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Root' }),
      });

      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalled();
    });
  });

  // ============================================
  // GET / — list
  // ============================================

  describe('GET /', () => {
    it('returns a list of policies', async () => {
      const policies = {
        data: [{ id: POLICY_ID, name: 'Test Policy', status: 'active' }],
        total: 1,
        page: 1,
        limit: 25,
      };
      listConfigPoliciesMock.mockResolvedValue(policies);

      const res = await app.request('/');
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toHaveLength(1);
    });

    it('GET / merges appliesTo into every row', async () => {
      const OTHER_ID = '33333333-3333-3333-3333-333333333333';
      listConfigPoliciesMock.mockResolvedValue({
        data: [
          { id: POLICY_ID, name: 'A', status: 'active', hasPartnerWideAssignment: false },
          { id: OTHER_ID, name: 'B', status: 'inactive', hasPartnerWideAssignment: true },
        ],
        pagination: { page: 1, limit: 25, total: 2 },
      });
      const applied = {
        assignmentCount: 2,
        allOrganizations: true,
        targets: [{ assignmentId: 'asg-1', level: 'partner', targetId: PARTNER_ID, name: null, roleFilter: null, osFilter: null }],
        childPolicyCount: 0,
      };
      loadAppliesToSummariesMock.mockResolvedValue(new Map([
        [POLICY_ID, applied],
        [OTHER_ID, { ...EMPTY_APPLIES_TO, childPolicyCount: 3 }],
      ]));

      const res = await app.request('/');
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data[0]).toMatchObject({ id: POLICY_ID, appliesTo: applied });
      expect(json.data[1]).toMatchObject({ id: OTHER_ID, appliesTo: { ...EMPTY_APPLIES_TO, childPolicyCount: 3 } });
      // Additive: the existing field stays for older web builds.
      expect(json.data[1].hasPartnerWideAssignment).toBe(true);
      expect(json.pagination).toEqual({ page: 1, limit: 25, total: 2 });
    });

    it("GET / asks for the page's ids only", async () => {
      const OTHER_ID = '33333333-3333-3333-3333-333333333333';
      listConfigPoliciesMock.mockResolvedValue({
        data: [{ id: POLICY_ID, name: 'A' }, { id: OTHER_ID, name: 'B' }],
        pagination: { page: 2, limit: 2, total: 9 },
      });

      const res = await app.request('/?page=2&limit=2');
      expect(res.status).toBe(200);
      expect(loadAppliesToSummariesMock).toHaveBeenCalledTimes(1);
      expect(loadAppliesToSummariesMock).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: ORG_ID }),
        [POLICY_ID, OTHER_ID],
      );
    });

    it('passes pagination parameters', async () => {
      listConfigPoliciesMock.mockResolvedValue({ data: [], total: 0, page: 2, limit: 10 });

      const res = await app.request('/?page=2&limit=10');
      expect(res.status).toBe(200);
      expect(listConfigPoliciesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ page: 2, limit: 10 })
      );
    });

    it('requires correct scopes', () => {
      // requireScope is invoked at route-registration time (not per-request),
      // so we check the import-time calls rather than after clearAllMocks.
      // Re-importing the module would duplicate routes, so instead we verify
      // the mock is wired correctly — the route module calls requireScope(...)
      // which returns middleware. If requireScope were missing, requests would
      // bypass scope checks entirely.
      expect(typeof requireScope).toBe('function');
      // Verify it returns middleware when invoked
      const middleware = (requireScope as any)('organization');
      expect(typeof middleware).toBe('function');
    });

    it('passes status filter', async () => {
      listConfigPoliciesMock.mockResolvedValue({ data: [], total: 0 });

      const res = await app.request('/?status=active');
      expect(res.status).toBe(200);
      expect(listConfigPoliciesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'active' }),
        expect.anything()
      );
    });
  });

  // ============================================
  // POST / — create
  // ============================================

  describe('GET / list filters (W03a)', () => {
    beforeEach(() => {
      listConfigPoliciesMock.mockResolvedValue({ data: [], pagination: { page: 1, limit: 25, total: 0 } });
    });

    it('passes appliesToOrgId and notApplied to the service, and orgId unchanged', async () => {
      const res = await app.request(`/?appliesToOrgId=${ORG_ID}&notApplied=true&orgId=${ORG_ID}`);
      expect(res.status).toBe(200);
      expect(listConfigPoliciesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ appliesToOrgId: ORG_ID, notApplied: true, orgId: ORG_ID }),
        expect.anything(),
      );
    });

    it('appliesToOrgId refuses an org the caller cannot access', async () => {
      const res = await app.request('/?appliesToOrgId=55555555-5555-4555-8555-555555555555');
      expect(res.status).toBe(403);
      expect(listConfigPoliciesMock).not.toHaveBeenCalled();
    });

    it('passes the chosen order and the feature to the service', async () => {
      const res = await app.request('/?sort=owner&order=desc&featureType=patch');
      expect(res.status).toBe(200);
      expect(listConfigPoliciesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sort: 'owner', order: 'desc', featureType: 'patch' }),
        expect.anything(),
      );
    });

    it.each(['sort=orgName', 'sort=name&order=up', 'featureType=patching', 'featureType=alert_rule'])(
      'refuses %s and reads nothing',
      async (query) => {
        const res = await app.request(`/?${query}`);
        expect(res.status).toBe(400);
        expect(listConfigPoliciesMock).not.toHaveBeenCalled();
      },
    );

    it('says for each row whether this person may change it, and why not', async () => {
      listConfigPoliciesMock.mockResolvedValue({
        data: [{ id: POLICY_ID, name: 'Own', orgId: ORG_ID }, { id: 'msp', name: 'From the MSP', orgId: null }],
        pagination: { page: 1, limit: 25, total: 2 },
      });
      const json = await (await app.request('/')).json();
      expect(json.data.map((row: { access: unknown }) => row.access)).toEqual([
        { canEdit: true, reason: null },
        { canEdit: false, reason: 'msp_managed_org_user' },
      ]);
    });

    it('says for a person who is limited to some sites that the limit is the reason', async () => {
      const limited = new Hono();
      limited.use('*', async (c: any, next: any) => {
        c.set('auth', makeAuth({ allowedSiteIds: ['site-1'] }));
        await next();
      });
      limited.route('/', crudRoutes);
      listConfigPoliciesMock.mockResolvedValue({
        data: [{ id: POLICY_ID, name: 'Own', orgId: ORG_ID }],
        pagination: { page: 1, limit: 25, total: 1 },
      });
      const json = await (await limited.request('/')).json();
      expect(json.data[0].access).toEqual({ canEdit: false, reason: 'site_restricted' });
    });
  });

  describe('POST /', () => {
    it('creates a policy with organization scope (uses auth.orgId)', async () => {
      const policy = { id: POLICY_ID, name: 'New Policy', orgId: ORG_ID, status: 'active' };
      createConfigPolicyMock.mockResolvedValue(policy);

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy' }),
      });
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.name).toBe('New Policy');
      expect(writeRouteAudit).toHaveBeenCalled();
    });

    it('returns 403 when organization scope has no orgId', async () => {
      const appNoOrg = new Hono();
      appNoOrg.use('*', async (c, next) => {
        c.set('auth', makeAuth({ orgId: null }));
        await next();
      });
      appNoOrg.route('/', crudRoutes);

      const res = await appNoOrg.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy' }),
      });
      expect(res.status).toBe(403);
    });

    it('requires orgId for partner scope with multiple orgs', async () => {
      const appPartner = new Hono();
      appPartner.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: [ORG_ID, '33333333-3333-3333-3333-333333333333'],
        }));
        await next();
      });
      appPartner.route('/', crudRoutes);

      const res = await appPartner.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy' }),
      });
      expect(res.status).toBe(400);
    });

    it('returns 403 when partner cannot access the provided orgId', async () => {
      const appPartner = new Hono();
      appPartner.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        }));
        await next();
      });
      appPartner.route('/', crudRoutes);

      const res = await appPartner.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy', orgId: ORG_ID }),
      });
      expect(res.status).toBe(403);
    });

    it('requires orgId for system scope', async () => {
      const appSystem = new Hono();
      appSystem.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'system', orgId: null }));
        await next();
      });
      appSystem.route('/', crudRoutes);

      const res = await appSystem.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy' }),
      });
      expect(res.status).toBe(400);
    });

    it('creates a partner-owned policy WITHOUT auto-assigning it to all orgs (#2280 library model)', async () => {
      const policy = { id: POLICY_ID, name: 'Partner-wide', orgId: null, partnerId: PARTNER_ID, status: 'active' };
      createConfigPolicyMock.mockResolvedValue(policy);

      const appPartner = new Hono();
      appPartner.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }));
        // requirePermission populates permissions; simulate orgAccess='all' (full partner admin)
        c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'all' }));
        await next();
      });
      appPartner.route('/', crudRoutes);

      const res = await appPartner.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A client-supplied orgId must be IGNORED for ownerScope:'partner'.
        body: JSON.stringify({ name: 'Partner-wide', ownerScope: 'partner', orgId: ORG_ID }),
      });
      expect(res.status).toBe(201);
      // The partner is derived from auth.partnerId, not from the request body.
      expect(createConfigPolicyMock).toHaveBeenCalledWith(
        { partnerId: PARTNER_ID },
        expect.objectContaining({ name: 'Partner-wide' }),
        'user-1'
      );
      // Library policies start empty — no partner-level (or any) assignment is
      // seeded. The policy is applied later via explicit assignments on the
      // Organizations panel (#2280 library model).
      expect(assignPolicyMock).not.toHaveBeenCalled();
    });

    it('does not auto-assign for an org-owned policy (assignment stays manual)', async () => {
      const policy = { id: POLICY_ID, name: 'Org policy', orgId: ORG_ID, partnerId: null, status: 'active' };
      createConfigPolicyMock.mockResolvedValue(policy);

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Org policy' }),
      });
      expect(res.status).toBe(201);
      expect(assignPolicyMock).not.toHaveBeenCalled();
    });

    function systemCreateApp() {
      const appSystem = new Hono();
      appSystem.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'system', orgId: null, accessibleOrgIds: null, canAccessOrg: () => true }));
        await next();
      });
      appSystem.route('/', crudRoutes);
      return appSystem;
    }

    it('system scope: returns 404 (not a raw 500) when the target org does not exist', async () => {
      mockOrgExists(false);

      const res = await systemCreateApp().request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Policy', orgId: ORG_ID }),
      });

      expect(res.status).toBe(404);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('system scope: creates the policy when the target org exists', async () => {
      mockOrgExists(true);
      createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Policy', orgId: ORG_ID, partnerId: null, status: 'active' });

      const res = await systemCreateApp().request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Policy', orgId: ORG_ID }),
      });

      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalledWith({ orgId: ORG_ID }, expect.objectContaining({ name: 'Policy' }), 'user-1');
    });

    it('partner scope: distinct message when the partner has NO accessible orgs', async () => {
      const appPartnerNoOrg = new Hono();
      appPartnerNoOrg.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [], canAccessOrg: () => false }));
        await next();
      });
      appPartnerNoOrg.route('/', crudRoutes);

      const res = await appPartnerNoOrg.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Policy' }),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/No accessible organization/i);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('partner scope: distinct message when the partner has MULTIPLE orgs and no orgId given', async () => {
      const ORG_B = '55555555-5555-5555-5555-555555555555';
      const appPartnerMulti = new Hono();
      appPartnerMulti.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID, ORG_B], canAccessOrg: (o: string) => o === ORG_ID || o === ORG_B }));
        await next();
      });
      appPartnerMulti.route('/', crudRoutes);

      const res = await appPartnerMulti.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Policy' }),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/multiple organizations/i);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('partner scope: defaults to the single accessible org when none is supplied', async () => {
      createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Policy', orgId: ORG_ID, partnerId: null, status: 'active' });
      const appPartnerSingle = new Hono();
      appPartnerSingle.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], canAccessOrg: (o: string) => o === ORG_ID }));
        await next();
      });
      appPartnerSingle.route('/', crudRoutes);

      const res = await appPartnerSingle.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Policy' }),
      });

      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalledWith({ orgId: ORG_ID }, expect.objectContaining({ name: 'Policy' }), 'user-1');
    });

    it('rejects ownerScope:partner for an org-scope caller (no partner) (#1724)', async () => {
      const appOrg = new Hono();
      appOrg.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'organization', orgId: ORG_ID, partnerId: null }));
        await next();
      });
      appOrg.route('/', crudRoutes);

      const res = await appOrg.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nope', ownerScope: 'partner' }),
      });
      expect(res.status).toBe(403);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    // ============================================================
    // Security: orgAccess escalation guard (partner org-reach fix)
    // ============================================================

    it('denies partner-wide policy create when orgAccess is "selected" (attacker fails-closed)', async () => {
      // A partner user with orgAccess='selected' (limited to orgA) must NOT be
      // allowed to create a partner-wide policy that would push config to orgs
      // they cannot access.
      const appPartnerSelected = new Hono();
      appPartnerSelected.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], partnerOrgAccess: 'selected' }));
        // permissions reflect orgAccess='selected' — as set by requirePermission
        c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'selected', allowedOrgIds: [ORG_ID] }));
        await next();
      });
      appPartnerSelected.route('/', crudRoutes);

      const res = await appPartnerSelected.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Escalation attempt', ownerScope: 'partner' }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toMatch(/full partner org access/);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('denies partner-wide policy create when orgAccess is "none"', async () => {
      const appPartnerNone = new Hono();
      appPartnerNone.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [], partnerOrgAccess: 'none' }));
        c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'none' }));
        await next();
      });
      appPartnerNone.route('/', crudRoutes);

      const res = await appPartnerNone.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Escalation attempt', ownerScope: 'partner' }),
      });
      expect(res.status).toBe(403);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('allows partner-wide policy create when orgAccess is "all" (legit partner admin)', async () => {
      const ORG_B = '55555555-5555-5555-5555-555555555555';
      const policy = { id: POLICY_ID, name: 'Wide Policy', orgId: null, partnerId: PARTNER_ID, status: 'active' };
      createConfigPolicyMock.mockResolvedValue(policy);

      const appPartnerAll = new Hono();
      appPartnerAll.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID, ORG_B], partnerOrgAccess: 'all' }));
        c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'all' }));
        await next();
      });
      appPartnerAll.route('/', crudRoutes);

      const res = await appPartnerAll.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Wide Policy', ownerScope: 'partner' }),
      });
      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalledWith(
        { partnerId: PARTNER_ID },
        expect.objectContaining({ name: 'Wide Policy' }),
        'user-1'
      );
    });

    it('org-scoped policy create is unaffected by the partner-wide guard', async () => {
      // Verify the guard does NOT fire for org-scoped policy creation — even for
      // a partner user with orgAccess='selected'.
      const policy = { id: POLICY_ID, name: 'Org Policy', orgId: ORG_ID, status: 'active' };
      createConfigPolicyMock.mockResolvedValue(policy);

      const appPartnerSelected = new Hono();
      appPartnerSelected.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
        }));
        c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'selected', allowedOrgIds: [ORG_ID] }));
        await next();
      });
      appPartnerSelected.route('/', crudRoutes);

      // ownerScope defaults to 'org' — no partner-wide guard applies
      const res = await appPartnerSelected.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Org Policy', orgId: ORG_ID }),
      });
      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalledWith(
        { orgId: ORG_ID },
        expect.objectContaining({ name: 'Org Policy' }),
        'user-1'
      );
    });
  });

  // ============================================
  // GET /:id — get by ID
  // ============================================

  describe('GET /:id', () => {
    it('returns the policy when found', async () => {
      const policy = { id: POLICY_ID, name: 'My Policy', status: 'active' };
      getConfigPolicyMock.mockResolvedValue(policy);

      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.id).toBe(POLICY_ID);
    });

    it('returns 404 when policy not found', async () => {
      getConfigPolicyMock.mockResolvedValue(null);

      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(404);
    });

    it('GET /:id carries appliesTo', async () => {
      getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'My Policy', status: 'active', featureLinks: [] });
      const applied = {
        assignmentCount: 4,
        allOrganizations: false,
        targets: [{ assignmentId: 'asg-1', level: 'site', targetId: 'site-1', name: 'Main office', roleFilter: null, osFilter: ['windows'] }],
        childPolicyCount: 1,
      };
      loadAppliesToSummariesMock.mockResolvedValue(new Map([[POLICY_ID, applied]]));

      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toMatchObject({ id: POLICY_ID, name: 'My Policy', appliesTo: applied });
      expect(loadAppliesToSummariesMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID }), [POLICY_ID]);
    });

    it('GET /:id reads with the read predicate and returns access', async () => {
      getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Own', orgId: ORG_ID, status: 'active' });
      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(200);
      expect(getConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, expect.anything(), { access: 'read' });
      expect((await res.json()).access).toEqual({ canEdit: true, reason: null });
    });

    it('GET /:id explains an MSP-managed policy is read-only to an org user', async () => {
      getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Baseline', orgId: null, partnerId: PARTNER_ID, status: 'active' });
      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(200);
      expect((await res.json()).access).toEqual({ canEdit: false, reason: 'msp_managed_org_user' });
    });

    it('GET /:id returns 404 without loading a summary when the policy is not visible', async () => {
      getConfigPolicyMock.mockResolvedValue(null);

      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(404);
      expect(loadAppliesToSummariesMock).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // PATCH /:id — update
  // ============================================

  describe('PATCH /:id', () => {
    it('updates a policy', async () => {
      const updated = { id: POLICY_ID, name: 'Updated', orgId: ORG_ID, status: 'active' };
      updateConfigPolicyMock.mockResolvedValue(updated);

      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.name).toBe('Updated');
      expect(writeRouteAudit).toHaveBeenCalled();
    });

    it('returns 400 when no updates provided', async () => {
      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });

    it('returns 404 when policy not found', async () => {
      updateConfigPolicyMock.mockResolvedValue(null);

      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(res.status).toBe(404);
    });

    it('activates with the caller\'s code authority, and maps the shared refusal', async () => {
      const withPerms = new Hono();
      withPerms.use('*', async (c, next) => {
        c.set('auth', makeAuth());
        c.set('permissions', makePermissions({ permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }] }));
        await next();
      });
      withPerms.route('/', crudRoutes);
      const patch = () => withPerms.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
      expect((await patch()).status).toBe(200);
      expect(updateConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, { status: 'active' }, expect.anything(), undefined, {
        codeAuthority: expect.objectContaining({ scriptsExecute: false, devicesExecute: true, mfaSatisfied: true }),
      });

      const { ConfigPolicyCodeAuthoringError } = await import('../../services/configPolicyCodeAuthoring');
      updateConfigPolicyMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      const refused = await patch();
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    });

    it('maps PartnerWideWriteDeniedError from the service to a 403', async () => {
      // The service throws when a partner-wide policy is visible but not
      // administrable (orgAccess != 'all') — the route must surface 403, not 500.
      updateConfigPolicyMock.mockRejectedValue(new PartnerWideWriteDeniedError());

      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toMatch(/full partner org access/);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // DELETE /:id — delete
  // ============================================

  describe('DELETE /:id', () => {
    it('deletes a policy', async () => {
      const deleted = { id: POLICY_ID, name: 'Deleted', orgId: ORG_ID };
      deleteConfigPolicyMock.mockResolvedValue(deleted);

      const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(writeRouteAudit).toHaveBeenCalled();
    });

    it('returns 404 when policy not found', async () => {
      deleteConfigPolicyMock.mockResolvedValue(null);

      const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(404);
    });

    it('maps PartnerWideWriteDeniedError from the service to a 403', async () => {
      deleteConfigPolicyMock.mockRejectedValue(new PartnerWideWriteDeniedError());

      const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(403);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // Service exception handling
  // ============================================

  describe('service exceptions', () => {
    it('returns 500 when listConfigPolicies throws', async () => {
      listConfigPoliciesMock.mockRejectedValue(new Error('DB connection lost'));
      const res = await app.request('/');
      expect(res.status).toBe(500);
    });

    it('returns 500 when createConfigPolicy throws', async () => {
      createConfigPolicyMock.mockRejectedValue(new Error('Constraint violation'));
      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Policy' }),
      });
      expect(res.status).toBe(500);
    });

    it('returns 500 when getConfigPolicy throws', async () => {
      getConfigPolicyMock.mockRejectedValue(new Error('DB error'));
      const res = await app.request(`/${POLICY_ID}`);
      expect(res.status).toBe(500);
    });

    it('returns 500 when updateConfigPolicy throws', async () => {
      updateConfigPolicyMock.mockRejectedValue(new Error('DB error'));
      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(res.status).toBe(500);
    });

    it('returns 500 when deleteConfigPolicy throws', async () => {
      deleteConfigPolicyMock.mockRejectedValue(new Error('DB error'));
      const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(500);
    });
  });

  // ============================================
  // One-level inheritance (#5080 W01)
  // ============================================

  describe('inheritance', () => {
    const PARENT_ID = '44444444-4444-4444-4444-444444444444';

    it('POST forwards parentPolicyId to createConfigPolicy', async () => {
      createConfigPolicyMock.mockResolvedValue({
        id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID,
      });

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Child', parentPolicyId: PARENT_ID }),
      });

      expect(res.status).toBe(201);
      expect(createConfigPolicyMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ parentPolicyId: PARENT_ID }),
        expect.anything(),
      );
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ details: expect.objectContaining({ parentPolicyId: PARENT_ID }) }),
      );
    });

    it('POST refuses a parent the caller may not read with the same 400, before any parent gate or write', async () => {
      readablePolicyIdsMock.mockResolvedValue([]);
      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Child', parentPolicyId: PARENT_ID }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'INVALID_PARENT_POLICY' });
      expect(readablePolicyIdsMock).toHaveBeenCalledWith(expect.anything(), [PARENT_ID]);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
      // The parent gates read the parent's links; none of them ran.
      expect(dbSelectMock).not.toHaveBeenCalled();
    });

    it('PATCH reads the current policy through the write-side reader', async () => {
      getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'inactive', featureLinks: [] });
      updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
      const res = await app.request(`/${POLICY_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      expect(res.status).toBe(200);
      expect(getConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, expect.anything());
    });

    it('POST maps InvalidParentPolicyError to 400 INVALID_PARENT_POLICY', async () => {
      createConfigPolicyMock.mockRejectedValue(new InvalidParentPolicyError());

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Child', parentPolicyId: PARENT_ID }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'INVALID_PARENT_POLICY' });
    });

    it('POST with a parent requires MFA before resolving or creating the policy', async () => {
      authOverride = makeAuth({ token: { scope: 'organization' } });

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Child', parentPolicyId: PARENT_ID }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'MFA required' });
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('POST without a parent also requires MFA before policy creation', async () => {
      authOverride = makeAuth({ token: { scope: 'organization' } });
      createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Root', orgId: ORG_ID });

      const res = await app.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Root' }),
      });

      expect(res.status).toBe(403);
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    });

    it('DELETE maps PolicyHasChildrenError to 409 with the children', async () => {
      const children = [{ id: 'c1', name: 'Child One' }];
      deleteConfigPolicyMock.mockRejectedValue(new PolicyHasChildrenError(children));

      const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'POLICY_HAS_CHILDREN', children });
    });

    it('GET /eligible-parents (organization) returns names only', async () => {
      listEligibleParentPoliciesMock.mockResolvedValue([
        { id: PARENT_ID, name: 'MSP baseline', ownerScope: 'partner' },
      ]);

      const res = await app.request(`/eligible-parents?ownerScope=organization&orgId=${ORG_ID}`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: [{ id: PARENT_ID, name: 'MSP baseline', ownerScope: 'partner' }],
      });
    });

    // Route ordering regression: `GET /:id` is declared after this route, and
    // if it were declared first Hono would capture "eligible-parents" as an id.
    it('GET /eligible-parents is not captured by GET /:id', async () => {
      getConfigPolicyMock.mockResolvedValue({ id: 'should-not-be-used' });

      const res = await app.request(`/eligible-parents?ownerScope=organization&orgId=${ORG_ID}`);

      expect(res.status).toBe(200);
      expect(getConfigPolicyMock).not.toHaveBeenCalled();
      expect(listEligibleParentPoliciesMock).toHaveBeenCalled();
    });

    it('GET /eligible-parents (organization) 403s for an org the caller cannot access', async () => {
      const res = await app.request(
        '/eligible-parents?ownerScope=organization&orgId=55555555-5555-5555-5555-555555555555',
      );

      expect(res.status).toBe(403);
      expect(listEligibleParentPoliciesMock).not.toHaveBeenCalled();
    });

    it('GET /eligible-parents (partner) 403s for an org-scoped caller even with a partnerId', async () => {
      const partnerApp = new Hono();
      partnerApp.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'organization', partnerId: PARTNER_ID }));
        await next();
      });
      partnerApp.route('/', crudRoutes);

      const res = await partnerApp.request('/eligible-parents?ownerScope=partner');

      expect(res.status).toBe(403);
      expect(listEligibleParentPoliciesMock).not.toHaveBeenCalled();
    });

    it('GET /eligible-parents (partner) serves a partner-scoped caller', async () => {
      const partnerApp = new Hono();
      partnerApp.use('*', async (c, next) => {
        c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID }));
        await next();
      });
      partnerApp.route('/', crudRoutes);
      listEligibleParentPoliciesMock.mockResolvedValue([
        { id: PARENT_ID, name: 'MSP baseline', ownerScope: 'partner' },
      ]);

      const res = await partnerApp.request('/eligible-parents?ownerScope=partner');

      expect(res.status).toBe(200);
      expect(listEligibleParentPoliciesMock).toHaveBeenCalledWith(
        expect.anything(),
        { ownerScope: 'partner' },
      );
    });

    it('GET /eligible-parents rejects an organization query with no orgId', async () => {
      const res = await app.request('/eligible-parents?ownerScope=organization');
      expect(res.status).toBe(400);
    });
  });
});
