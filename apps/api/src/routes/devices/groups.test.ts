import { describe, it, expect, vi, beforeEach } from 'vitest';

// The route's mock database cannot execute membership or export locks.
// Save ordering is covered by deviceGroupSave.membershipKeys.test.ts and
// deviceGroupSaveJobOrdering.integration.test.ts against real Postgres.
// Group admissions (#13824) are deleted and audited against real Postgres in
// deviceGroupAdmissionsLifecycle.integration.test.ts; stubbed here.
vi.mock('../../services/deviceGroupAdmissionEnd', () => ({
  deleteDeviceAdmissions: vi.fn(async () => []),
  deleteDeviceAdmissionsOutsideSite: vi.fn(async () => []),
  deleteGroupAdmissionsOutsideSite: vi.fn(async () => []),
  auditEndedAdmissions: vi.fn(),
}));

vi.mock('../../services/deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceGroupOwnership')>(),
  acquireGroupOrgMembershipLocks: vi.fn(async () => {}),
  acquireMembershipExportOrgLock: vi.fn(async () => {}),
}));

import { Hono } from 'hono';

// ---------------------------------------------------------------------------
// Hoisted mock functions — available inside vi.mock factories
// ---------------------------------------------------------------------------
const {
  mockSelect,
  mockInsert,
  mockUpdate,
  mockDelete,
  mockTransaction,
  mockSchedulePeripheralPolicyDevice,
  mockDeleteDeviceGroup,
} = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockTransaction: vi.fn(),
  mockSchedulePeripheralPolicyDevice: vi.fn().mockResolvedValue('job-id'),
  mockDeleteDeviceGroup: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // No context is held here, so the save path's savepoint runs directly.
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: mockDelete,
    transaction: mockTransaction,
  },
}));

// Review-change reads and row locks hit the database, which this unit test mocks
// with ordered queues; stub them so they consume nothing.
vi.mock('../../services/deviceGroupRowLocks', () => ({ lockGroupRows: vi.fn(async () => []) }));
vi.mock('../../services/deviceGroupReviewChange', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceGroupReviewChange')>(),
  readReviewSnapshot: vi.fn(async () => ({ kinds: new Map(), revisions: new Map(), members: new Map(), admitted: new Map() })),
  clearGroupAdmissions: vi.fn(async () => new Map()),
  auditAppliedReviewChanges: vi.fn(),
}));

vi.mock('../../db/schema', () => ({
  devices: { id: 'id', orgId: 'orgId', siteId: 'siteId' },
  deviceGroups: { id: 'id', orgId: 'orgId', siteId: 'siteId', name: 'name' },
  deviceGroupMemberships: { groupId: 'groupId', deviceId: 'deviceId' },
  sites: { id: 'id', orgId: 'orgId' },
}));

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn(() => true),
  requireInteractiveSession: vi.fn(() => (_c: any, next: any) => next()),
  isInteractiveUserSession: vi.fn(() => true),
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const denyHeader = c.req.header(`x-deny-${resource}-${action}`);
    if (denyHeader === 'true') {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.req.header('x-deny-mfa') === 'true') {
      return c.json({ error: 'MFA required' }, 403);
    }
    return next();
  }),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/groupMembership', () => ({
  pruneGroupMembershipsOutsideSite: vi.fn().mockResolvedValue({ removed: 0 }),
}));

vi.mock('../../jobs/peripheralJobs', () => ({
  schedulePeripheralPolicyDevice: mockSchedulePeripheralPolicyDevice,
}));

vi.mock('../../services/deviceGroupDelete', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceGroupDelete')>();
  return { ...actual, deleteDeviceGroup: mockDeleteDeviceGroup };
});

// Let ensureOrgAccess run for real; only mock getPagination
vi.mock('./helpers', async () => {
  const actual = await vi.importActual('./helpers');
  return {
    ...actual,
    getPagination: vi.fn(({ page, limit }: any) => ({
      page: Number(page) || 1,
      limit: Number(limit) || 50,
      offset: ((Number(page) || 1) - 1) * (Number(limit) || 50),
    })),
  };
});

