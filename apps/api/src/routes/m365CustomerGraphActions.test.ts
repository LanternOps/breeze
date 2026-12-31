import { beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the positional db mocks below do not model it.
vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
import { Hono } from 'hono';
import { M365_PERMISSION_PROFILES } from '@breeze/shared/m365';

const CURRENT_MANIFEST_VERSION = M365_PERMISSION_PROFILES['customer-graph-actions'].version;
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555';
const TENANT_ID = '66666666-6666-4666-8666-666666666666';
const READ_CONNECTION_ID = '99999999-9999-4999-8999-999999999999';
const READ_ATTEMPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

type AuthState = {
  scope: 'organization' | 'partner' | 'system';
  orgId: string | null;
  partnerOrgAccess: 'all' | 'selected' | 'none' | null;
  accessibleOrgIds: string[] | null;
  permissions: Set<'organizations:read' | 'organizations:write'>;
  mfa: boolean;
  /** A defined value (including []) is a SITE CEILING — services/siteCeilingAccess.ts. */
  allowedSiteIds?: string[];
};

const { authRef, mocks } = vi.hoisted(() => ({
  authRef: { current: null as AuthState | null },
  mocks: {
    list: vi.fn(),
    listStale: vi.fn(),
    initiate: vi.fn(),
    upgrade: vi.fn(),
    retest: vi.fn(),
    disconnect: vi.fn(),
    onboardingEnabled: vi.fn(() => true),
    onboardingAvailability: vi.fn((): string => 'enabled'),
    buildBindingCookie: vi.fn(() => 'binding-cookie=opaque; HttpOnly; SameSite=Lax'),
    buildActionsBindingCookie: vi.fn(() => 'breeze_m365_graph_actions_consent=opaque; Path=/api/v1/m365/actions-consent/callback; HttpOnly; SameSite=Lax'),
    audit: vi.fn(),
    canAccessOrg: vi.fn(),
    // read-surface mocks, used only by the cross-mount regression suite below —
    // both routers mount on `/m365` in index.ts, so the read module has to be
    // mocked too whenever both routers are exercised on one app.
    readList: vi.fn(),
    readInitiate: vi.fn(),
    readRetest: vi.fn(),
    readDisconnect: vi.fn(),
    readOnboardingEnabled: vi.fn(() => true),
    readAudit: vi.fn(),
    pending: vi.fn(),
    continueConsent: vi.fn(),
    cancelConfirmation: vi.fn(),
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    const state = authRef.current;
    if (!state) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', {
      ...state,
      partnerId: state.scope === 'partner' ? '77777777-7777-4777-8777-777777777777' : null,
      user: { id: USER_ID, email: 'admin@example.com', name: 'Admin', isPlatformAdmin: false },
      token: { mfa: state.mfa },
      canAccessOrg: mocks.canAccessOrg,
      orgCondition: () => undefined,
    });
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'Not authenticated' }, 401);
    if (!auth.permissions.has(`${resource}:${action}`)) return c.json({ error: 'Permission denied' }, 403);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (!c.get('auth')?.mfa) return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'organizations', action: 'read' },
    ORGS_WRITE: { resource: 'organizations', action: 'write' },
  },
}));

vi.mock('../services/m365ControlPlane/writeActionConnectionService', async (importActual) => ({
  ...await importActual<typeof import('../services/m365ControlPlane/writeActionConnectionService')>(),
  listCustomerGraphActionsConnections: mocks.list,
  listStaleManifestCustomerGraphActionsConnections: mocks.listStale,
  initiateCustomerGraphActionsConsent: mocks.initiate,
  initiateCustomerGraphActionsUpgradeConsent: mocks.upgrade,
  retestCustomerGraphActionsConnection: mocks.retest,
  disconnectCustomerGraphActionsConnection: mocks.disconnect,
  readPendingCustomerGraphActionsTenantConfirmation: mocks.pending,
  continueCustomerGraphActionsConsent: mocks.continueConsent,
  cancelCustomerGraphActionsTenantConfirmation: mocks.cancelConfirmation,
}));

vi.mock('../services/m365ControlPlane/writeActionRuntimeConfig', () => ({
  isM365CustomerGraphActionsOnboardingEnabledForOrg: mocks.onboardingEnabled,
  m365CustomerGraphActionsOnboardingAvailability: mocks.onboardingAvailability,
}));

// Real read module, mocked only in its consent-lifecycle exports — needed so
// the cross-mount regression suite can mount m365CustomerGraphReadRoutes for
// real, exactly as index.ts does, without hitting the database.
vi.mock('../services/m365ControlPlane/connectionService', async (importActual) => ({
  ...await importActual<typeof import('../services/m365ControlPlane/connectionService')>(),
  listCustomerGraphReadConnections: mocks.readList,
  initiateCustomerGraphReadConsent: mocks.readInitiate,
  retestCustomerGraphReadConnection: mocks.readRetest,
  disconnectCustomerGraphReadConnection: mocks.readDisconnect,
}));

vi.mock('../services/m365ControlPlane/runtimeConfig', () => ({
  isM365CustomerGraphReadOnboardingEnabledForOrg: mocks.readOnboardingEnabled,
  m365CustomerGraphReadOnboardingAvailability: () => 'enabled',
}));

