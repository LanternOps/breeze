import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// Partner-side org member routes (#12683 spec D1–D5). The gates are the real
// middleware; the handlers they reach are the shared /users handlers, mocked
// here and covered by routes/users.test.ts and the integration suite
// (__tests__/integration/orgUsersPartnerManaged.integration.test.ts).

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const PARTNER_ID = '44444444-4444-4444-8444-444444444444';
const CALLER_ID = '55555555-5555-4555-8555-555555555555';

const {
  authState,
  permissionsState,
  hasFullPartnerMembershipMock,
  listScopedUsersMock,
  resolvePartnerFocusedOrgIdMock,
  getOrgRoleForPartnerCallerMock,
  handlers,
} = vi.hoisted(() => {
  const ok = (name: string) => vi.fn(async (c: any, ..._rest: any[]) => c.json({ handled: name }));
  return {
    authState: { current: null as any },
    permissionsState: { current: null as any },
    hasFullPartnerMembershipMock: vi.fn(),
    listScopedUsersMock: vi.fn(),
    resolvePartnerFocusedOrgIdMock: vi.fn(),
    getOrgRoleForPartnerCallerMock: vi.fn(),
    handlers: {
      handleInvite: ok('invite'),
      handleResendInvite: ok('resend'),
      handleAssignMemberRole: ok('role'),
      handleRemoveMember: ok('remove'),
      handleResetMemberMfa: ok('mfa'),
    },
  };
});

vi.mock('../db', () => ({
  db: {},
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
      c.set('auth', authState.current);
      return next();
    }),
  };
});

vi.mock('../services/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/permissions')>();
  return { ...actual, getUserPermissions: vi.fn(async () => permissionsState.current) };
});

vi.mock('../services/userDirectory', () => ({
  FULL_PARTNER_ACCESS_REQUIRED: 'Full partner organization access required',
  hasFullPartnerMembership: hasFullPartnerMembershipMock,
  listScopedUsers: listScopedUsersMock,
}));

vi.mock('../services/roleDirectory', () => ({
  resolvePartnerFocusedOrgId: resolvePartnerFocusedOrgIdMock,
}));

vi.mock('../services/roleAssignment', () => ({
  getOrgRoleForPartnerCaller: getOrgRoleForPartnerCallerMock,
}));

vi.mock('./userMembers/invite', () => ({
  handleInvite: handlers.handleInvite,
  handleResendInvite: handlers.handleResendInvite,
}));

vi.mock('./userMembers/manage', () => ({
  handleAssignMemberRole: handlers.handleAssignMemberRole,
  handleRemoveMember: handlers.handleRemoveMember,
  handleResetMemberMfa: handlers.handleResetMemberMfa,
}));

import { orgUserRoutes } from './orgUsers';

function partnerAuth(overrides: Record<string, unknown> = {}) {
  return {
    principal: { kind: 'user_session' },
    scope: 'partner',
    partnerId: PARTNER_ID,
    orgId: null,
    user: { id: CALLER_ID, email: 'tech@example.com' },
    token: { mfa: true },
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
    roleId: ROLE_ID,
    scope: 'partner',
  };
}

const app = new Hono().route('/orgs', orgUserRoutes);

