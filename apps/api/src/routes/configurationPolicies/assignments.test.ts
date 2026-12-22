import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const {
  getConfigPolicyMock,
  assignPolicyMock,
  unassignPolicyMock,
  listAssignmentsMock,
  listAssignmentsForTargetMock,
  validateAssignmentTargetMock,
  authorizeAssignmentTargetMock,
  getAssignmentMock,
  canManagePartnerWideMock,
  resolveTargetOwnerMock,
  readablePolicyIdsMock,
  filterLegibleMock,
  groupWarningsMock,
  mfaState,
} = vi.hoisted(() => ({
  groupWarningsMock: vi.fn(),
  readablePolicyIdsMock: vi.fn(),
  filterLegibleMock: vi.fn(),
  resolveTargetOwnerMock: vi.fn(),
  getConfigPolicyMock: vi.fn(),
  assignPolicyMock: vi.fn(),
  unassignPolicyMock: vi.fn(),
  listAssignmentsMock: vi.fn(),
  listAssignmentsForTargetMock: vi.fn(),
  validateAssignmentTargetMock: vi.fn(),
  authorizeAssignmentTargetMock: vi.fn(),
  getAssignmentMock: vi.fn(),
  canManagePartnerWideMock: vi.fn(),
  mfaState: { satisfied: true },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  // Spread the original so PARTNER_WIDE_WRITE_DENIED_MESSAGE flows through
  // unmocked; canManagePartnerWidePolicies is mocked so each test controls
  // the capability outcome directly instead of depending on real auth shape.
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    assignPolicy: assignPolicyMock,
    unassignPolicy: unassignPolicyMock,
    listAssignments: listAssignmentsMock,
    listAssignmentsForTarget: listAssignmentsForTargetMock,
    validateAssignmentTarget: validateAssignmentTargetMock,
    authorizeAssignmentTarget: authorizeAssignmentTargetMock,
    getAssignment: getAssignmentMock,
    canManagePartnerWidePolicies: canManagePartnerWideMock,
    readablePolicyIds: readablePolicyIdsMock,
  };
});

vi.mock('../../services/configPolicyLegibleAssignments', () => ({ filterLegibleAssignments: filterLegibleMock }));

vi.mock('../../services/configPolicyGroupGating', () => ({
  selfReportedGroupAssignmentWarnings: groupWarningsMock,
}));

vi.mock('./assignmentTargetOwner', () => ({ resolveAssignmentTargetOwner: resolveTargetOwnerMock }));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/remoteAccessPolicy', () => ({
  invalidateRemoteAccessCache: vi.fn(),
}));

// ORDERING stand-in for `requireMfa()`: proves the gate runs ahead of every
// handler body here. What the real gate ACCEPTS (an API-key `token: {}` is not
// an MFA claim) is asserted in `crud.test.ts`, which mounts the genuine
// middleware via `importOriginal`.
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (!mfaState.satisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    await next();
  }),
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

import { assignmentRoutes } from './assignments';
import { ConfigPolicyCodeAuthoringError } from '../../services/configPolicyCodeAuthoring';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const PARTNER_ID = '66666666-6666-6666-6666-666666666666';

function makeAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: null,
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: { scope: 'organization' },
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