vi.mock('../services/m365ControlPlane/browserBinding', () => ({
  buildM365ConsentBindingCookie: mocks.buildBindingCookie,
  buildM365ActionsConsentBindingCookie: mocks.buildActionsBindingCookie,
}));

vi.mock('../services/m365ControlPlane/metrics', () => ({
  M365_CUSTOMER_GRAPH_ACTIONS_OUTCOMES: [
    'initiated', 'identity_verification_started', 'active', 'degraded', 'revoked',
    'grant_missing', 'grant_unexpected', 'manifest_stale', 'executor_unavailable',
  ],
  recordM365CustomerGraphActionsEvent: mocks.audit,
  M365_CUSTOMER_GRAPH_READ_OUTCOMES: [
    'initiated', 'identity_verification_started', 'active', 'degraded', 'revoked',
    'grant_missing', 'grant_unexpected', 'manifest_stale', 'executor_unavailable',
  ],
  recordM365CustomerGraphReadEvent: mocks.readAudit,
}));

import { m365CustomerGraphActionsRoutes } from './m365CustomerGraphActions';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { m365CustomerGraphReadRoutes } from './m365CustomerGraphRead';

const requiredGrant = {
  resourceApplicationId: '00000003-0000-0000-c000-000000000000',
  appRoleId: '741f803b-c850-494e-b5df-cde7c675a1ca',
  value: 'User.ReadWrite.All',
};

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    orgId: ORG_ID,
    tenantId: TENANT_ID,
    clientId: '88888888-8888-4888-8888-888888888888',
    profile: 'customer-graph-actions',
    permissionManifestVersion: CURRENT_MANIFEST_VERSION,
    observedGrants: [requiredGrant],
    consentAttemptId: ATTEMPT_ID,
    grantsVerifiedAt: new Date('2026-07-14T10:00:00.000Z'),
    displayName: 'Contoso',
    status: 'active',
    lastVerifiedAt: new Date('2026-07-14T10:00:00.000Z'),
    lastErrorCode: null,
    grantHealth: {
      state: 'active',
      requiredGrants: [requiredGrant],
      observedGrants: [requiredGrant],
      missingGrants: [],
      unexpectedGrants: [],
    },
    clientSecret: 'must-not-leak',
    vaultRef: 'akv://must-not-leak',
    credentialVersion: 'must-not-leak',
    rawState: 'must-not-leak',
    codeVerifier: 'must-not-leak',
    administratorObjectId: 'must-not-leak',
    ...overrides,
  };
}

function readConnection(overrides: Record<string, unknown> = {}) {
  return connection({
    id: READ_CONNECTION_ID,
    profile: 'customer-graph-read',
    consentAttemptId: READ_ATTEMPT_ID,
    ...overrides,
  });
}

function auth(overrides: Partial<AuthState> = {}): AuthState {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerOrgAccess: null,
    accessibleOrgIds: [ORG_ID],
    permissions: new Set(['organizations:read', 'organizations:write']),
    mfa: true,
    ...overrides,
  };
}

function app(): Hono {
  const target = new Hono();
  target.route('/m365/customer-graph-actions', m365CustomerGraphActionsRoutes);
  return target;
}

/** Mounts both routers exactly as index.ts does — the shape review flagged as colliding. */
function mountedLikeIndex(): Hono {
  const target = new Hono();
  target.route('/m365', m365CustomerGraphReadRoutes);
  target.route('/m365/customer-graph-actions', m365CustomerGraphActionsRoutes);
  return target;
}

