import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// POST /users/:id/move-to-org (#12683 spec D6). The gates are the real
// middleware; the transaction and the eligibility reads are mocked here and
// run against Postgres in
// __tests__/integration/userMoveToOrg.integration.test.ts.

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const PARTNER_ID = '44444444-4444-4444-8444-444444444444';
const CALLER_ID = '55555555-5555-4555-8555-555555555555';
const CALLER_ROLE_ID = '66666666-6666-4666-8666-666666666666';
const TARGET_ROLE_ID = '77777777-7777-4777-8777-777777777777';
const SITE_A = '88888888-8888-4888-8888-888888888888';
const SITE_B = '99999999-9999-4999-8999-999999999999';
const OTHER_ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const m = vi.hoisted(() => ({
  authState: { current: null as any },
  permissionsState: { current: null as any },
  twoFa: { on: false },
  hasFullPartnerMembership: vi.fn(),
  getScopedMembership: vi.fn(),
  readTargetAccount: vi.fn(),
  assertMoveTargetEligible: vi.fn(),
  moveUserToOrgInTransaction: vi.fn(),
  revalidateMovedUserTickets: vi.fn(),
  assertCanManageTarget: vi.fn(),
  getOrgRoleForPartnerCaller: vi.fn(),
  validateAssignableRole: vi.fn(),
  resolvePartnerFocusedOrgId: vi.fn(),
  getUserEpochs: vi.fn(),
  validateStepUpGrant: vi.fn(),
  runPostCommitCleanup: vi.fn(),
  terminateUserRemoteSessions: vi.fn(),
  createAuditLogAsync: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ tx: true })) },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  getCurrentDbAccessContext: vi.fn(() => null),
}));

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn(async (c: any, next: any) => {
      c.set('auth', m.authState.current);
      return next();
    }),
  };
});

vi.mock('../services/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/permissions')>();
  return { ...actual, getUserPermissions: vi.fn(async () => m.permissionsState.current) };
});

vi.mock('../services/userDirectory', () => ({
  FULL_PARTNER_ACCESS_REQUIRED: 'Full partner organization access required',
  hasFullPartnerMembership: m.hasFullPartnerMembership,
}));

vi.mock('./auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth/schemas')>();
  return { ...actual, get ENABLE_2FA() { return m.twoFa.on; } };
});

vi.mock('./userMembers/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./userMembers/shared')>();
  return { ...actual, getScopedMembership: m.getScopedMembership };
});

vi.mock('../services/userMoveToOrg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/userMoveToOrg')>();
  return {
    ...actual,
    readTargetAccount: m.readTargetAccount,
    assertMoveTargetEligible: m.assertMoveTargetEligible,
    moveUserToOrgInTransaction: m.moveUserToOrgInTransaction,
    revalidateMovedUserTickets: m.revalidateMovedUserTickets,
  };
});

vi.mock('../services/roleAssignment', () => ({
  assertCanManageTarget: m.assertCanManageTarget,
  getOrgRoleForPartnerCaller: m.getOrgRoleForPartnerCaller,
  validateAssignableRole: m.validateAssignableRole,
}));

vi.mock('../services/roleDirectory', () => ({ resolvePartnerFocusedOrgId: m.resolvePartnerFocusedOrgId }));
vi.mock('../services/authEpochs', () => ({ getUserEpochs: m.getUserEpochs }));
vi.mock('../services/mfaStepUpGrant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mfaStepUpGrant')>();
  return { ...actual, validateStepUpGrant: m.validateStepUpGrant };
});
vi.mock('../services/authLifecycle', () => ({ runPostCommitCleanup: m.runPostCommitCleanup }));
vi.mock('../services/remoteSessionTeardown', () => ({
  TEARDOWN_FAILED: -1,
  terminateUserRemoteSessions: m.terminateUserRemoteSessions,
}));
vi.mock('../services/auditService', () => ({ createAuditLogAsync: m.createAuditLogAsync }));

import { userMoveToOrgRoutes } from './userMoveToOrg';
import { refuse } from '../services/userMoveToOrg';
import { userMoveOrgResourceDigest } from '../services/mfaStepUpGrant';