// Stub the zod validator so it passes the JSON body through without validation
// (we're testing route logic, not schema validation)
vi.mock('@hono/zod-validator', () => ({
  zValidator: vi.fn((_target: string, _schema: any) => {
    return async (c: any, next: any) => {
      if (_target === 'json') {
        const body = await c.req.json();
        c.req.valid = () => body;
      }
      await next();
    };
  }),
}));

import { groupsRoutes } from './groups';
import { writeRouteAudit } from '../../services/auditEvents';
import { pruneGroupMembershipsOutsideSite } from '../../services/groupMembership';
import { DeviceGroupDeleteError } from '../../services/deviceGroupDelete';
import { ConfigPolicyCodeAuthoringError } from '../../services/configPolicyCodeAuthoring';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const ORG_A = 'aaaa0000-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbb0000-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const GROUP_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_1 = 'dddd0001-dddd-dddd-dddd-dddddddddddd';
const DEVICE_2 = 'dddd0002-dddd-dddd-dddd-dddddddddddd';
const SITE_ID = 'ssss0001-ssss-ssss-ssss-ssssssssssss';
const SITE_ID_2 = 'ssss0002-ssss-ssss-ssss-ssssssssssss';
const PARENT_ID = 'pppp0001-pppp-pppp-pppp-pppppppppppp';

// ---------------------------------------------------------------------------
// Auth helper
// ---------------------------------------------------------------------------
function makeAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'organization',
    orgId: ORG_A,
    partnerId: null,
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: { scope: 'organization' },
    accessibleOrgIds: [ORG_A],
    canAccessOrg: (id: string) => id === ORG_A,
    orgCondition: () => undefined,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// DB mock chain helpers
// ---------------------------------------------------------------------------

/**
 * Build a chainable select mock.
 *
 * Drizzle's select chain is: select(cols?).from(table).where(cond)
 * Depending on usage the chain might continue with .limit() / .offset() / .orderBy()
 *
 * We make the final step in the *expected* chain resolve with `rows`.
 * For calls that end with `.where()` but may optionally continue with
 * `.orderBy().limit().offset()`, we make `.where()` return a thenable
 * that also exposes the next chain methods.
 */
function chainSelect(rows: any[]) {
  // Terminal thenable that also exposes .limit() / .offset() / .orderBy()
  const makeThenable = (r: any[]) => {
    const obj: any = {
      then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
      limit: vi.fn().mockReturnValue({
        then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
        offset: vi.fn().mockReturnValue({
          then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
        }),
      }),
      orderBy: vi.fn().mockReturnValue({
        then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
        limit: vi.fn().mockReturnValue({
          then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
          offset: vi.fn().mockReturnValue({
            then: (res: any, rej?: any) => Promise.resolve(r).then(res, rej),
          }),
        }),
      }),
    };
    return obj;
  };

  const where = vi.fn().mockReturnValue(makeThenable(rows));
  const from = vi.fn().mockReturnValue({ where });

  return { from };
}

function chainInsert(rows: any[]) {
  const returning = vi.fn().mockResolvedValue(rows);
  const onConflictResult: any = {
    returning,
    then: (resolve: (value: undefined) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(undefined).then(resolve, reject),
  };
  const onConflictDoNothing = vi.fn().mockReturnValue(onConflictResult);
  const values = vi.fn().mockReturnValue({ returning, onConflictDoNothing });
  return { values };
}

function chainUpdate(rows: any[]) {
  const returning = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ returning });
  const set = vi.fn().mockReturnValue({ where });
  return { set };
}