beforeEach(() => {
  vi.clearAllMocks();
  authRef.current = auth();
  mocks.onboardingEnabled.mockReturnValue(true);
  mocks.list.mockResolvedValue([]);
  mocks.listStale.mockResolvedValue([]);
  mocks.initiate.mockResolvedValue({
    connection: connection({ status: 'pending-consent', tenantId: null }),
    binding: {
      phase: 'identity_verification', rawState: 'one-time-state', connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, tenantId: null,
    },
    authorizationUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?server-built=true',
  });
  mocks.upgrade.mockResolvedValue({
    connection: connection(),
    binding: {
      phase: 'identity_verification', rawState: 'upgrade-state', connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, tenantId: TENANT_ID,
    },
    authorizationUrl: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize?state=upgrade-state`,
  });
  mocks.retest.mockResolvedValue(connection());
  mocks.disconnect.mockResolvedValue(connection({
    tenantId: null, clientId: '', displayName: null, status: 'revoked',
    permissionManifestVersion: CURRENT_MANIFEST_VERSION, observedGrants: [], grantsVerifiedAt: null,
    lastVerifiedAt: null, grantHealth: undefined,
  }));
  mocks.buildBindingCookie.mockReturnValue('binding-cookie=opaque; HttpOnly; SameSite=Lax');
  mocks.buildActionsBindingCookie.mockReturnValue(
    'breeze_m365_graph_actions_consent=opaque; Path=/api/v1/m365/actions-consent/callback; HttpOnly; SameSite=Lax',
  );
  mocks.canAccessOrg.mockImplementation(
    (orgId: string) => authRef.current?.accessibleOrgIds === null
      || authRef.current?.accessibleOrgIds.includes(orgId) === true,
  );

  mocks.readOnboardingEnabled.mockReturnValue(true);
  mocks.readList.mockResolvedValue([]);
  mocks.readInitiate.mockResolvedValue({
    connection: readConnection({ status: 'pending-consent', tenantId: null }),
    binding: {
      phase: 'identity_verification', rawState: 'read-one-time-state', connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, tenantId: null,
    },
    authorizationUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?read-built=true',
  });
  mocks.readRetest.mockResolvedValue(readConnection());
  mocks.readDisconnect.mockResolvedValue(readConnection({ status: 'revoked' }));
});

describe('GET /m365/customer-graph-actions/connections', () => {
  it('requires authentication and ORGS_READ', async () => {
    authRef.current = null;
    expect((await app().request('/m365/customer-graph-actions/connections')).status).toBe(401);

    authRef.current = auth({ permissions: new Set(['organizations:write']) });
    expect((await app().request('/m365/customer-graph-actions/connections')).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('lets an organization-scoped administrator use its concrete organization', async () => {
    const response = await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`);
    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith(ORG_ID);
    await expect(response.json()).resolves.toMatchObject({
      profile: { id: 'customer-graph-actions', displayName: 'Customer Graph Actions', manifestVersion: CURRENT_MANIFEST_VERSION },
      onboardingEnabled: true,
      connection: null,
    });
  });

  it('returns the exact safe envelope and strips every credential/session/admin field', async () => {
    mocks.list.mockResolvedValue([connection()]);
    const response = await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`);
    const body = await response.json();
    expect(body.profile.requiredGrants).toContainEqual(requiredGrant);
    expect(body.connection).toEqual({
      id: CONNECTION_ID,
      tenantId: TENANT_ID,
      clientId: '88888888-8888-4888-8888-888888888888',
      displayName: 'Contoso',
      status: 'active',
      grantHealth: 'active',
      manifestVersion: CURRENT_MANIFEST_VERSION,
      currentManifestVersion: CURRENT_MANIFEST_VERSION,
      observedGrants: [requiredGrant],
      missingGrants: [],
      unexpectedGrants: [],
      grantsVerifiedAt: '2026-07-14T10:00:00.000Z',
      // A row verified before the column existed reads as exact (#12085).
      grantReconciliationMode: 'exact',
      lastVerifiedAt: '2026-07-14T10:00:00.000Z',
      lastErrorCode: null,
    });
    const serialized = JSON.stringify(body);
    for (const secret of ['must-not-leak', 'one-time-state']) expect(serialized).not.toContain(secret);
    for (const forbidden of ['clientSecret', 'vaultRef', 'credentialVersion', 'consentAttemptId', 'rawState', 'codeVerifier', 'administratorObjectId']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('reports which switch is off via onboardingAvailability (#9319)', async () => {
    mocks.onboardingEnabled.mockReturnValue(false);
    mocks.onboardingAvailability.mockReturnValueOnce('org_not_enabled');
    const body = await (await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`)).json();
    expect(body.onboardingEnabled).toBe(false);
    expect(body.onboardingAvailability).toBe('org_not_enabled');
    expect(mocks.onboardingAvailability).toHaveBeenCalledWith(ORG_ID);
  });

  it('reports onboarding disabled without hiding an existing connection', async () => {
    mocks.onboardingEnabled.mockReturnValue(false);
    mocks.list.mockResolvedValue([connection()]);
    const body = await (await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`)).json();
    expect(body.onboardingEnabled).toBe(false);
    expect(body.connection.id).toBe(CONNECTION_ID);
  });

  it('exposes graph_token_only mode on an active connection (#12085)', async () => {
    mocks.list.mockResolvedValue([connection({ grantReconciliationMode: 'graph_token_only' })]);
    const body = await (await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`)).json();
    expect(body.connection).toMatchObject({ status: 'active', grantHealth: 'active', grantReconciliationMode: 'graph_token_only' });
  });

  it('reports no reconciliation mode before any grant observation (#12085)', async () => {
    mocks.list.mockResolvedValue([connection({
      status: 'degraded', observedGrants: [], grantsVerifiedAt: null, grantReconciliationMode: null,
      lastErrorCode: 'grant_reconciliation_unavailable', grantHealth: undefined,
    })]);
    const body = await (await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`)).json();
    expect(body.connection.grantReconciliationMode).toBeNull();
  });

  it('returns no definitive drift when the first verified reconciliation is unavailable', async () => {
    mocks.list.mockResolvedValue([connection({
      status: 'degraded',
      observedGrants: [],
      grantsVerifiedAt: null,
      lastErrorCode: 'grant_reconciliation_unavailable',
      grantHealth: undefined,
    })]);

    const body = await (await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`)).json();
    expect(body.connection).toMatchObject({
      status: 'degraded',
      observedGrants: [],
      missingGrants: [],
      unexpectedGrants: [],
      grantsVerifiedAt: null,
      lastErrorCode: 'grant_reconciliation_unavailable',
    });
  });
});