function partnerAuth(overrides: Record<string, unknown> = {}) {
  return {
    principal: { kind: 'user_session' },
    scope: 'partner',
    partnerId: PARTNER_ID,
    orgId: null,
    user: { id: CALLER_ID, email: 'tech@example.com' },
    token: { mfa: true, sid: 'sid-1', aep: 4, mep: 2 },
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (id: string) => id === ORG_ID,
    ...overrides,
  };
}

function grants(...perms: string[]) {
  return {
    permissions: perms.map((p) => {
      const [resource, action] = p.split(':');
      return { resource, action };
    }),
    partnerId: PARTNER_ID,
    orgId: null,
    roleId: CALLER_ROLE_ID,
    scope: 'partner',
  };
}

const app = new Hono().route('/users', userMoveToOrgRoutes);

const move = (body: unknown, userId = USER_ID) =>
  app.request(`/users/${userId}/move-to-org`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const body = { orgId: ORG_ID, roleId: ROLE_ID };

const moveResult = {
  siteIds: null,
  previousPartnerRoleId: TARGET_ROLE_ID,
  previousOrgAccess: 'selected',
  previousOrgIds: [ORG_ID, OTHER_ORG_ID],
  previousUsersOrgId: null,
  revokedApiKeys: [
    { id: 'key-target', orgId: ORG_ID, name: 'Target key', keyPrefix: 'brz_t' },
    { id: 'key-other', orgId: OTHER_ORG_ID, name: 'Other key', keyPrefix: 'brz_o' },
  ],
  liveServicePrincipalKeys: [{ id: 'sp-key', orgId: OTHER_ORG_ID, principalId: 'sp-1', keyPrefix: 'brz_s' }],
};

const auditCalls = () => m.createAuditLogAsync.mock.calls.map((call) => call[0]);
const auditByAction = (action: string) => auditCalls().filter((row) => row.action === action);

beforeEach(() => {
  vi.clearAllMocks();
  m.twoFa.on = false;
  m.authState.current = partnerAuth();
  m.permissionsState.current = grants('users:invite', 'users:delete');
  m.hasFullPartnerMembership.mockResolvedValue(true);
  m.getScopedMembership.mockResolvedValue({ roleId: TARGET_ROLE_ID, roleName: 'Technician', roleIsSystem: true });
  m.readTargetAccount.mockResolvedValue({ status: 'active', partnerId: PARTNER_ID, isPlatformAdmin: false, hasPassword: true });
  m.assertMoveTargetEligible.mockResolvedValue(undefined);
  m.assertCanManageTarget.mockResolvedValue(null);
  m.resolvePartnerFocusedOrgId.mockResolvedValue(ORG_ID);
  m.getOrgRoleForPartnerCaller.mockResolvedValue({ id: ROLE_ID, name: 'Org Admin', isSystem: true });
  m.validateAssignableRole.mockResolvedValue(null);
  m.getUserEpochs.mockResolvedValue({ authEpoch: 4, mfaEpoch: 2 });
  m.validateStepUpGrant.mockResolvedValue(true);
  m.moveUserToOrgInTransaction.mockResolvedValue(moveResult);
  m.revalidateMovedUserTickets.mockResolvedValue(0);
  m.runPostCommitCleanup.mockResolvedValue({ redisOk: true, permissionCacheOk: true, oauthOk: true });
  m.terminateUserRemoteSessions.mockResolvedValue(0);
});

function expectNoMove() {
  expect(m.moveUserToOrgInTransaction).not.toHaveBeenCalled();
  expect(m.runPostCommitCleanup).not.toHaveBeenCalled();
  expect(m.terminateUserRemoteSessions).not.toHaveBeenCalled();
}

describe('POST /users/:id/move-to-org gates (D1, D2)', () => {
  it('refuses a partner member without full organization access, before any lookup', async () => {
    m.hasFullPartnerMembership.mockResolvedValue(false);
    const res = await move(body);
    expect(res.status).toBe(403);
    expect(m.getScopedMembership).not.toHaveBeenCalled();
    expectNoMove();
    expect(m.createAuditLogAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['an organization-scoped token', { scope: 'organization', partnerId: null, orgId: ORG_ID }],
    ['a system token', { scope: 'system', partnerId: null }],
    ['a non-session principal', { principal: { kind: 'api_key' } }],
  ])('refuses %s', async (_label, overrides) => {
    m.authState.current = partnerAuth(overrides);
    const res = await move(body);
    expect(res.status).toBe(403);
    expect(m.getScopedMembership).not.toHaveBeenCalled();
    expectNoMove();
  });

  it.each([['users:invite'], ['users:delete']])('needs both permissions: refuses without %s', async (missing) => {
    m.permissionsState.current = grants(...['users:invite', 'users:delete'].filter((p) => p !== missing));
    const res = await move(body);
    expect(res.status).toBe(403);
    expectNoMove();
  });

  it('refuses a body with unknown fields', async () => {
    const res = await move({ ...body, orgAccess: 'all' });
    expect(res.status).toBe(400);
    expectNoMove();
  });
});

describe('POST /users/:id/move-to-org pre-check refusals', () => {
  async function expectRefused(res: Response, status: number, reason: string, resourceId = USER_ID) {
    expect(res.status).toBe(status);
    expectNoMove();
    const rows = auditByAction('user.move_to_org.refused');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      partnerId: PARTNER_ID,
      resourceId,
      result: 'failure',
      details: { orgId: ORG_ID, code: reason, phase: 'precheck' },
    });
    expect(rows[0].orgId).toBeUndefined();
    expect(auditCalls()).toHaveLength(1);
  }

  it('1: the caller themselves', async () => {
    const res = await move(body, CALLER_ID);
    await expectRefused(res, 403, 'self', CALLER_ID);
    expect((await res.json()).code).toBe('USER_MOVE_SELF');
  });

  it('2: not a member of the caller\'s partner', async () => {
    m.getScopedMembership.mockResolvedValue(null);
    await expectRefused(await move(body), 404, 'target_not_found');
  });

  it('3 to 9: an eligibility refusal answers with its code and payload', async () => {
    m.assertMoveTargetEligible.mockRejectedValue(refuse.orgMember([OTHER_ORG_ID]));
    const res = await move(body);
    await expectRefused(res, 409, 'organization_member');
    expect(await res.json()).toMatchObject({ code: 'USER_MOVE_HAS_ORG_MEMBERSHIP', orgIds: [OTHER_ORG_ID] });
  });

  it('reads eligibility against the requested org', async () => {
    m.assertMoveTargetEligible.mockRejectedValue(refuse.noSignIn());
    await expectRefused(await move(body), 409, 'no_sign_in');
    expect(m.assertMoveTargetEligible).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ hasPassword: true }),
      { userId: USER_ID, partnerId: PARTNER_ID, orgId: ORG_ID },
    );
  });

  it('10: the target outranks the caller (checked on the target\'s partner role)', async () => {
    m.assertCanManageTarget.mockResolvedValue('Cannot manage a user with a higher role');
    await expectRefused(await move(body), 403, 'rank');
    expect(m.assertCanManageTarget).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), { scope: 'partner', partnerId: PARTNER_ID },
      { roleId: TARGET_ROLE_ID, isSystem: true },
    );
  });

  it('11: an organization the caller does not reach', async () => {
    m.resolvePartnerFocusedOrgId.mockResolvedValue(null);
    await expectRefused(await move(body), 404, 'org_not_found');
  });

  it('12: a role that is not an org role of this org', async () => {
    m.getOrgRoleForPartnerCaller.mockResolvedValue(null);
    await expectRefused(await move(body), 400, 'role_invalid');
    expect(m.getOrgRoleForPartnerCaller).toHaveBeenCalledWith(ROLE_ID, { orgId: ORG_ID });
  });

  it('12: a role above the caller\'s ceiling', async () => {
    m.validateAssignableRole.mockResolvedValue('Cannot assign a role with permissions you do not have');
    await expectRefused(await move(body), 403, 'role_above_ceiling');
  });

  it('an empty site list', async () => {
    await expectRefused(await move({ ...body, siteIds: [] }), 400, 'sites_invalid');
  });
});