describe('configurationPolicies assignment routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    // SR5-07 site sub-axis: default to "allowed" so existing (unrestricted)
    // cases are unaffected; individual tests override to assert denial. The real
    // helper is a no-op for callers without allowedSiteIds, so mocking it keeps
    // these route tests DB-free while still exercising the wiring.
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    readablePolicyIdsMock.mockImplementation(async (_auth: unknown, ids: readonly string[]) => [...ids]);
    filterLegibleMock.mockImplementation(async (_auth: unknown, _policy: unknown, rows: unknown[]) => [...rows]);
    // getAssignment backs the DELETE re-check; default to a partner-level row.
    getAssignmentMock.mockResolvedValue({ id: 'aid', level: 'partner', targetId: PARTNER_ID });
    groupWarningsMock.mockResolvedValue([]);
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', makeAuth());
      await next();
    });
    app.route('/', assignmentRoutes);
  });

  describe('MFA boundary for assignment mutations', () => {
    beforeEach(() => {
      mfaState.satisfied = false;
    });

    it('denies assignment before policy, target, mutation, cache, or audit work', async () => {
      const res = await app.request(`/${POLICY_ID}/assignments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'MFA_REQUIRED' });
      expect(getConfigPolicyMock).not.toHaveBeenCalled();
      expect(validateAssignmentTargetMock).not.toHaveBeenCalled();
      expect(assignPolicyMock).not.toHaveBeenCalled();
    });

    it('denies unassignment before reading or deleting the assignment', async () => {
      const res = await app.request(`/${POLICY_ID}/assignments/77777777-7777-7777-7777-777777777777`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'MFA_REQUIRED' });
      expect(getConfigPolicyMock).not.toHaveBeenCalled();
      expect(getAssignmentMock).not.toHaveBeenCalled();
      expect(unassignPolicyMock).not.toHaveBeenCalled();
    });
  });

  it('returns the rows the shared filter keeps, which carries the site/device ceiling (Strix, PR #12552)', async () => {
    const policy = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' };
    getConfigPolicyMock.mockResolvedValue(policy);
    listAssignmentsMock.mockResolvedValue([
      { id: 'allowed', level: 'device', targetId: DEVICE_ID },
      { id: 'denied', level: 'site', targetId: '55555555-5555-4555-8555-555555555555' },
    ]);
    filterLegibleMock.mockImplementation(async (_a: unknown, _p: unknown, rows: Array<{ id: string }>) =>
      rows.filter((r) => r.id === 'allowed'));

    const res = await app.request(`/${POLICY_ID}/assignments`);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      data: [{ id: 'allowed', level: 'device', targetId: DEVICE_ID }],
    });
    // One row filter for this route and the AI get tool: no second, per-row
    // ceiling here that the AI path could lack.
    expect(filterLegibleMock).toHaveBeenCalledWith(expect.anything(), policy, expect.any(Array));
    expect(authorizeAssignmentTargetMock).not.toHaveBeenCalled();
    // A read: the read predicate, so an org admin can open an MSP-managed
    // policy that applies to its organization (W03a).
    expect(getConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, expect.anything(), { access: 'read' });
  });

  it("drops rows of another customer's targets on an MSP-managed policy (W03a)", async () => {
    const policy = { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Baseline' };
    getConfigPolicyMock.mockResolvedValue(policy);
    listAssignmentsMock.mockResolvedValue([
      { id: 'mine', level: 'device', targetId: DEVICE_ID },
      { id: 'theirs', level: 'organization', targetId: '55555555-5555-4555-8555-555555555555' },
    ]);
    filterLegibleMock.mockImplementation(async (_a: unknown, _p: unknown, rows: Array<{ id: string }>) =>
      rows.filter((r) => r.id === 'mine'));

    const res = await app.request(`/${POLICY_ID}/assignments`);
    expect(res.status).toBe(200);
    expect((await res.json()).data.map((r: { id: string }) => r.id)).toEqual(['mine']);
    expect(filterLegibleMock).toHaveBeenCalledWith(expect.anything(), policy, expect.any(Array));
  });

  it('the assignment writes still use the write-side reader', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1', featureLinks: [] });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'new' });
    await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });
    unassignPolicyMock.mockResolvedValue({ id: 'aid' });
    getAssignmentMock.mockResolvedValue({ id: 'aid', level: 'device', targetId: DEVICE_ID });
    await app.request(`/${POLICY_ID}/assignments/44444444-4444-4444-8444-444444444444`, { method: 'DELETE' });
    expect(getConfigPolicyMock).toHaveBeenCalledTimes(2);
    for (const call of getConfigPolicyMock.mock.calls) expect(call).toHaveLength(2);
  });

  it('authorizes an explicit target before listing its assignments', async () => {
    authorizeAssignmentTargetMock.mockResolvedValue({
      valid: false,
      error: 'Target device is outside your site access',
    });

    const res = await app.request(`/assignments/target?level=device&targetId=${DEVICE_ID}`);

    expect(res.status).toBe(403);
    expect(listAssignmentsForTargetMock).not.toHaveBeenCalled();
  });

  it('assigns a policy when the target belongs to the policy organization', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({
      id: '44444444-4444-4444-4444-444444444444',
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    });

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    expect(res.status).toBe(201);
    expect(validateAssignmentTargetMock).toHaveBeenCalledWith(
      { orgId: ORG_ID, partnerId: null },
      'device',
      DEVICE_ID
    );
    expect(assignPolicyMock).toHaveBeenCalledWith(
      POLICY_ID,
      'device',
      DEVICE_ID,
      0,
      'user-1',
      undefined,
      undefined,
      undefined,
      { codeAuthority: expect.objectContaining({ scriptsExecute: false }) },
    );
  });

  describe('a policy that runs code', () => {
    function appWith(permissions: Array<{ resource: string; action: string }>) {
      const withPerms = new Hono();
      withPerms.use('*', async (c, next) => {
        c.set('auth', makeAuth());
        c.set('permissions', makePermissions({ permissions }));
        await next();
      });
      withPerms.route('/', assignmentRoutes);
      return withPerms;
    }
    const post = (app: Hono) => app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
      validateAssignmentTargetMock.mockResolvedValue({ valid: true });
      assignPolicyMock.mockResolvedValue({ id: 'new' });
    });

    it('is assigned with the caller\'s code authority', async () => {
      const res = await post(appWith([{ resource: 'devices', action: 'write' }, { resource: 'scripts', action: 'execute' }]));
      expect(res.status).toBe(201);
      expect(assignPolicyMock).toHaveBeenCalledWith(
        POLICY_ID, 'device', DEVICE_ID, 0, 'user-1', undefined, undefined, undefined,
        { codeAuthority: expect.objectContaining({ scriptsExecute: true, devicesExecute: false, mfaSatisfied: true }) },
      );
    });

    it('is refused with the shared answer when the caller may not author its code', async () => {
      assignPolicyMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      const res = await post(appWith([{ resource: 'devices', action: 'write' }]));
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    });
  });

  it('returns the self-reported-field group warnings with the created assignment', async () => {
    const GROUP_ID = '77777777-7777-7777-7777-777777777777';
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'asg-1', configPolicyId: POLICY_ID, level: 'device_group', targetId: GROUP_ID });
    const detail = {
      code: 'self_reported_group', groupId: GROUP_ID, groupName: 'Kiosks', refusedFields: ['hostname'],
      restrictOnly: ['remote_access'], helperCeiling: false, notApplied: [], message: 'remote access can only restrict here',
    };
    groupWarningsMock.mockResolvedValue([detail]);

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device_group', targetId: GROUP_ID }),
    });

    expect(res.status).toBe(201);
    expect(groupWarningsMock).toHaveBeenCalledWith(POLICY_ID, [{ level: 'device_group', targetId: GROUP_ID }], expect.objectContaining({ scope: expect.any(String) }));
    // Worked out before the write, so it can never undo a written assignment.
    expect(groupWarningsMock.mock.invocationCallOrder[0]).toBeLessThan(assignPolicyMock.mock.invocationCallOrder[0]!);
    const body = await res.json();
    expect(body).toMatchObject({ id: 'asg-1', warnings: ['remote access can only restrict here'], warningDetails: [detail] });
  });

  it('adds no warnings key when there is nothing to warn about', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'asg-2', configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID });

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('warnings');
  });

  it('returns 409 (not 500) when the policy is already assigned to this target at this level', async () => {
    // assignPolicy uses .onConflictDoNothing().returning() rather than raising
    // a 23505: withDbAccessContext wraps the request in a postgres.js
    // transaction that re-throws the original error at commit time even after
    // it's caught, turning a mapped 409 back into a raw 500 (see
    // createCatalogItem in catalogService.ts). A null return from the mocked
    // service is how the route detects the duplicate assignment.
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue(null);

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error: 'This policy is already assigned to this target at this level',
    });
  });

  it.each([
    'Partner-wide device groups can only be targeted by partner-wide policies',
    'Use a partner-owned policy to assign this group',
  ])('uses the structured partner-group refusal regardless of error wording: %s', async (error) => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: false, error, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', status: 400 });
    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device_group', targetId: DEVICE_ID }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('keeps generic assignment validation failures at 403 even when error wording matches', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    const error = 'Partner-wide device groups can only be targeted by partner-wide policies';
    validateAssignmentTargetMock.mockResolvedValue({ valid: false, error });
    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device_group', targetId: DEVICE_ID }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('denies cross-org assignment targets before inserting the assignment', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({
      valid: false,
      error: 'Device target not found in the policy organization',
    });

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: 'Device target not found in the policy organization',
    });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('derives the partner target server-side for a partner-wide assignment (#1724)', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(true);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({
      id: '55555555-5555-5555-5555-555555555555',
      configPolicyId: POLICY_ID,
      level: 'partner',
      targetId: PARTNER_ID,
    });

    const appPartnerAll = new Hono();
    appPartnerAll.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }));
      // requirePermission populates permissions; simulate orgAccess='all' (full partner admin)
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'all' }));
      await next();
    });
    appPartnerAll.route('/', assignmentRoutes);

    // No targetId in the body — the server must fill it from the policy's partner.
    const res = await appPartnerAll.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'partner' }),
    });

    expect(res.status).toBe(201);
    expect(validateAssignmentTargetMock).toHaveBeenCalledWith(
      { orgId: null, partnerId: PARTNER_ID },
      'partner',
      PARTNER_ID
    );
    expect(assignPolicyMock).toHaveBeenCalledWith(
      POLICY_ID,
      'partner',
      PARTNER_ID,
      0,
      'user-1',
      undefined,
      undefined,
      undefined,
      { codeAuthority: expect.anything() },
    );
  });

  // ============================================================
  // Security: orgAccess escalation guard (partner org-reach fix)
  // ============================================================

  it('denies partner-level assignment when orgAccess is "selected" (attacker fails-closed)', async () => {
    // A partner user with orgAccess='selected' (limited to orgA) must NOT be allowed
    // to make a partner-level assignment that would push config to ALL orgs under
    // the partner — including orgs they cannot access.
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(false);

    const appPartnerSelected = new Hono();
    appPartnerSelected.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], partnerOrgAccess: 'selected' }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'selected', allowedOrgIds: [ORG_ID] }));
      await next();
    });
    appPartnerSelected.route('/', assignmentRoutes);

    const res = await appPartnerSelected.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'partner' }),
    });

    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toMatch(/full partner org access/);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('denies partner-level assignment when orgAccess is "none"', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(false);

    const appPartnerNone = new Hono();
    appPartnerNone.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [], partnerOrgAccess: 'none' }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'none' }));
      await next();
    });
    appPartnerNone.route('/', assignmentRoutes);

    const res = await appPartnerNone.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'partner' }),
    });

    expect(res.status).toBe(403);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('allows partner-level assignment when orgAccess is "all" (legit partner admin)', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(true);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({
      id: '55555555-5555-5555-5555-555555555555',
      configPolicyId: POLICY_ID,
      level: 'partner',
      targetId: PARTNER_ID,
    });

    const appPartnerAll = new Hono();
    appPartnerAll.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'all' }));
      await next();
    });
    appPartnerAll.route('/', assignmentRoutes);

    const res = await appPartnerAll.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'partner' }),
    });

    expect(res.status).toBe(201);
    expect(assignPolicyMock).toHaveBeenCalledWith(
      POLICY_ID,
      'partner',
      PARTNER_ID,
      0,
      'user-1',
      undefined,
      undefined,
      undefined,
      { codeAuthority: expect.anything() },
    );
  });

  it('non-partner-level assignments are unaffected by the orgAccess guard', async () => {
    // A 'selected'-access partner user can still assign at device/org/site level
    // — the guard ONLY applies to partner-level assignments.
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({
      id: '44444444-4444-4444-4444-444444444444',
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    });

    const appPartnerSelected = new Hono();
    appPartnerSelected.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], canAccessOrg: (id: string) => id === ORG_ID }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'selected', allowedOrgIds: [ORG_ID] }));
      await next();
    });
    appPartnerSelected.route('/', assignmentRoutes);

    const res = await appPartnerSelected.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    // orgAccess guard does not apply to device-level assignments
    expect(res.status).toBe(201);
    expect(assignPolicyMock).toHaveBeenCalled();
  });

  it('denies UNASSIGNING a partner-wide policy without full partner org access', async () => {
    // Removing the partner-level assignment strips config from every org under
    // the partner — same blast radius as assigning, same capability gate.
    const AID = '77777777-7777-7777-7777-777777777777';
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(false);

    const appPartnerSelected = new Hono();
    appPartnerSelected.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], partnerOrgAccess: 'selected' }));
      await next();
    });
    appPartnerSelected.route('/', assignmentRoutes);

    const res = await appPartnerSelected.request(`/${POLICY_ID}/assignments/${AID}`, {
      method: 'DELETE',
    });

    expect(res.status).toBe(403);
    expect(unassignPolicyMock).not.toHaveBeenCalled();
  });

  it('allows unassigning a partner-wide policy with full partner org access', async () => {
    const AID = '77777777-7777-7777-7777-777777777777';
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide' });
    canManagePartnerWideMock.mockReturnValue(true);
    unassignPolicyMock.mockResolvedValue({ id: AID, level: 'partner', targetId: PARTNER_ID });

    const appPartnerAll = new Hono();
    appPartnerAll.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }));
      await next();
    });
    appPartnerAll.route('/', assignmentRoutes);

    const res = await appPartnerAll.request(`/${POLICY_ID}/assignments/${AID}`, {
      method: 'DELETE',
    });

    expect(res.status).toBe(200);
    expect(unassignPolicyMock).toHaveBeenCalledWith(AID, POLICY_ID, { codeAuthority: expect.any(Object) });
  });

  // ============================================================
  // Security: partner-owned policy assignment gate, any level (#2280)
  // ============================================================

  it('rejects an org-level assignment on a partner-owned policy without partner-wide access (403)', async () => {
    getConfigPolicyMock.mockResolvedValue({
      id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Library Policy',
    });
    canManagePartnerWideMock.mockReturnValue(false);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });

    const appPartnerSelected = new Hono();
    appPartnerSelected.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID], partnerOrgAccess: 'selected' }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'selected', allowedOrgIds: [ORG_ID] }));
      await next();
    });
    appPartnerSelected.route('/', assignmentRoutes);

    const res = await appPartnerSelected.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'organization', targetId: ORG_ID, priority: 0 }),
    });

    expect(res.status).toBe(403);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('allows an org-level assignment on a partner-owned policy with partner-wide access (201)', async () => {
    getConfigPolicyMock.mockResolvedValue({
      id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Library Policy',
    });
    canManagePartnerWideMock.mockReturnValue(true);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assign-1', level: 'organization', targetId: ORG_ID });

    const appPartnerAll = new Hono();
    appPartnerAll.use('*', async (c, next) => {
      c.set('auth', makeAuth({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }));
      c.set('permissions', makePermissions({ scope: 'partner', partnerId: PARTNER_ID, orgId: null, orgAccess: 'all' }));
      await next();
    });
    appPartnerAll.route('/', assignmentRoutes);

    const res = await appPartnerAll.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'organization', targetId: ORG_ID, priority: 0 }),
    });

    expect(res.status).toBe(201);
  });

  // ============================================================
  // Security: SR5-07 site sub-axis on assignment create/delete
  // ============================================================

  it('denies a create whose target is outside the caller site access (403) before inserting', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: false, error: 'Target device is outside your site access' });

    const res = await app.request(`/${POLICY_ID}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'Target device is outside your site access' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('denies a delete whose stored target is outside the caller site access (403) before removing', async () => {
    const AID = '77777777-7777-7777-7777-777777777777';
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    getAssignmentMock.mockResolvedValue({ id: AID, level: 'device', targetId: DEVICE_ID });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: false, error: 'Target device is outside your site access' });

    const res = await app.request(`/${POLICY_ID}/assignments/${AID}`, { method: 'DELETE' });

    expect(res.status).toBe(403);
    expect(getAssignmentMock).toHaveBeenCalledWith(AID, POLICY_ID);
    expect(unassignPolicyMock).not.toHaveBeenCalled();
  });

  it('returns 404 when the delete target assignment does not exist', async () => {
    const AID = '88888888-8888-8888-8888-888888888888';
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' });
    getAssignmentMock.mockResolvedValue(null);

    const res = await app.request(`/${POLICY_ID}/assignments/${AID}`, { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect(unassignPolicyMock).not.toHaveBeenCalled();
  });

  describe('GET /assignments/target lists MSP-managed policies to their partner (#12466 G5)', () => {
    const SITE_ID = '77777777-7777-7777-7777-777777777777';
    const OTHER_ORG = '88888888-8888-8888-8888-888888888888';
    const OTHER_PARTNER = '99999999-9999-9999-9999-999999999999';
    const GROUP_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    const row = (id: string, policyOrgId: string | null, policyPartnerId: string | null) => ({
      assignment: { id, configPolicyId: id, level: 'site', targetId: SITE_ID },
      policyName: id,
      policyStatus: 'active',
      policyOrgId,
      policyPartnerId,
    });

    function partnerApp(overrides: Record<string, unknown> = {}) {
      const partnerApp = new Hono();
      partnerApp.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID,
          ...overrides,
        }));
        await next();
      });
      partnerApp.route('/', assignmentRoutes);
      return partnerApp;
    }

    async function listIds(target: string, appToUse: Hono) {
      const res = await appToUse.request(`/assignments/target?${target}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      return body.data.map((r: { assignment: { id: string } }) => r.assignment.id);
    }

    it('target listing includes an MSP-managed policy for its own partner', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([
        row('org-owned', ORG_ID, null),
        row('msp-managed', null, PARTNER_ID),
      ]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });

      const ids = await listIds(`level=site&targetId=${SITE_ID}`, partnerApp());

      expect(ids).toEqual(['org-owned', 'msp-managed']);
      expect(resolveTargetOwnerMock).toHaveBeenCalledTimes(1);
      expect(resolveTargetOwnerMock).toHaveBeenCalledWith('site', SITE_ID);
    });

    it('target listing omits an MSP-managed row whose target organization the caller cannot access', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: OTHER_ORG });

      expect(await listIds(`level=site&targetId=${SITE_ID}`, partnerApp())).toEqual([]);
    });

    it('omits an MSP-managed row when the target cannot be resolved (fail closed)', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue(null);

      expect(await listIds(`level=site&targetId=${SITE_ID}`, partnerApp())).toEqual([]);
    });

    it("omits another partner's MSP-managed policy", async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('foreign', null, OTHER_PARTNER)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });

      expect(await listIds(`level=site&targetId=${SITE_ID}`, partnerApp())).toEqual([]);
    });

    it('lists an MSP-managed row to an org-scope caller of its partner on a target in its organization (W03a)', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([
        row('org-owned', ORG_ID, null),
        row('msp-managed', null, PARTNER_ID),
      ]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });
      const orgApp = new Hono();
      orgApp.use('*', async (c, next) => {
        c.set('auth', makeAuth({ partnerId: PARTNER_ID }));
        await next();
      });
      orgApp.route('/', assignmentRoutes);

      expect(await listIds(`level=site&targetId=${SITE_ID}`, orgApp)).toEqual(['org-owned', 'msp-managed']);
      expect(readablePolicyIdsMock).toHaveBeenCalledWith(expect.anything(), ['msp-managed']);
    });

    it('omits an MSP-managed row from an org-scope caller when the read predicate does not admit it', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });
      readablePolicyIdsMock.mockResolvedValue([]);
      const orgApp = new Hono();
      orgApp.use('*', async (c, next) => {
        c.set('auth', makeAuth({ partnerId: PARTNER_ID }));
        await next();
      });
      orgApp.route('/', assignmentRoutes);

      expect(await listIds(`level=site&targetId=${SITE_ID}`, orgApp)).toEqual([]);
    });

    it('an org-scope caller without a partner still sees no MSP-managed row', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([
        row('org-owned', ORG_ID, null),
        row('msp-managed', null, PARTNER_ID),
      ]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });

      expect(await listIds(`level=site&targetId=${SITE_ID}`, app)).toEqual(['org-owned']);
    });

    it('omits an MSP-managed row the read predicate does not admit', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'organization', orgId: ORG_ID });
      readablePolicyIdsMock.mockResolvedValue([]);

      expect(await listIds(`level=site&targetId=${SITE_ID}`, partnerApp())).toEqual([]);
    });

    it('resolves no target owner when no row is MSP-managed', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('org-owned', ORG_ID, null)]);

      await listIds(`level=site&targetId=${SITE_ID}`, partnerApp());

      expect(resolveTargetOwnerMock).not.toHaveBeenCalled();
    });

    it('keeps an MSP-managed row on a partner-owned group target only with full partner access', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'partner_group', partnerId: PARTNER_ID });

      canManagePartnerWideMock.mockReturnValue(false);
      expect(await listIds(`level=device_group&targetId=${GROUP_ID}`, partnerApp())).toEqual([]);

      canManagePartnerWideMock.mockReturnValue(true);
      expect(await listIds(`level=device_group&targetId=${GROUP_ID}`, partnerApp())).toEqual(['msp-managed']);

      // Another partner's group: never.
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'partner_group', partnerId: OTHER_PARTNER });
      expect(await listIds(`level=device_group&targetId=${GROUP_ID}`, partnerApp())).toEqual([]);
    });

    it('keeps an MSP-managed row on the partner target itself only with full partner access', async () => {
      listAssignmentsForTargetMock.mockResolvedValue([row('msp-managed', null, PARTNER_ID)]);
      resolveTargetOwnerMock.mockResolvedValue({ kind: 'partner', partnerId: PARTNER_ID });

      canManagePartnerWideMock.mockReturnValue(false);
      expect(await listIds(`level=partner&targetId=${PARTNER_ID}`, partnerApp())).toEqual([]);

      canManagePartnerWideMock.mockReturnValue(true);
      expect(await listIds(`level=partner&targetId=${PARTNER_ID}`, partnerApp())).toEqual(['msp-managed']);
    });
  });
});