const mutationRequests = [
  ['consent', (orgId = ORG_ID) => app().request(`/m365/customer-graph-actions/connections/consent?orgId=${orgId}`, { method: 'POST' })],
  ['retest', (orgId = ORG_ID) => app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${orgId}`, { method: 'POST' })],
  ['disconnect', (orgId = ORG_ID) => app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect?orgId=${orgId}`, { method: 'POST' })],
  ['upgrade-consent', (orgId = ORG_ID) => app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/upgrade-consent?orgId=${orgId}`, { method: 'POST' })],
] as const;

describe('GET /m365/customer-graph-actions/connections/stale-manifest', () => {
  const URL_PATH = '/m365/customer-graph-actions/connections/stale-manifest';
  const staleRow = {
    id: CONNECTION_ID,
    orgId: ORG_ID,
    orgName: 'Acme',
    displayName: 'Contoso',
    tenantId: TENANT_ID,
    manifestVersion: 2,
    currentManifestVersion: M365_PERMISSION_PROFILES['customer-graph-actions'].version,
    status: 'active',
    lastVerifiedAt: '2026-07-14T10:00:00.000Z',
  };

  it('requires authentication and organizations:read', async () => {
    authRef.current = null;
    expect((await app().request(URL_PATH)).status).toBe(401);

    authRef.current = auth({ scope: 'partner', orgId: null, permissions: new Set(['organizations:write']) });
    expect((await app().request(URL_PATH)).status).toBe(403);
    expect(mocks.listStale).not.toHaveBeenCalled();
  });

  it('returns the partner-scoped list with the current manifest version', async () => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: null });
    mocks.listStale.mockResolvedValue([staleRow]);

    const response = await app().request(URL_PATH);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      currentManifestVersion: M365_PERMISSION_PROFILES['customer-graph-actions'].version,
      connections: [staleRow],
    });
    expect(mocks.listStale).toHaveBeenCalledTimes(1);
  });

  it('is not shadowed by the /connections list route (no orgId required)', async () => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: null });
    const response = await app().request(URL_PATH);
    expect(response.status).toBe(200);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('refuses an organization-scoped token with a partner-scope message', async () => {
    const response = await app().request(URL_PATH);

    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/partner/i);
    expect(mocks.listStale).not.toHaveBeenCalled();
  });

  it.each(['?orgId=' + ORG_ID, '?foo=bar', '?limit=5'])('rejects any query parameter (%s) with 400', async (query) => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: null });

    const response = await app().request(`${URL_PATH}${query}`);

    expect(response.status).toBe(400);
    expect(mocks.listStale).not.toHaveBeenCalled();
  });

  it('serialises exactly the nine safe keys and nothing else', async () => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: null });
    mocks.listStale.mockResolvedValue([{
      ...staleRow,
      observedGrants: [requiredGrant], observed_grants: [requiredGrant],
      vaultRef: 'akv://must-not-leak', credentialVersion: 'must-not-leak',
      clientId: '88888888-8888-4888-8888-888888888888', client_id: 'must-not-leak',
    }]);

    const body = await (await app().request(URL_PATH)).json();

    expect(Object.keys(body.connections[0]).sort()).toEqual([
      'currentManifestVersion', 'displayName', 'id', 'lastVerifiedAt', 'manifestVersion',
      'orgId', 'orgName', 'status', 'tenantId',
    ]);
    expect(JSON.stringify(body)).not.toContain('must-not-leak');
  });
});

describe.each(mutationRequests)('%s authorization', (_name, request) => {
  it('requires ORGS_WRITE', async () => {
    authRef.current = auth({ permissions: new Set(['organizations:read']) });
    expect((await request()).status).toBe(403);
  });

  it('requires current MFA', async () => {
    authRef.current = auth({ mfa: false });
    expect((await request()).status).toBe(403);
  });

  it('allows an organization-scoped administrator without applying the partner-wide guard', async () => {
    expect((await request()).status).toBe(200);
  });

  it('denies selected partner scope and allows full partner scope for a concrete accessible org', async () => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'selected' });
    expect((await request(ORG_ID)).status).toBe(403);

    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all' });
    expect((await request(ORG_ID)).status).toBe(200);
  });

  it('rejects all-organizations operation without a concrete organization', async () => {
    authRef.current = auth({
      scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: [ORG_ID, OTHER_ORG_ID],
    });
    expect((await request('')).status).toBe(400);
  });
});

describe('POST /m365/customer-graph-actions/connections/consent', () => {
  it('creates one browser-bound attempt, audits safe identifiers, and returns only the server URL', async () => {
    const response = await app().request(`/m365/customer-graph-actions/connections/consent?orgId=${ORG_ID}`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mocks.initiate).toHaveBeenCalledWith({ orgId: ORG_ID, actorId: USER_ID });
    // Must set the cookie via the ACTIONS-profile binding, never the read one —
    // the two carry distinct cookie names/paths/HMAC contexts (browserBinding.ts).
    expect(mocks.buildActionsBindingCookie).toHaveBeenCalledWith({
      phase: 'identity_verification', rawState: 'one-time-state', connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, tenantId: null,
    });
    expect(mocks.buildBindingCookie).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).toContain('breeze_m365_graph_actions_consent=');
    expect(response.headers.get('set-cookie')).toContain('Path=/api/v1/m365/actions-consent/callback');
    await expect(response.json()).resolves.toEqual({
      adminConsentUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?server-built=true',
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      event: 'm365.customer_graph_actions.consent_initiated',
      connectionId: CONNECTION_ID,
      profile: 'customer-graph-actions',
      consentAttemptId: ATTEMPT_ID,
      manifestVersion: CURRENT_MANIFEST_VERSION,
      outcome: 'initiated',
      actorId: USER_ID,
    }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('one-time-state');
  });

  it('is the only lifecycle route gated by onboarding enablement', async () => {
    mocks.onboardingEnabled.mockReturnValue(false);
    expect((await app().request(`/m365/customer-graph-actions/connections/consent?orgId=${ORG_ID}`, { method: 'POST' })).status).toBe(404);
    expect(mocks.initiate).not.toHaveBeenCalled();
    expect((await app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`, { method: 'POST' })).status).toBe(200);
    expect((await app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect?orgId=${ORG_ID}`, { method: 'POST' })).status).toBe(200);
  });
});

describe('POST /m365/customer-graph-actions/connections/:id/upgrade-consent', () => {
  const post = (orgId = ORG_ID) => app().request(
    `/m365/customer-graph-actions/connections/${CONNECTION_ID}/upgrade-consent?orgId=${orgId}`,
    { method: 'POST' },
  );

  it('passes the scoped id, sets the ACTIONS binding cookie, audits, and returns only the URL', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(mocks.upgrade).toHaveBeenCalledWith({
      connectionId: CONNECTION_ID,
      orgId: ORG_ID,
      auth: expect.objectContaining({ scope: 'organization' }),
    });
    await expect(response.json()).resolves.toEqual({
      adminConsentUrl: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize?state=upgrade-state`,
    });
    expect(mocks.buildActionsBindingCookie).toHaveBeenCalledWith({
      phase: 'identity_verification', rawState: 'upgrade-state', connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, tenantId: TENANT_ID,
    });
    expect(mocks.buildBindingCookie).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toContain('breeze_m365_graph_actions_consent=');
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.upgrade_consent_initiated',
      orgId: ORG_ID,
      connectionId: CONNECTION_ID,
      profile: 'customer-graph-actions',
      consentAttemptId: ATTEMPT_ID,
      outcome: 'initiated',
      actorId: USER_ID,
    }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('upgrade-state');
  });

  it('404s an organization the caller cannot access without calling the service', async () => {
    const response = await post(OTHER_ORG_ID);
    expect(response.status).toBe(404);
    expect(mocks.upgrade).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('maps connection_not_found to the non-oracular 404 with no cookie', async () => {
    mocks.upgrade.mockRejectedValueOnce(Object.assign(new Error('connection_not_found'), { code: 'connection_not_found' }));
    const response = await post();
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Connection not found' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('409s when the stored manifest is already current', async () => {
    mocks.upgrade.mockRejectedValueOnce(Object.assign(new Error('manifest_current'), { code: 'manifest_current' }));
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Connection operation could not be completed' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('is not gated by onboarding enablement', async () => {
    mocks.onboardingEnabled.mockReturnValue(false);
    expect((await post()).status).toBe(200);
  });
});