describe('POST /users/:id/move-to-org step-up (D2, refusal 13)', () => {
  beforeEach(() => { m.twoFa.on = true; });

  it('asks for a grant with no refused row when none was sent', async () => {
    const res = await move(body);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('STEP_UP_REQUIRED');
    expectNoMove();
    expect(m.createAuditLogAsync).not.toHaveBeenCalled();
  });

  it('refuses a sent grant that does not validate, and records it', async () => {
    m.validateStepUpGrant.mockResolvedValue(false);
    const res = await move({ ...body, stepUpGrant: GRANT_ID });
    expect(res.status).toBe(403);
    expectNoMove();
    expect(auditByAction('user.move_to_org.refused')[0].details).toMatchObject({ code: 'step_up_refused', phase: 'precheck' });
  });

  it('binds the grant to the user, org, role and sorted sites, and hands it to the transaction', async () => {
    const res = await move({ ...body, siteIds: [SITE_B, SITE_A], stepUpGrant: GRANT_ID });
    expect(res.status).toBe(200);
    const binding = {
      userId: CALLER_ID,
      operation: 'user_move_org',
      authEpoch: 4,
      mfaEpoch: 2,
      sid: 'sid-1',
      resourceDigest: userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID, siteIds: [SITE_A, SITE_B] }),
    };
    expect(m.validateStepUpGrant).toHaveBeenCalledWith(GRANT_ID, binding);
    expect(m.moveUserToOrgInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      siteIds: [SITE_A, SITE_B],
      stepUp: { grantId: GRANT_ID, binding, consumption: { consumed: false } },
    }));
    expect(auditByAction('user.move_to_org.source')[0].details.stepUp).toBe('grant');
  });
});