const send = (method: string, path: string, body?: unknown) =>
  app.request(`/orgs${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const inviteBody = { email: 'new@example.com', name: 'New Person', roleId: ROLE_ID };

const writeRoutes = [
  { name: 'invite', method: 'POST', path: `/${ORG_ID}/users/invite`, body: inviteBody, handler: 'handleInvite', perm: 'users:invite' },
  { name: 'resend', method: 'POST', path: `/${ORG_ID}/users/${USER_ID}/resend-invite`, body: undefined, handler: 'handleResendInvite', perm: 'users:invite' },
  { name: 'role', method: 'POST', path: `/${ORG_ID}/users/${USER_ID}/role`, body: { roleId: ROLE_ID }, handler: 'handleAssignMemberRole', perm: 'users:write' },
  { name: 'remove', method: 'DELETE', path: `/${ORG_ID}/users/${USER_ID}`, body: undefined, handler: 'handleRemoveMember', perm: 'users:delete' },
  { name: 'mfa reset', method: 'POST', path: `/${ORG_ID}/users/${USER_ID}/mfa/reset`, body: undefined, handler: 'handleResetMemberMfa', perm: 'users:write' },
] as const;

const allRoutes = [
  { name: 'list', method: 'GET', path: `/${ORG_ID}/users`, body: undefined, perm: 'users:read' },
  ...writeRoutes,
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  authState.current = partnerAuth();
  permissionsState.current = grants('*:*');
  hasFullPartnerMembershipMock.mockResolvedValue(true);
  resolvePartnerFocusedOrgIdMock.mockImplementation(async (_auth: unknown, orgId: string) => orgId);
  listScopedUsersMock.mockResolvedValue([{ id: USER_ID }]);
});

describe('GET /orgs/:orgId/users', () => {
  it('lists the org members at organization scope', async () => {
    const res = await send('GET', `/${ORG_ID}/users`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ id: USER_ID }] });
    expect(listScopedUsersMock).toHaveBeenCalledWith({ scope: 'organization', orgId: ORG_ID });
  });
});

describe('gates (D1, D2)', () => {
  it.each(allRoutes)('$name refuses an organization token', async (route) => {
    authState.current = partnerAuth({ scope: 'organization', partnerId: null, orgId: ORG_ID });
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(403);
    expect(hasFullPartnerMembershipMock).not.toHaveBeenCalled();
  });

  it.each(allRoutes)('$name refuses a system token', async (route) => {
    authState.current = partnerAuth({ scope: 'system', partnerId: null });
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(403);
  });

  it.each(allRoutes)('$name refuses a principal that is not an interactive session', async (route) => {
    authState.current = partnerAuth({ principal: { kind: 'api_key', apiKeyId: 'key-1' } });
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(403);
    expect(hasFullPartnerMembershipMock).not.toHaveBeenCalled();
  });

  it.each(allRoutes)('$name refuses a partner member without full org access', async (route) => {
    hasFullPartnerMembershipMock.mockResolvedValue(false);
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Full partner organization access required' });
  });

  it('checks the membership even when the token carries no org allowlist', async () => {
    // routes/users.ts skips its gate in that case; these routes never do.
    authState.current = partnerAuth({ accessibleOrgIds: null });
    hasFullPartnerMembershipMock.mockResolvedValue(false);
    const res = await send('GET', `/${ORG_ID}/users`);
    expect(res.status).toBe(403);
  });

  it.each(allRoutes)('$name refuses a caller without $perm', async (route) => {
    permissionsState.current = grants('devices:read');
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(403);
    expect(listScopedUsersMock).not.toHaveBeenCalled();
    for (const fn of Object.values(handlers)) expect(fn).not.toHaveBeenCalled();
  });

  it.each(allRoutes)('$name is allowed with exactly $perm', async (route) => {
    permissionsState.current = grants(route.perm);
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(200);
  });

  it.each(allRoutes)('$name answers 404 for an org the caller cannot reach, before any handler', async (route) => {
    resolvePartnerFocusedOrgIdMock.mockResolvedValue(null);
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
    expect(listScopedUsersMock).not.toHaveBeenCalled();
    for (const fn of Object.values(handlers)) expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a path org id that is not a uuid', async () => {
    const res = await send('GET', '/not-a-uuid/users');
    expect(res.status).toBe(400);
  });
});

describe('invite body (D4)', () => {
  it.each([
    ['orgAccess', { orgAccess: 'all' }],
    ['orgIds', { orgIds: [ORG_ID] }],
    ['deviceGroupIds', { deviceGroupIds: [ORG_ID] }],
    ['an unknown key', { partnerId: PARTNER_ID }],
  ])('rejects %s with 400', async (_name, extra) => {
    const res = await send('POST', `/${ORG_ID}/users/invite`, { ...inviteBody, ...extra });
    expect(res.status).toBe(400);
    expect(handlers.handleInvite).not.toHaveBeenCalled();
  });

  it('passes siteIds through to the shared handler', async () => {
    const siteIds = ['66666666-6666-4666-8666-666666666666'];
    const res = await send('POST', `/${ORG_ID}/users/invite`, { ...inviteBody, siteIds });
    expect(res.status).toBe(200);
    expect(handlers.handleInvite.mock.calls[0]![3]).toEqual({ ...inviteBody, siteIds });
  });
});

describe('shared handlers get the org scope and the partner-caller options (D3, D5, D7)', () => {
  it.each(writeRoutes)('$name', async (route) => {
    const res = await send(route.method, route.path, route.body);
    expect(res.status).toBe(200);
    const fn = handlers[route.handler];
    expect(fn).toHaveBeenCalledTimes(1);
    const call = fn.mock.calls[0] as unknown[];
    expect(call[2]).toEqual({ scope: 'organization', orgId: ORG_ID });
    if (route.handler !== 'handleInvite') expect(call[3]).toBe(USER_ID);
    if (route.handler === 'handleAssignMemberRole') expect(call[4]).toBe(ROLE_ID);

    const opts = call[call.length - 1] as any;
    expect(opts.auditDetails).toEqual({ actorScope: 'partner' });
    expect(typeof opts.lockCaller).toBe('function');
    if (route.handler === 'handleInvite') {
      expect(opts.partnerInviter).toEqual({ userId: CALLER_ID, partnerId: PARTNER_ID });
    } else {
      expect(opts.partnerInviter).toBeUndefined();
    }

    getOrgRoleForPartnerCallerMock.mockResolvedValue({ id: ROLE_ID });
    await opts.resolveRole(ROLE_ID);
    expect(getOrgRoleForPartnerCallerMock).toHaveBeenCalledWith(ROLE_ID, { orgId: ORG_ID });
  });

  it('pins the D1 re-check to the role requirePermission resolved', async () => {
    await send('DELETE', `/${ORG_ID}/users/${USER_ID}`);
    const opts = handlers.handleRemoveMember.mock.calls[0]![4] as any;
    const forShare = vi.fn().mockResolvedValue([{ orgAccess: 'all', roleId: 'another-role' }]);
    const tx = { select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: forShare }) }) }) }) };
    await expect(opts.lockCaller(tx)).rejects.toThrow('Your access changed while this request ran; retry');
    expect(forShare).toHaveBeenCalledWith('share');
  });
});