describe('scoped connection mutations', () => {
  it('passes only the scoped stored id to retest and returns a safe DTO', async () => {
    const response = await app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mocks.retest).toHaveBeenCalledWith(expect.objectContaining({
      id: CONNECTION_ID, orgId: ORG_ID, auth: expect.objectContaining({ scope: 'organization' }),
    }));
    expect((await response.json()).connection.id).toBe(CONNECTION_ID);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.retested', connectionId: CONNECTION_ID,
      outcome: 'active', consentAttemptId: ATTEMPT_ID, manifestVersion: CURRENT_MANIFEST_VERSION,
    }));
  });

  it('records grant drift once alongside the retest outcome without unsafe connection fields', async () => {
    mocks.retest.mockResolvedValueOnce(connection({
      status: 'degraded', lastErrorCode: 'grant_unexpected',
      vaultRef: 'akv://must-not-audit', administratorObjectId: 'must-not-audit',
    }));

    const response = await app().request(
      `/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`,
      { method: 'POST' },
    );

    expect(response.status).toBe(200);
    expect(mocks.audit.mock.calls.map((call) => call[1].event)).toEqual([
      'm365.customer_graph_actions.retested',
      'm365.customer_graph_actions.grant_drift_detected',
    ]);
    expect(mocks.audit.mock.calls[1]?.[1]).toMatchObject({ outcome: 'grant_unexpected' });
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('must-not-audit');
  });

  it('records disconnect exactly once with the acting user and revoked outcome', async () => {
    const response = await app().request(
      `/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect?orgId=${ORG_ID}`,
      { method: 'POST' },
    );

    expect(response.status).toBe(200);
    await expect(response.clone().json()).resolves.toMatchObject({
      connection: {
        id: CONNECTION_ID,
        tenantId: null,
        clientId: null,
        displayName: null,
        status: 'revoked',
        manifestVersion: CURRENT_MANIFEST_VERSION,
        observedGrants: [],
        missingGrants: [],
        unexpectedGrants: [],
        grantsVerifiedAt: null,
        lastVerifiedAt: null,
        lastErrorCode: null,
      },
    });
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.disconnected', outcome: 'revoked',
      connectionId: CONNECTION_ID, actorId: USER_ID,
    }));
  });

  it('maps both scope misses and ownership conflicts to the same non-oracular response', async () => {
    authRef.current = auth({ scope: 'partner', orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: [ORG_ID] });
    const scopeMiss = await app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${OTHER_ORG_ID}`, { method: 'POST' });

    mocks.retest.mockRejectedValueOnce({ code: 'connection_not_found' });
    const conflict = await app().request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`, { method: 'POST' });

    expect(scopeMiss.status).toBe(404);
    expect(conflict.status).toBe(404);
    expect(await scopeMiss.json()).toEqual(await conflict.json());
  });
});