describe('userMoveOrgResourceDigest', () => {
  it('is the same for any site order and id case, and differs for another site set', () => {
    const a = userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID, siteIds: [SITE_A, SITE_B] });
    const b = userMoveOrgResourceDigest({ userId: USER_ID.toUpperCase(), orgId: ORG_ID, roleId: ROLE_ID, siteIds: [SITE_B, SITE_A] });
    expect(a).toBe(b);
    expect(userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID, siteIds: [SITE_A] })).not.toBe(a);
    expect(userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID, siteIds: null }))
      .toBe(userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID }));
    expect(userMoveOrgResourceDigest({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID }))
      .not.toBe(userMoveOrgResourceDigest({ userId: USER_ID, orgId: OTHER_ORG_ID, roleId: ROLE_ID }));
  });
});

describe('POST /users/:id/move-to-org transaction outcomes', () => {
  it('a refusal from the locked re-check answers with its code and a locked-phase row', async () => {
    m.moveUserToOrgInTransaction.mockRejectedValue(refuse.changed());
    const res = await move(body);
    expect(res.status).toBe(409);
    expect(m.runPostCommitCleanup).not.toHaveBeenCalled();
    expect(auditByAction('user.move_to_org.refused')[0].details).toMatchObject({ code: 'changed', phase: 'locked' });
    expect(auditByAction('user.move_to_org.source')).toHaveLength(0);
  });

  it('a lock race that survives the retries is a 409, not a 500', async () => {
    m.moveUserToOrgInTransaction.mockRejectedValue(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    const res = await move(body);
    expect(res.status).toBe(409);
    expect(m.moveUserToOrgInTransaction).toHaveBeenCalledTimes(3);
    expect(auditByAction('user.move_to_org.refused')[0].details).toMatchObject({ code: 'busy', phase: 'locked' });
  });

  it('passes the checked target role and the caller\'s role to the transaction', async () => {
    await move(body);
    expect(m.moveUserToOrgInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      caller: { userId: CALLER_ID, partnerId: PARTNER_ID, roleId: CALLER_ROLE_ID },
      userId: USER_ID,
      orgId: ORG_ID,
      roleId: ROLE_ID,
      siteIds: undefined,
      checkedTargetRoleId: TARGET_ROLE_ID,
      stepUp: null,
    }));
  });
});