function chainDelete(rows: any[] = []) {
  const returning = vi.fn().mockResolvedValue(rows);
  const result: any = {
    returning,
    then: (resolve: (value: undefined) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(undefined).then(resolve, reject),
  };
  const where = vi.fn().mockReturnValue(result);
  return { where };
}

// ---------------------------------------------------------------------------
// Build app helper
// ---------------------------------------------------------------------------
function buildApp(auth: any, permissions?: { allowedSiteIds?: string[]; permissions?: Array<{ resource: string; action: string }> }): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    if (permissions) c.set('permissions', permissions as any);
    await next();
  });
  app.route('/devices', groupsRoutes);
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('Device Groups routes — multi-tenant isolation', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({
      select: mockSelect,
      insert: mockInsert,
      update: mockUpdate,
      delete: mockDelete,
    }));
    app = buildApp(makeAuth());
  });

  it.each([
    ['PATCH', '', { name: 'Changed' }],
    ['DELETE', '', undefined],
    ['POST', '/members', { deviceIds: ['22222222-2222-4222-8222-222222222222'] }],
    ['DELETE', '/members', { deviceIds: ['22222222-2222-4222-8222-222222222222'] }],
  ])('legacy %s group%s refuses partner groups before persisting', async (method, suffix, body) => {
    mockSelect.mockReturnValueOnce(chainSelect([{ id: GROUP_ID, orgId: null, partnerId: 'partner-1', siteId: null }]));
    const res = await app.request(`/devices/groups/${GROUP_ID}${suffix}`, {
      method: String(method), headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_READ_ONLY' });
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockDeleteDeviceGroup).not.toHaveBeenCalled();
  });

  // ========================================================================
  // GET /devices/groups
  // ========================================================================
  describe('GET /devices/groups', () => {
    it('returns groups for the authed org (happy path)', async () => {
      const groups = [{ id: GROUP_ID, orgId: ORG_A, name: 'Servers' }];

      // First select() call = count query
      // Second select() call = data query
      let callCount = 0;
      mockSelect.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return chainSelect([{ count: 1 }]);
        return chainSelect(groups);
      });

      const res = await app.request(`/devices/groups?orgId=${ORG_A}`);
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.data).toHaveLength(1);
      expect(json.data[0].name).toBe('Servers');
      expect(json.pagination.total).toBe(1);
    });

    it('returns 400 when orgId query param is missing', async () => {
      const res = await app.request('/devices/groups');
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/orgId/i);
    });

    it('returns 403 when org-scoped user requests a different org', async () => {
      const res = await app.request(`/devices/groups?orgId=${ORG_B}`);
      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access the requested org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      const res = await partnerApp.request(`/devices/groups?orgId=${ORG_A}`);
      expect(res.status).toBe(403);
    });

    it('allows system scope to access any org', async () => {
      const systemApp = buildApp(
        makeAuth({ scope: 'system', orgId: null })
      );

      let callCount = 0;
      mockSelect.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return chainSelect([{ count: 0 }]);
        return chainSelect([]);
      });

      const res = await systemApp.request(`/devices/groups?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
    });
  });

  // ========================================================================
  // POST /devices/groups
  // ========================================================================
  describe('POST /devices/groups', () => {
    it('rejects an org-wide group for a site-restricted caller before insert', async () => {
      app = buildApp(makeAuth(), { allowedSiteIds: [SITE_ID] });

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_A, name: 'Org-wide', type: 'static' }),
      });

      expect(res.status).toBe(403);
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('rejects a sibling-site group for a site-restricted caller before insert', async () => {
      app = buildApp(makeAuth(), { allowedSiteIds: [SITE_ID] });
      mockSelect.mockReturnValueOnce(chainSelect([{ id: 'site-other' }]));

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_A, name: 'Sibling', siteId: 'site-other', type: 'static' }),
      });

      expect(res.status).toBe(403);
      expect(mockInsert).not.toHaveBeenCalled();
    });
    const validBody = { orgId: ORG_A, name: 'Workstations', type: 'static' };

    it('creates a group in the authed org (happy path)', async () => {
      const created = { id: GROUP_ID, ...validBody };
      mockInsert.mockReturnValue(chainInsert([created]));

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      });

      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.id).toBe(GROUP_ID);
      expect(writeRouteAudit).toHaveBeenCalled();
    });

    it('returns 403 when org-scoped user targets a different org', async () => {
      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, orgId: ORG_B }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access target org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      const res = await partnerApp.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      });

      expect(res.status).toBe(403);
    });

    it('allows system scope to create in any org', async () => {
      const systemApp = buildApp(
        makeAuth({ scope: 'system', orgId: null })
      );

      const created = { id: GROUP_ID, orgId: ORG_B, name: 'Remote', type: 'static' };
      mockInsert.mockReturnValue(chainInsert([created]));

      const res = await systemApp.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_B, name: 'Remote', type: 'static' }),
      });

      expect(res.status).toBe(201);
    });

    it('verifies site belongs to org when siteId is provided', async () => {
      // Mock the site lookup returning a valid site
      mockSelect.mockReturnValue(
        chainSelect([{ id: SITE_ID, orgId: ORG_A }])
      );
      const created = { id: GROUP_ID, ...validBody, siteId: SITE_ID };
      mockInsert.mockReturnValue(chainInsert([created]));

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, siteId: SITE_ID }),
      });

      expect(res.status).toBe(201);
    });

    it('returns 400 when site does not belong to org', async () => {
      // Site lookup returns nothing
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, siteId: SITE_ID }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Ss]ite/);
    });

    it('returns 400 when parentId group does not belong to org', async () => {
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request('/devices/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, parentId: PARENT_ID }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Pp]arent/);
    });
  });

  // ========================================================================
  // PATCH /devices/groups/:id
  // ========================================================================
  describe('PATCH /devices/groups/:id', () => {
    const groupInOrgA = { id: GROUP_ID, orgId: ORG_A, name: 'Old Name', type: 'static' };

    it('updates a group the authed user owns (happy path)', async () => {
      // First select = lookup group by id
      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));

      const updated = { ...groupInOrgA, name: 'New Name' };
      mockUpdate.mockReturnValue(chainUpdate([updated]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' }),
      });

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.name).toBe('New Name');
      expect(writeRouteAudit).toHaveBeenCalled();
    });

    it('returns 404 when group does not exist', async () => {
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 403 when org-scoped user tries to update group in another org', async () => {
      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group', type: 'static' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hijack' }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access the group org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      const groupInOrgA = { id: GROUP_ID, orgId: ORG_A, name: 'Some Group', type: 'static' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));

      const res = await partnerApp.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hijack' }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 400 when no update fields are provided', async () => {
      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Nn]o updates/);
    });

    it('returns 400 when updated siteId does not belong to the group org', async () => {
      mockSelect
        .mockReturnValueOnce(chainSelect([groupInOrgA]))
        .mockReturnValueOnce(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: SITE_ID }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Ss]ite/);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('prunes memberships from the previous site when the group site changes', async () => {
      const oldSiteId = 'eeee0001-eeee-eeee-eeee-eeeeeeeeeeee';
      const group = { ...groupInOrgA, siteId: oldSiteId };
      mockSelect
        .mockReturnValueOnce(chainSelect([group]))
        .mockReturnValueOnce(chainSelect([{ id: SITE_ID }]));
      mockUpdate.mockReturnValue(chainUpdate([{ ...group, siteId: SITE_ID }]));
      vi.mocked(pruneGroupMembershipsOutsideSite).mockResolvedValueOnce({
        removed: 1,
        deviceIds: [DEVICE_1],
      });

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: SITE_ID }),
      });

      expect(res.status).toBe(200);
      expect(mockTransaction).toHaveBeenCalledTimes(1);
      expect(pruneGroupMembershipsOutsideSite).toHaveBeenCalledWith(
        GROUP_ID,
        SITE_ID,
        ORG_A,
        expect.anything(),
        // The updated row is passed along, so the prune does not re-read it.
        { deferPeripheralReconciliation: true, group: expect.objectContaining({ id: GROUP_ID, siteId: SITE_ID, orgId: ORG_A }) },
      );
      expect(mockSchedulePeripheralPolicyDevice).toHaveBeenCalledWith(
        DEVICE_1,
        'dynamic_membership_changed',
      );
    });

    it('rolls back a legacy site reassignment when membership pruning fails', async () => {
      const oldSiteId = 'eeee0001-eeee-eeee-eeee-eeeeeeeeeeee';
      const group = { ...groupInOrgA, siteId: oldSiteId };
      let transactionCommitted = false;
      mockSelect
        .mockReturnValueOnce(chainSelect([group]))
        .mockReturnValueOnce(chainSelect([{ id: SITE_ID }]));
      mockUpdate.mockReturnValue(chainUpdate([{ ...group, siteId: SITE_ID }]));
      mockTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => {
        try {
          const result = await fn({
            select: mockSelect,
            insert: mockInsert,
            update: mockUpdate,
            delete: mockDelete,
          });
          transactionCommitted = true;
          return result;
        } catch (error) {
          transactionCommitted = false;
          throw error;
        }
      });
      vi.mocked(pruneGroupMembershipsOutsideSite).mockRejectedValueOnce(new Error('prune failed'));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: SITE_ID }),
      });

      expect(res.status).toBe(500);
      expect(mockTransaction).toHaveBeenCalledTimes(1);
      expect(transactionCommitted).toBe(false);
    });

    it('returns 400 when updated parentId does not belong to the group org', async () => {
      mockSelect
        .mockReturnValueOnce(chainSelect([groupInOrgA]))
        .mockReturnValueOnce(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentId: PARENT_ID }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Pp]arent/);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('allows system scope to update any group', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group', type: 'static' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));
      mockUpdate.mockReturnValue(chainUpdate([{ ...groupInOrgB, name: 'Updated' }]));

      const res = await systemApp.request(`/devices/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });

      expect(res.status).toBe(200);
    });
  });

  // ========================================================================
  // Malformed :id guard (#2968, sibling table)
  // ========================================================================
  // `device_groups.id` is uuid-typed, so a malformed `:id` used to reach
  // Postgres as a 22P02 and surface as a 500 + Sentry event instead of a 404.
  // Every `:id` handler resolves through `getGroupById`, which rejects it before
  // querying — asserting `mockSelect` was never called is the point, since a
  // plain 404 would also be satisfied by querying and translating the error.
  describe('malformed group id (#2968)', () => {
    const malformed = ['not-a-uuid', '123', "'; DROP TABLE device_groups;--"];

    it.each(malformed)('PATCH /devices/groups/%j 404s without querying', async (badId) => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const res = await systemApp.request(`/devices/groups/${encodeURIComponent(badId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });

      expect(res.status).toBe(404);
      expect(mockSelect).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it.each(malformed)('DELETE /devices/groups/%j 404s without querying', async (badId) => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const res = await systemApp.request(`/devices/groups/${encodeURIComponent(badId)}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);
      expect(mockSelect).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('POST /devices/groups/:id/members 404s a malformed id without querying', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const res = await systemApp.request('/devices/groups/not-a-uuid/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(404);
      expect(mockSelect).not.toHaveBeenCalled();
    });

    it('DELETE /devices/groups/:id/members 404s a malformed id without querying', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const res = await systemApp.request('/devices/groups/not-a-uuid/members', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(404);
      expect(mockSelect).not.toHaveBeenCalled();
    });
  });

  // ========================================================================
  // DELETE /devices/groups/:id
  // ========================================================================
  describe('DELETE /devices/groups/:id', () => {
    const groupInOrgA = { id: GROUP_ID, orgId: ORG_A, name: 'Delete Me', type: 'static' };

    it('deletes a group the authed user owns (happy path)', async () => {
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      mockDeleteDeviceGroup.mockResolvedValueOnce({
        group: { id: GROUP_ID, name: 'Delete Me', orgId: ORG_A },
        affectedDeviceIds: [DEVICE_1, DEVICE_2],
      });

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(writeRouteAudit).toHaveBeenCalled();
      expect(mockDeleteDeviceGroup).toHaveBeenCalledWith(GROUP_ID, { orgId: ORG_A }, { codeAuthority: expect.objectContaining({ mfaSatisfied: true }) });
      expect(mockSchedulePeripheralPolicyDevice.mock.calls).toEqual([
        [DEVICE_1, 'group_deleted'],
        [DEVICE_2, 'group_deleted'],
      ]);
    });

    it('returns 404 when group does not exist', async () => {
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);
    });

    it('returns 403 when org-scoped user tries to delete group in another org', async () => {
      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));

      const res = await app.request(`/devices/groups/${GROUP_ID}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access the group org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));

      const res = await partnerApp.request(`/devices/groups/${GROUP_ID}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(403);
    });

    it('allows system scope to delete any group', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));
      mockDeleteDeviceGroup.mockResolvedValueOnce({
        group: { id: GROUP_ID, name: 'B Group', orgId: ORG_B },
        affectedDeviceIds: [],
      });

      const res = await systemApp.request(`/devices/groups/${GROUP_ID}`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(200);
    });

    it('returns 409 with contractCount only when the caller lacks contracts:read', async () => {
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      mockDeleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed', [{ id: 'c1', name: 'Acme', status: 'active' }])
      );

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
      });
    });

    it('includes contracts in the 409 for a contracts reader', async () => {
      app = buildApp(makeAuth(), {
        permissions: [{ resource: 'contracts', action: 'read' }],
      });
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      const contracts = [{ id: 'c1', name: 'Acme', status: 'active' }];
      mockDeleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed', contracts)
      );

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
        contracts,
      });
    });

    it('returns quoteCount but omits quotes when the caller lacks quotes:read', async () => {
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      const quotes = [{ id: 'q1', quoteNumber: 'Q-42', status: 'viewed' }];
      mockDeleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('QUOTED_BY_QUOTES', 'quoted', undefined, quotes)
      );

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'quoted',
        code: 'GROUP_IN_USE_BY_QUOTES',
        quoteCount: 1,
      });
    });

    it('includes quotes for a quotes reader and both counts for both refusals', async () => {
      app = buildApp(makeAuth(), {
        permissions: [
          { resource: 'contracts', action: 'read' },
          { resource: 'quotes', action: 'read' },
        ],
      });
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      const contracts = [{ id: 'c1', name: 'Acme', status: 'active' }];
      const quotes = [{ id: 'q1', quoteNumber: 'Q-42', status: 'sent' }];
      mockDeleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed and quoted', contracts, quotes)
      );

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed and quoted',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
        quoteCount: 1,
        contracts,
        quotes,
      });
    });

    it('maps HAS_CHILDREN to 400 and calls deleteDeviceGroup with the group org', async () => {
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      mockDeleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('HAS_CHILDREN', 'Cannot delete group with child groups')
      );

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Cannot delete group with child groups' });
      expect(mockDeleteDeviceGroup).toHaveBeenCalledWith(GROUP_ID, { orgId: ORG_A }, { codeAuthority: expect.objectContaining({ mfaSatisfied: true }) });
    });

    it('answers a refusal of the caller\'s authority as it came', async () => {
      mockSelect.mockReturnValueOnce(chainSelect([groupInOrgA]));
      const refusal = new ConfigPolicyCodeAuthoringError('ARM_REMOVE_EXECUTE_DENIED');
      mockDeleteDeviceGroup.mockRejectedValueOnce(refusal);

      const res = await app.request(`/devices/groups/${GROUP_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(refusal.body);
      expect(mockSchedulePeripheralPolicyDevice).not.toHaveBeenCalled();
    });
  });

  // ========================================================================
  // POST /devices/groups/:id/members
  // ========================================================================
  describe('POST /devices/groups/:id/members', () => {
    const groupInOrgA = { id: GROUP_ID, orgId: ORG_A, name: 'Servers' };

    it('adds devices to a group (happy path)', async () => {
      // select #1 = group lookup, select #2 = device validation
      let selectCall = 0;
      mockSelect.mockImplementation(() => {
        selectCall++;
        if (selectCall === 1) return chainSelect([groupInOrgA]);
        return chainSelect([{ id: DEVICE_1 }, { id: DEVICE_2 }]);
      });

      mockInsert.mockReturnValue(chainInsert([
        { deviceId: DEVICE_1 },
        { deviceId: DEVICE_2 },
      ]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1, DEVICE_2] }),
      });

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.added).toBe(2);
      expect(writeRouteAudit).toHaveBeenCalled();
      expect(mockSchedulePeripheralPolicyDevice.mock.calls).toEqual([
        [DEVICE_1, 'manual_membership_changed'],
        [DEVICE_2, 'manual_membership_changed'],
      ]);
    });

    it('rejects a mixed group-site batch before inserting any membership', async () => {
      app = buildApp(makeAuth(), { allowedSiteIds: [SITE_ID, SITE_ID_2] });
      const group = { ...groupInOrgA, siteId: SITE_ID };
      let selectCall = 0;
      mockSelect.mockImplementation(() => {
        selectCall++;
        if (selectCall === 1) return chainSelect([group]);
        return chainSelect([
          { id: DEVICE_1, siteId: SITE_ID },
          { id: DEVICE_2, siteId: SITE_ID_2 },
        ]);
      });

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1, DEVICE_2] }),
      });

      expect(res.status).toBe(403);
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('returns 400 when deviceIds is missing or empty', async () => {
      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [] }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/deviceIds/);
    });

    it('returns 404 when group does not exist', async () => {
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 403 when org-scoped user targets a group in another org', async () => {
      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access the group org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));

      const res = await partnerApp.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 400 when no valid devices are found', async () => {
      let selectCall = 0;
      mockSelect.mockImplementation(() => {
        selectCall++;
        if (selectCall === 1) return chainSelect([groupInOrgA]);
        // No valid devices found for this org
        return chainSelect([]);
      });

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toMatch(/[Nn]o valid devices/);
    });

    it('allows system scope to add members to any group', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      let selectCall = 0;
      mockSelect.mockImplementation(() => {
        selectCall++;
        if (selectCall === 1) return chainSelect([groupInOrgB]);
        return chainSelect([{ id: DEVICE_1 }]);
      });

      mockInsert.mockReturnValue(chainInsert([]));

      const res = await systemApp.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(200);
    });
  });

  // ========================================================================
  // DELETE /devices/groups/:id/members
  // ========================================================================
  describe('DELETE /devices/groups/:id/members', () => {
    const groupInOrgA = { id: GROUP_ID, orgId: ORG_A, name: 'Servers' };

    it('removes devices from a group (happy path)', async () => {
      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));
      mockDelete.mockReturnValue(chainDelete([{ deviceId: DEVICE_1 }]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(writeRouteAudit).toHaveBeenCalled();
      expect(mockSchedulePeripheralPolicyDevice).toHaveBeenCalledWith(
        DEVICE_1,
        'manual_membership_changed',
      );
    });

    it('rejects a mixed group-site batch before deleting any membership', async () => {
      app = buildApp(makeAuth(), { allowedSiteIds: [SITE_ID, SITE_ID_2] });
      const group = { ...groupInOrgA, siteId: SITE_ID };
      let selectCall = 0;
      mockSelect.mockImplementation(() => {
        selectCall++;
        if (selectCall === 1) return chainSelect([group]);
        return chainSelect([
          { id: DEVICE_1, siteId: SITE_ID },
          { id: DEVICE_2, siteId: SITE_ID_2 },
        ]);
      });

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1, DEVICE_2] }),
      });

      expect(res.status).toBe(403);
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('returns 400 when deviceIds is missing or empty', async () => {
      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [] }),
      });

      expect(res.status).toBe(400);
    });

    it('returns 404 when group does not exist', async () => {
      mockSelect.mockReturnValue(chainSelect([]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 403 when org-scoped user targets a group in another org', async () => {
      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));

      const res = await app.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when partner cannot access the group org', async () => {
      const partnerApp = buildApp(
        makeAuth({
          scope: 'partner',
          orgId: null,
          canAccessOrg: () => false,
        })
      );

      mockSelect.mockReturnValue(chainSelect([groupInOrgA]));

      const res = await partnerApp.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(403);
    });

    it('allows system scope to remove members from any group', async () => {
      const systemApp = buildApp(makeAuth({ scope: 'system', orgId: null }));

      const groupInOrgB = { id: GROUP_ID, orgId: ORG_B, name: 'B Group' };
      mockSelect.mockReturnValue(chainSelect([groupInOrgB]));
      mockDelete.mockReturnValue(chainDelete());

      const res = await systemApp.request(`/devices/groups/${GROUP_ID}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_1] }),
      });

      expect(res.status).toBe(200);
    });
  });
});