const strictOrgQueryRoutes = [
  ['list', 'GET', '/m365/customer-graph-actions/connections'],
  ['consent', 'POST', '/m365/customer-graph-actions/connections/consent'],
  ['retest', 'POST', `/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest`],
  ['disconnect', 'POST', `/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect`],
  ['upgrade-consent', 'POST', `/m365/customer-graph-actions/connections/${CONNECTION_ID}/upgrade-consent`],
] as const;

const invalidOrgQueries = [
  ['missing', ''],
  ['malformed', '?orgId=not-a-uuid'],
  ['uppercase', '?orgId=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'],
  ['duplicate accessible then inaccessible', `?orgId=${ORG_ID}&orgId=${OTHER_ORG_ID}`],
  ['duplicate inaccessible then accessible', `?orgId=${OTHER_ORG_ID}&orgId=${ORG_ID}`],
  ['duplicate same value', `?orgId=${ORG_ID}&orgId=${ORG_ID}`],
] as const;

describe.each(strictOrgQueryRoutes)('%s strict orgId query contract', (_name, method, path) => {
  it('authenticates before parsing orgId', async () => {
    authRef.current = null;
    const response = await app().request(path, { method });
    expect(response.status).toBe(401);
    expect(mocks.canAccessOrg).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.initiate).not.toHaveBeenCalled();
    expect(mocks.retest).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.upgrade).not.toHaveBeenCalled();
  });

  it.each(invalidOrgQueries)('rejects %s before scope, service, or audit work', async (_case, query) => {
    const response = await app().request(`${path}${query}`, { method });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid organization request' });
    expect(mocks.canAccessOrg).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.initiate).not.toHaveBeenCalled();
    expect(mocks.retest).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.upgrade).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