describe('POST /users/:id/move-to-org success (D6 after commit, D7)', () => {
  it('answers with the new membership and runs the cleanup after the commit', async () => {
    const res = await move(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: USER_ID, orgId: ORG_ID, roleId: ROLE_ID, siteIds: null });
    const committed = m.moveUserToOrgInTransaction.mock.invocationCallOrder[0]!;
    expect(m.runPostCommitCleanup).toHaveBeenCalledWith(USER_ID);
    expect(m.runPostCommitCleanup.mock.invocationCallOrder[0]).toBeGreaterThan(committed);
    expect(m.terminateUserRemoteSessions).toHaveBeenCalledWith(USER_ID);
    expect(m.revalidateMovedUserTickets).toHaveBeenCalledWith(USER_ID, { partnerId: PARTNER_ID, orgId: ORG_ID, actorId: CALLER_ID });
    // The success rows are handed over before the ticket loop starts.
    const lastAudit = Math.max(...m.createAuditLogAsync.mock.invocationCallOrder);
    expect(m.revalidateMovedUserTickets.mock.invocationCallOrder[0]).toBeGreaterThan(lastAudit);
  });

  it('writes the source row on the partner axis and the target row on the org, sharing moveId', async () => {
    m.terminateUserRemoteSessions.mockResolvedValue(-1);
    await move(body);
    const [source] = auditByAction('user.move_to_org.source');
    const [target] = auditByAction('user.move_to_org.target');
    expect(source.orgId).toBeUndefined();
    expect(source.partnerId).toBe(PARTNER_ID);
    expect(target.orgId).toBe(ORG_ID);
    expect(source.details.moveId).toEqual(expect.any(String));
    expect(target.details.moveId).toBe(source.details.moveId);

    const common = {
      orgId: ORG_ID, roleId: ROLE_ID, roleName: 'Org Admin', siteIds: null, stepUp: 'disabled_2fa',
      redisOk: true, oauthOk: true, teardownFailed: true, actorScope: 'partner',
    };
    expect(source.details).toMatchObject({
      ...common,
      previousPartnerRoleId: TARGET_ROLE_ID,
      previousPartnerRoleName: 'Technician',
      previousOrgAccess: 'selected',
      previousOrgIds: [ORG_ID, OTHER_ORG_ID],
      previousUsersOrgId: null,
      revokedApiKeys: [
        { id: 'key-target', orgId: ORG_ID, keyPrefix: 'brz_t' },
        { id: 'key-other', orgId: OTHER_ORG_ID, keyPrefix: 'brz_o' },
      ],
      liveServicePrincipalKeys: moveResult.liveServicePrincipalKeys,
    });
    expect(target.details).toMatchObject({ ...common, revokedApiKeyCount: 1 });
    // None of the partner's other customers, nor the partner role, on the org's row.
    for (const field of ['previousPartnerRoleId', 'previousPartnerRoleName', 'previousOrgAccess', 'previousOrgIds',
      'previousUsersOrgId', 'revokedApiKeys', 'liveServicePrincipalKeys']) {
      expect(target.details).not.toHaveProperty(field);
    }
    expect(JSON.stringify(target)).not.toContain(OTHER_ORG_ID);
  });

  it('writes one api_key.revoke row per revoked key, on the key\'s own org', async () => {
    await move(body);
    const rows = auditByAction('api_key.revoke');
    expect(rows).toHaveLength(2);
    const moveId = auditByAction('user.move_to_org.source')[0].details.moveId;
    expect(rows.map((r) => [r.orgId, r.resourceId])).toEqual([[ORG_ID, 'key-target'], [OTHER_ORG_ID, 'key-other']]);
    for (const row of rows) {
      expect(row.details).toEqual({ keyPrefix: expect.any(String), reason: 'moved-to-org', moveId });
      expect(JSON.stringify(row)).not.toContain(row.orgId === ORG_ID ? OTHER_ORG_ID : `"${ORG_ID}"`);
    }
    expect(auditByAction('user.move_to_org.refused')).toHaveLength(0);
  });
});