// Regression for the confirmed-critical route-collision bug: both routers
// mount under index.ts exactly like `mountedLikeIndex()` below. Before the
// fix, m365CustomerGraphActionsRoutes was mounted at the SAME `/m365` base
// as m365CustomerGraphReadRoutes with identical literal paths for list,
// retest, and disconnect — Hono resolved all three to the first-mounted
// (read) sub-app, silently killing the actions handlers. This suite would
// have failed on that shape; it must keep passing on any future mount change.
describe('cross-mount route ownership (mounted exactly as index.ts)', () => {
  it('routes GET /m365/connections to READ and GET /m365/customer-graph-actions/connections to ACTIONS', async () => {
    const target = mountedLikeIndex();

    const readResponse = await target.request(`/m365/connections?orgId=${ORG_ID}`);
    expect(readResponse.status).toBe(200);
    expect(mocks.readList).toHaveBeenCalledWith(ORG_ID);
    expect(mocks.list).not.toHaveBeenCalled();
    await expect(readResponse.json()).resolves.toMatchObject({
      profile: { id: 'customer-graph-read' },
    });

    const actionsResponse = await target.request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`);
    expect(actionsResponse.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith(ORG_ID);
    expect(mocks.readList).toHaveBeenCalledTimes(1);
    await expect(actionsResponse.json()).resolves.toMatchObject({
      profile: { id: 'customer-graph-actions' },
    });
  });

  it('routes consent to the profile-matched service and never cross-calls the other profile', async () => {
    const target = mountedLikeIndex();

    const readConsent = await target.request(`/m365/connections/customer-graph-read/consent?orgId=${ORG_ID}`, { method: 'POST' });
    expect(readConsent.status).toBe(200);
    expect(mocks.readInitiate).toHaveBeenCalledWith({ orgId: ORG_ID, actorId: USER_ID });
    expect(mocks.initiate).not.toHaveBeenCalled();

    const actionsConsent = await target.request(`/m365/customer-graph-actions/connections/consent?orgId=${ORG_ID}`, { method: 'POST' });
    expect(actionsConsent.status).toBe(200);
    expect(mocks.initiate).toHaveBeenCalledWith({ orgId: ORG_ID, actorId: USER_ID });
    expect(mocks.readInitiate).toHaveBeenCalledTimes(1);
  });

  it('routes upgrade-consent under the actions mount to the actions service', async () => {
    const target = mountedLikeIndex();

    const actionsUpgrade = await target.request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/upgrade-consent?orgId=${ORG_ID}`, { method: 'POST' });
    expect(actionsUpgrade.status).toBe(200);
    expect(mocks.upgrade).toHaveBeenCalledWith(expect.objectContaining({ connectionId: CONNECTION_ID, orgId: ORG_ID }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.upgrade_consent_initiated',
    }));
    expect(mocks.readAudit).not.toHaveBeenCalled();
  });

  it('routes retest to the profile-matched service for the same connection id shape', async () => {
    const target = mountedLikeIndex();

    const readRetest = await target.request(`/m365/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`, { method: 'POST' });
    expect(readRetest.status).toBe(200);
    expect(mocks.readRetest).toHaveBeenCalledWith(expect.objectContaining({ id: CONNECTION_ID, orgId: ORG_ID }));
    expect(mocks.retest).not.toHaveBeenCalled();

    const actionsRetest = await target.request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_ID}`, { method: 'POST' });
    expect(actionsRetest.status).toBe(200);
    expect(mocks.retest).toHaveBeenCalledWith(expect.objectContaining({ id: CONNECTION_ID, orgId: ORG_ID }));
    expect(mocks.readRetest).toHaveBeenCalledTimes(1);
  });

  it('routes disconnect to the profile-matched service for the same connection id shape', async () => {
    const target = mountedLikeIndex();

    const readDisconnect = await target.request(`/m365/connections/${CONNECTION_ID}/disconnect?orgId=${ORG_ID}`, { method: 'POST' });
    expect(readDisconnect.status).toBe(200);
    expect(mocks.readDisconnect).toHaveBeenCalledWith(expect.objectContaining({ id: CONNECTION_ID, orgId: ORG_ID }));
    expect(mocks.disconnect).not.toHaveBeenCalled();

    const actionsDisconnect = await target.request(`/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect?orgId=${ORG_ID}`, { method: 'POST' });
    expect(actionsDisconnect.status).toBe(200);
    expect(mocks.disconnect).toHaveBeenCalledWith(expect.objectContaining({ id: CONNECTION_ID, orgId: ORG_ID }));
    expect(mocks.readDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('connection DTO grant health', () => {
  it('exposes the derived health and both manifest versions', async () => {
    mocks.list.mockResolvedValue([connection({
      grantHealth: undefined,
      observedGrants: [
        ...(M365_PERMISSION_PROFILES['customer-graph-actions'].applicationPermissionAssignments ?? []),
      ],
    })]);

    const body = await (await app().request(
      `/m365/customer-graph-actions/connections?orgId=${ORG_ID}`,
    )).json();

    expect(body.connection.grantHealth).toBe('active');
    expect(body.connection.manifestVersion).toBe(CURRENT_MANIFEST_VERSION);
    expect(body.connection.currentManifestVersion).toBe(CURRENT_MANIFEST_VERSION);
  });

  it('reports manifest-stale for a row behind the code manifest', async () => {
    mocks.list.mockResolvedValue([connection({
      permissionManifestVersion: 0,
      grantHealth: undefined,
    })]);

    const body = await (await app().request(
      `/m365/customer-graph-actions/connections?orgId=${ORG_ID}`,
    )).json();

    expect(body.connection.grantHealth).toBe('manifest-stale');
    expect(body.connection.manifestVersion).toBe(0);
    expect(body.connection.currentManifestVersion).toBe(CURRENT_MANIFEST_VERSION);
  });
});

/**
 * Customer Graph Actions is the org's WRITE consent to its whole Entra
 * tenant. Granting, retesting or severing it is an org-wide governance act
 * with no per-site slice — the same class as the legacy /m365/connection
 * routes, and the same gap: `organizations:write` + MFA were the only gates,
 * and a site-restricted technician holds both for their own sites.
 */
describe('customer-graph-actions mutations — org-wide governance site ceiling', () => {
  it.each(mutationRequests)('%s is 403 for a site-restricted caller', async (_name, request) => {
    authRef.current = auth({ allowedSiteIds: ['site-1'] });
    const response = await request();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    // The refusal precedes the lifecycle service entirely — no consent URL is
    // minted, no binding cookie set, no connection touched.
    expect(mocks.initiate).not.toHaveBeenCalled();
    expect(mocks.retest).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.upgrade).not.toHaveBeenCalled();
  });

  it.each(mutationRequests)('%s is 403 when the ceiling is the EMPTY site list', async (_name, request) => {
    authRef.current = auth({ allowedSiteIds: [] });
    expect((await request()).status).toBe(403);
  });

  it.each(mutationRequests)('%s still succeeds for an UNRESTRICTED caller', async (_name, request) => {
    // Control: `allowedSiteIds` undefined is the default `auth()` shape.
    expect((await request()).status).toBe(200);
  });

  it('does NOT gate the read surface', async () => {
    authRef.current = auth({ allowedSiteIds: ['site-1'] });
    const response = await app().request(`/m365/customer-graph-actions/connections?orgId=${ORG_ID}`);
    expect(response.status).toBe(200);
  });
});

describe('confirm-tenant interstitial (W03)', () => {
  const BASE = '/m365/customer-graph-actions/connections/consent';
  const HOME_TENANT = '99999999-9999-4999-8999-999999999999';
  const EXPIRES = new Date('2026-10-03T12:10:00.000Z');
  const CONSENT_URL = `https://login.microsoftonline.com/${HOME_TENANT}/oauth2/authorize?state=fresh`;

  beforeEach(() => {
    mocks.pending.mockResolvedValue({ tenantId: HOME_TENANT, administratorUsername: null, expiresAt: EXPIRES });
    mocks.continueConsent.mockResolvedValue({
      connection: connection({ status: 'pending-consent', tenantId: null }),
      binding: {
        phase: 'admin_consent', rawState: 'fresh', connectionId: CONNECTION_ID, consentAttemptId: ATTEMPT_ID, tenantId: HOME_TENANT,
      },
      consentUrl: CONSENT_URL,
      verifiedTenantId: HOME_TENANT,
      verifiedAdministratorObjectId: 'abababab-abab-4bab-8bab-abababababab',
    });
    mocks.cancelConfirmation.mockResolvedValue(connection({
      status: 'pending-consent', tenantId: null, lastErrorCode: 'consent_cancelled', grantHealth: undefined,
    }));
  });

  it('pending returns the verified tenant (username may be null) for the caller only', async () => {
    const response = await app().request(`${BASE}/pending?orgId=${ORG_ID}`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      tenantId: HOME_TENANT, administratorUsername: null, expiresAt: EXPIRES.toISOString(),
    });
    expect(mocks.pending).toHaveBeenCalledWith({ orgId: ORG_ID, actorId: USER_ID });
    expect(mocks.readList).not.toHaveBeenCalled();
  });

  it('pending is a 404 when nothing is parked', async () => {
    mocks.pending.mockResolvedValue(null);
    expect((await app().request(`${BASE}/pending?orgId=${ORG_ID}`)).status).toBe(404);
  });

  it('continue sets the ACTIONS consent cookie (never the read one) and returns the server-built URL', async () => {
    const response = await app().request(`${BASE}/continue?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: TENANT_ID }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ adminConsentUrl: CONSENT_URL });
    expect(mocks.continueConsent).toHaveBeenCalledWith({ orgId: ORG_ID, actorId: USER_ID });
    expect(mocks.buildActionsBindingCookie).toHaveBeenCalledWith(expect.objectContaining({ phase: 'admin_consent', tenantId: HOME_TENANT }));
    expect(mocks.buildBindingCookie).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toContain('Path=/api/v1/m365/actions-consent/callback');
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.tenant_confirmed', outcome: 'tenant_confirmed', verifiedTenantId: HOME_TENANT,
    }));
  });

  it('continue rejects a tenant in the query and 404s a replayed confirmation', async () => {
    expect((await app().request(`${BASE}/continue?orgId=${ORG_ID}&tenantId=${TENANT_ID}`, { method: 'POST' })).status).toBe(400);
    expect(mocks.continueConsent).not.toHaveBeenCalled();
    mocks.continueConsent.mockRejectedValue(Object.assign(new Error('stale_attempt'), { code: 'stale_attempt' }));
    const replay = await app().request(`${BASE}/continue?orgId=${ORG_ID}`, { method: 'POST' });
    expect(replay.status).toBe(404);
    expect(replay.headers.get('set-cookie')).toBeNull();
  });

  it('cancel records consent_cancelled', async () => {
    const response = await app().request(`${BASE}/cancel?orgId=${ORG_ID}`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect((await response.json()).connection).toMatchObject({ lastErrorCode: 'consent_cancelled', tenantId: null });
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: 'm365.customer_graph_actions.verification_failed', outcome: 'consent_cancelled',
    }));
  });

  it.each([
    ['GET', 'pending'],
    ['POST', 'continue'],
    ['POST', 'cancel'],
  ] as const)('%s %s requires organizations:write, MFA, the governance gate, and an accessible org', async (method, leaf) => {
    const url = `${BASE}/${leaf}?orgId=${ORG_ID}`;
    authRef.current = auth({ permissions: new Set(['organizations:read']) });
    expect((await app().request(url, { method })).status).toBe(403);
    authRef.current = auth({ mfa: false });
    expect((await app().request(url, { method })).status).toBe(403);
    authRef.current = auth({ allowedSiteIds: [] });
    expect((await app().request(url, { method })).status).toBe(403);
    authRef.current = auth();
    expect((await app().request(`${BASE}/${leaf}?orgId=${OTHER_ORG_ID}`, { method })).status).toBe(404);
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(mocks.continueConsent).not.toHaveBeenCalled();
    expect(mocks.cancelConfirmation).not.toHaveBeenCalled();
  });

  it('mounted like index.ts, the actions confirm routes are not shadowed by the read router', async () => {
    const response = await mountedLikeIndex().request(`${BASE}/continue?orgId=${ORG_ID}`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mocks.continueConsent).toHaveBeenCalledOnce();
  });
});
