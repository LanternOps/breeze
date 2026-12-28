import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the positional db mocks below do not model it.
vi.mock('../../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
import { Hono } from 'hono';
import { createHash, createHmac } from 'crypto';
import { m365AuthRoutes, m365CallbackRoute } from './m365Auth';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONNECTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
// Entra tenant ids are GUIDs; the callback now rejects anything else.
const TENANT_GUID = '11111111-1111-1111-1111-111111111111';

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const insertMock = vi.fn(() => chainMock([]));
const selectMock = vi.fn(() => chainMock([]));
const deleteMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const { permissionGate, mfaGate } = vi.hoisted(() => ({
  permissionGate: { deny: false },
  mfaGate: { deny: false },
}));

let authState = {
  user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
  scope: 'organization' as const,
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: 'user-123' },
};

vi.mock('../../db', () => ({
  db: {
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    select: (...args: unknown[]) => selectMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  c2cConnections: {
    id: 'c2c_connections.id',
    orgId: 'c2c_connections.org_id',
    provider: 'c2c_connections.provider',
    authMethod: 'c2c_connections.auth_method',
    displayName: 'c2c_connections.display_name',
    tenantId: 'c2c_connections.tenant_id',
    clientId: 'c2c_connections.client_id',
    clientSecret: 'c2c_connections.client_secret',
    accessToken: 'c2c_connections.access_token',
    tokenExpiresAt: 'c2c_connections.token_expires_at',
    scopes: 'c2c_connections.scopes',
    status: 'c2c_connections.status',
    createdAt: 'c2c_connections.created_at',
    updatedAt: 'c2c_connections.updated_at',
  },
  c2cConsentSessions: {
    orgId: 'c2c_consent_sessions.org_id',
    userId: 'c2c_consent_sessions.user_id',
    state: 'c2c_consent_sessions.state',
    provider: 'c2c_consent_sessions.provider',
    displayName: 'c2c_consent_sessions.display_name',
    scopes: 'c2c_consent_sessions.scopes',
    expiresAt: 'c2c_consent_sessions.expires_at',
  },
}));

const writeAuditEventMock = vi.fn();
vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: (...args: unknown[]) => writeAuditEventMock(...(args as [])),
}));

const captureExceptionMock = vi.fn();
vi.mock('../../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
}));

const encryptSecretMock = vi.fn((value: string) => `enc:${value}`);
vi.mock('../../services/secretCrypto', () => ({
  encryptSecret: (...args: unknown[]) => encryptSecretMock(...(args as [any])),
}));

const getPlatformConfigMock = vi.fn();
const buildAdminConsentUrlMock = vi.fn();
const getCallbackUriMock = vi.fn();
const getFrontendBaseUrlMock = vi.fn();
const acquireClientCredentialsTokenMock = vi.fn();
const testGraphAccessMock = vi.fn();

vi.mock('../../services/c2cM365', () => ({
  getPlatformConfig: (...args: unknown[]) => getPlatformConfigMock(...(args as [])),
  buildAdminConsentUrl: (...args: unknown[]) => buildAdminConsentUrlMock(...(args as [])),
  getCallbackUri: (...args: unknown[]) => getCallbackUriMock(...(args as [])),
  getFrontendBaseUrl: (...args: unknown[]) => getFrontendBaseUrlMock(...(args as [])),
  acquireClientCredentialsToken: (...args: unknown[]) => acquireClientCredentialsTokenMock(...(args as [])),
  testGraphAccess: (...args: unknown[]) => testGraphAccessMock(...(args as [])),
  // The callback validates the tenant query param via isM365TenantId, so the
  // mock must apply the real GUID pattern rather than a stub.
  isM365TenantId: (x: string) =>
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(x),
  // Retained because schemas.ts (imported transitively) still reads the regex.
  M365_TENANT_ID_REGEX:
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
}));

const exchangeCodeMock = vi.fn();
const verifyIdTokenMock = vi.fn();
const graphAdminRoleCheckMock = vi.fn();
vi.mock('../../services/ticketMailbox/microsoftIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ticketMailbox/microsoftIdentity')>();
  return {
    ...actual,
    exchangeMicrosoftAuthorizationCode: (...args: unknown[]) => exchangeCodeMock(...(args as [])),
    verifyMicrosoftAdminIdToken: (...args: unknown[]) => verifyIdTokenMock(...(args as [])),
    checkMailboxConsentAdminRoleViaGraph: (...args: unknown[]) => graphAdminRoleCheckMock(...(args as [])),
  };
});

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    return next();
  }),
  requirePermission: vi.fn(() => (c: any, next: any) => {
    if (permissionGate.deny) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => (c: any, next: any) => {
    if (mfaGate.deny) {
      return c.json({ error: 'MFA required' }, 403);
    }
    return next();
  }),
}));

vi.mock('../auth/helpers', () => ({
  getCookieValue: (cookieHeader: string | undefined, name: string) => {
    if (!cookieHeader) return null;
    const target = `${name}=`;
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(target)) {
        return decodeURIComponent(trimmed.slice(target.length));
      }
    }
    return null;
  },
}));

import { authMiddleware } from '../../middleware/auth';
import { withSystemDbAccessContext } from '../../db';
import {
  GLOBAL_ADMIN_ROLE_ID,
  MicrosoftIdentityVerificationError,
} from '../../services/ticketMailbox/microsoftIdentity';

const OTHER_TENANT_GUID = '22222222-2222-2222-2222-222222222222';
const SIGNER_OID = '33333333-3333-3333-3333-333333333333';

function signed(payload: string): string {
  return createHmac('sha256', 'platform-secret').update(payload).digest('hex');
}

function adminPhaseCookie(state: string): string {
  return `breeze_c2c_m365_consent=${encodeURIComponent(signed(`c2c-m365-consent:${state}`))}`;
}

function identityPhaseCookie(state: string, tenant: string, signedTenant = tenant): string {
  const value = `identity.${tenant}.${signed(`c2c-m365-identity:${state}:${signedTenant}`)}`;
  return `breeze_c2c_m365_consent=${encodeURIComponent(value)}`;
}

function consentSessionRow(state: string, provider = 'microsoft_365') {
  return {
    orgId: ORG_ID,
    userId: 'user-123',
    state,
    provider,
    displayName: 'Contoso',
    scopes: 'Mail.Read',
    expiresAt: new Date(Date.now() + 60_000),
  };
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    orgId: ORG_ID,
    provider: 'microsoft_365',
    authMethod: 'platform_app',
    displayName: 'Microsoft 365 - Contoso',
    tenantId: TENANT_GUID,
    clientId: null,
    clientSecret: null,
    accessToken: 'enc:old-token',
    tokenExpiresAt: new Date('2026-04-01T00:00:00.000Z'),
    scopes: 'Mail.Read',
    status: 'active',
    createdAt: new Date('2026-03-31T00:00:00.000Z'),
    updatedAt: new Date('2026-03-31T00:00:00.000Z'),
    ...overrides,
  };
}

describe('m365 auth routes', () => {
  let authApp: Hono;
  let callbackApp: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    permissionGate.deny = false;
    mfaGate.deny = false;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'jwt-secret-for-test';
    authState = {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      return next();
    });

    getPlatformConfigMock.mockReturnValue({
      clientId: 'client-id',
      clientSecret: 'platform-secret',
    });
    buildAdminConsentUrlMock.mockReturnValue('https://login.microsoftonline.com/common/adminconsent?...');
    getCallbackUriMock.mockReturnValue('http://localhost:3000/api/v1/c2c/m365/callback');
    getFrontendBaseUrlMock.mockReturnValue('http://localhost:4321');
    testGraphAccessMock.mockResolvedValue({ ok: true, orgDisplayName: 'Contoso' });
    graphAdminRoleCheckMock.mockResolvedValue({ ok: false, reason: 'no_accepted_role' });

    authApp = new Hono();
    authApp.use('*', authMiddleware);
    authApp.route('/c2c', m365AuthRoutes);

    callbackApp = new Hono();
    callbackApp.route('/api/v1', m365CallbackRoute);
    // Cloud Backup is a hidden feature; the existing cases run with it previewed.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answers the callback like a missing path while c2c_backup is hidden, before any consent-session work', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const consentState = 'state-hidden';
    const cookieValue = createHmac('sha256', 'platform-secret')
      .update(`c2c-m365-consent:${consentState}`)
      .digest('hex');
    const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${consentState}&tenant=${TENANT_GUID}&admin_consent=True`, {
      headers: { cookie: `breeze_c2c_m365_consent=${encodeURIComponent(cookieValue)}` },
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not Found', path: '/api/v1/c2c/m365/callback' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('answers an OAuth error callback like a missing path while c2c_backup is hidden (no session delete)', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const res = await callbackApp.request('/api/v1/c2c/m365/callback?error=access_denied&state=state-x');

    expect(res.status).toBe(404);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('issues a consent url and callback binding cookie', async () => {
    insertMock.mockReturnValueOnce(chainMock([]));

    const res = await authApp.request('/c2c/m365/consent-url?displayName=Contoso', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toContain('login.microsoftonline.com');
    expect(buildAdminConsentUrlMock).toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toContain('breeze_c2c_m365_consent=');
  });

  it('requires explicit permission and MFA before starting consent', async () => {
    permissionGate.deny = true;
    const noPermission = await authApp.request('/c2c/m365/consent-url?displayName=Contoso', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(noPermission.status).toBe(403);

    permissionGate.deny = false;
    mfaGate.deny = true;
    const noMfa = await authApp.request('/c2c/m365/consent-url?displayName=Contoso', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(noMfa.status).toBe(403);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('rejects callback requests without the binding cookie', async () => {
    const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=test-state&tenant=${TENANT_GUID}&admin_consent=True`);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('c2c_error=Invalid%20or%20expired%20consent%20session');
  });

  it('reuses an existing active platform-app connection for the same org and tenant', async () => {
    const consentState = 'state-123';
    const cookie = identityPhaseCookie(consentState, TENANT_GUID);

    deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(consentState, 'microsoft_365_identity')]));
    exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken: null });
    verifyIdTokenMock.mockResolvedValueOnce({ tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids: [GLOBAL_ADMIN_ROLE_ID] });
    selectMock.mockReturnValueOnce(chainMock([
      makeConnection(),
    ]));
    updateMock.mockReturnValueOnce(chainMock([makeConnection()]));
    acquireClientCredentialsTokenMock.mockResolvedValueOnce({
      accessToken: 'fresh-access-token',
      expiresIn: 3600,
    });

    const callbackRes = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${consentState}&code=auth-code`, {
      method: 'GET',
      headers: { Cookie: cookie },
    });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
    expect(updateMock).toHaveBeenCalled();
    const updateValues = updateMock.mock.results[0]?.value.set.mock.calls[0]?.[0];
    expect(updateValues.scopes).toContain('token_scope=https://graph.microsoft.com/.default');
    expect(updateValues.scopes).toContain('requested_display_scopes=Mail.Read');
    expect(updateValues.scopes).toContain('actual_grants=Entra admin-consented application permissions');
  });

  it('rejects a callback whose tenant is not an Entra GUID before fetching a token', async () => {
    const consentState = 'state-bad-tenant';
    const cookieValue = createHmac('sha256', 'platform-secret')
      .update(`c2c-m365-consent:${consentState}`)
      .digest('hex');
    const cookie = `breeze_c2c_m365_consent=${encodeURIComponent(cookieValue)}`;

    deleteMock.mockReturnValueOnce(chainMock([{
      orgId: ORG_ID,
      userId: 'user-123',
      state: consentState,
      provider: 'microsoft_365',
      displayName: 'Contoso',
      scopes: 'Mail.Read',
      expiresAt: new Date(Date.now() + 60_000),
    }]));

    const callbackRes = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${consentState}&tenant=not-a-guid&admin_consent=True`, {
      method: 'GET',
      headers: { Cookie: cookie },
    });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toContain('c2c_error=Invalid%20tenant%20identifier');
    // The malformed tenant must never reach token acquisition or persistence.
    expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('creates a new connection for a tenant confirmed by the sign-in leg', async () => {
    const consentState = 'state-good-tenant';
    const cookie = identityPhaseCookie(consentState, TENANT_GUID);

    deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(consentState, 'microsoft_365_identity')]));
    exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken: null });
    verifyIdTokenMock.mockResolvedValueOnce({ tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids: [GLOBAL_ADMIN_ROLE_ID] });
    // No existing connection — exercise the insert path.
    selectMock.mockReturnValueOnce(chainMock([]));
    insertMock.mockReturnValueOnce(chainMock([makeConnection()]));
    acquireClientCredentialsTokenMock.mockResolvedValueOnce({
      accessToken: 'fresh-access-token',
      expiresIn: 3600,
    });

    const callbackRes = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${consentState}&code=auth-code`, {
      method: 'GET',
      headers: { Cookie: cookie },
    });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
    expect(acquireClientCredentialsTokenMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_GUID })
    );
    expect(insertMock).toHaveBeenCalled();
  });
  describe('provider error callback', () => {
    it('keeps the pending session when the error callback does not carry this browser\'s cookie', async () => {
      const res = await callbackApp.request('/api/v1/c2c/m365/callback?state=someone-elses-state&error=access_denied');

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain('c2c_error=access_denied');
      expect(deleteMock).not.toHaveBeenCalled();
      // The browser's own consent cookie, if any, is left in place.
      expect(res.headers.get('set-cookie') ?? '').not.toContain('breeze_c2c_m365_consent=');
    });

    it('keeps the pending session when the cookie was issued for another state', async () => {
      const res = await callbackApp.request('/api/v1/c2c/m365/callback?state=state-a&error=access_denied', {
        headers: { Cookie: adminPhaseCookie('state-b') },
      });

      expect(res.status).toBe(302);
      expect(deleteMock).not.toHaveBeenCalled();
      // The cookie of the browser's own in-flight connect (state-b) survives.
      expect(res.headers.get('set-cookie') ?? '').not.toContain('breeze_c2c_m365_consent=');
    });

    it('deletes the pending session of the leg the browser\'s cookie names', async () => {
      const state = 'e'.repeat(64);
      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&error=access_denied`, {
        headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
      });

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain('c2c_error=access_denied');
      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(res.headers.get('set-cookie') ?? '').toMatch(/breeze_c2c_m365_consent=;[^,]*Max-Age=0/);
    });
  });

  describe('tenant binding', () => {
    it('admin consent alone links nothing and starts a sign-in pinned to the consented tenant', async () => {
      const state = 'state-admin-phase';
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state)]));
      insertMock.mockReturnValueOnce(chainMock([]));

      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&tenant=${TENANT_GUID}&admin_consent=True`, {
        headers: { Cookie: adminPhaseCookie(state) },
      });

      expect(res.status).toBe(302);
      const location = res.headers.get('location') ?? '';
      expect(location.startsWith(`https://login.microsoftonline.com/${TENANT_GUID}/oauth2/v2.0/authorize?`)).toBe(true);
      const authorize = new URL(location);
      expect(authorize.searchParams.get('client_id')).toBe('client-id');
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorize.searchParams.get('scope')).toBe('openid profile Directory.Read.All');
      expect(authorize.searchParams.get('nonce')).toBeTruthy();
      const nextState = authorize.searchParams.get('state');
      expect(nextState).toMatch(/^[0-9a-f]{64}$/);
      expect(nextState).not.toBe(state);
      expect(res.headers.get('set-cookie')).toContain(`breeze_c2c_m365_consent=identity.${TENANT_GUID}.`);

      // Only the sign-in session row is written; no token, no connection.
      expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(insertMock).toHaveBeenCalledTimes(1);
      const sessionValues = insertMock.mock.results[0]?.value.values.mock.calls[0]?.[0];
      expect(sessionValues).toMatchObject({
        orgId: ORG_ID,
        userId: 'user-123',
        state: nextState,
        provider: 'microsoft_365_identity',
        displayName: 'Contoso',
        scopes: 'Mail.Read',
      });
    });

    it('links the tenant proven by the signed sign-in token', async () => {
      const state = 'a'.repeat(64);
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state, 'microsoft_365_identity')]));
      exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken: null });
      verifyIdTokenMock.mockResolvedValueOnce({ tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids: [GLOBAL_ADMIN_ROLE_ID] });
      selectMock.mockReturnValueOnce(chainMock([]));
      insertMock.mockReturnValueOnce(chainMock([makeConnection()]));
      acquireClientCredentialsTokenMock.mockResolvedValueOnce({ accessToken: 'fresh-access-token', expiresIn: 3600 });

      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
        headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
      });

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
      expect(exchangeCodeMock).toHaveBeenCalledWith(expect.objectContaining({
        tenantHint: TENANT_GUID,
        clientId: 'client-id',
        clientSecret: 'platform-secret',
        code: 'auth-code',
        redirectUri: 'http://localhost:3000/api/v1/c2c/m365/callback',
      }));
      expect(verifyIdTokenMock).toHaveBeenCalledWith('signed-id-token', expect.objectContaining({
        tenantHint: TENANT_GUID,
        clientId: 'client-id',
      }));
      expect(acquireClientCredentialsTokenMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_GUID }));
      const connectionValues = insertMock.mock.results[0]?.value.values.mock.calls[0]?.[0];
      expect(connectionValues).toMatchObject({ orgId: ORG_ID, tenantId: TENANT_GUID, provider: 'microsoft_365' });
      expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'c2c.connection.create',
        details: expect.objectContaining({ tenantId: TENANT_GUID, verifiedSignInObjectId: SIGNER_OID }),
      }));
    });

    describe('directory admin role of the signer', () => {
      function arrangeSignIn(state: string, wids: string[], accessToken: string | null = 'delegated-token') {
        deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state, 'microsoft_365_identity')]));
        exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken });
        verifyIdTokenMock.mockResolvedValueOnce({ tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids });
      }

      function arrangeLink() {
        selectMock.mockReturnValueOnce(chainMock([]));
        insertMock.mockReturnValueOnce(chainMock([makeConnection()]));
        acquireClientCredentialsTokenMock.mockResolvedValueOnce({ accessToken: 'fresh-access-token', expiresIn: 3600 });
      }

      it('refuses and audits a sign-in by a principal that holds no accepted admin role', async () => {
        const state = 'f'.repeat(64);
        arrangeSignIn(state, ['88d8e3e3-8f55-4a1e-953a-9b9898b8876b']);

        const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
          headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
        });

        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toContain('c2c_error=');
        expect(res.headers.get('location')).not.toContain('c2c_connected');
        expect(graphAdminRoleCheckMock).toHaveBeenCalledWith('delegated-token', { tid: TENANT_GUID, oid: SIGNER_OID });
        expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(updateMock).not.toHaveBeenCalled();
        expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          orgId: ORG_ID,
          action: 'c2c.connection.tenant_verification_failed',
          result: 'failure',
          details: expect.objectContaining({ consentedTenantId: TENANT_GUID, reason: 'identity_verification_failed' }),
        }));
      });

      it('refuses when the role lookup cannot run because the sign-in returned no delegated token', async () => {
        const state = '1'.repeat(64);
        arrangeSignIn(state, [], null);
        graphAdminRoleCheckMock.mockResolvedValueOnce({ ok: false, reason: 'no_access_token' });

        const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
          headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
        });

        expect(res.headers.get('location')).toContain('c2c_error=');
        expect(graphAdminRoleCheckMock).toHaveBeenCalledWith(null, { tid: TENANT_GUID, oid: SIGNER_OID });
        expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
      });

      it('links on the wids claim alone when it names an accepted admin role', async () => {
        const state = '2'.repeat(64);
        arrangeSignIn(state, [GLOBAL_ADMIN_ROLE_ID]);
        arrangeLink();

        const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
          headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
        });

        expect(res.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
        expect(graphAdminRoleCheckMock).not.toHaveBeenCalled();
      });

      it('links when the wids claim is absent and the Graph role lookup confirms an admin role', async () => {
        const state = '3'.repeat(64);
        arrangeSignIn(state, []);
        graphAdminRoleCheckMock.mockResolvedValueOnce({ ok: true });
        arrangeLink();

        const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
          headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
        });

        expect(res.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
        expect(graphAdminRoleCheckMock).toHaveBeenCalledWith('delegated-token', { tid: TENANT_GUID, oid: SIGNER_OID });
        expect(acquireClientCredentialsTokenMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_GUID }));
      });
    });

    it('holds no database context during the token exchange, ID token check and Graph role lookup', async () => {
      const state = '4'.repeat(64);
      let held = 0;
      const events: string[] = [];
      const passThrough = async (fn: () => Promise<unknown>) => fn();
      vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>) => {
        held++;
        try {
          return await fn();
        } finally {
          held--;
        }
      }) as never);
      const mark = (name: string) => events.push(`${name}:${held > 0 ? 'held' : 'free'}`);
      try {
        deleteMock.mockImplementationOnce(() => {
          mark('consume');
          return chainMock([consentSessionRow(state, 'microsoft_365_identity')]);
        });
        exchangeCodeMock.mockImplementationOnce(async () => {
          mark('exchange');
          return { idToken: 'signed-id-token', accessToken: 'delegated-token' };
        });
        verifyIdTokenMock.mockImplementationOnce(async () => {
          mark('verify');
          return { tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids: [] };
        });
        graphAdminRoleCheckMock.mockImplementationOnce(async () => {
          mark('graph');
          return { ok: true };
        });
        selectMock.mockImplementationOnce(() => {
          mark('reread');
          return chainMock([]);
        });
        insertMock.mockImplementationOnce(() => {
          mark('write');
          return chainMock([makeConnection()]);
        });
        acquireClientCredentialsTokenMock.mockResolvedValueOnce({ accessToken: 'fresh-access-token', expiresIn: 3600 });

        const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
          headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
        });

        expect(res.headers.get('location')).toContain(`c2c_connected=true&connectionId=${CONNECTION_ID}`);
        // The session is consumed once, before any remote work, and the link
        // re-reads and writes under its own system context.
        expect(events).toEqual([
          'consume:held',
          'exchange:free',
          'verify:free',
          'graph:free',
          'reread:held',
          'write:held',
        ]);
        expect(deleteMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.mocked(withSystemDbAccessContext).mockImplementation(passThrough as never);
      }
    });

    it('refuses and audits a sign-in whose tenant differs from the consented tenant', async () => {
      const state = 'b'.repeat(64);
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state, 'microsoft_365_identity')]));
      exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken: null });
      verifyIdTokenMock.mockRejectedValueOnce(new MicrosoftIdentityVerificationError('Microsoft tenant mismatch'));

      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
        headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
      });

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain('c2c_error=');
      expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID,
        action: 'c2c.connection.tenant_verification_failed',
        result: 'failure',
        details: expect.objectContaining({ consentedTenantId: TENANT_GUID, reason: 'tenant_mismatch' }),
      }));
    });

    it('accepts the sign-in cookie it issued and refuses one whose tenant was edited', async () => {
      const state = 'c'.repeat(64);
      // Edited cookie: the tenant part names another tenant, the signature is the original one.
      const edited = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
        headers: { Cookie: identityPhaseCookie(state, OTHER_TENANT_GUID, TENANT_GUID) },
      });

      expect(edited.status).toBe(302);
      expect(edited.headers.get('location')).toContain('c2c_error=Invalid%20or%20expired%20consent%20session');
      expect(deleteMock).not.toHaveBeenCalled();
      expect(exchangeCodeMock).not.toHaveBeenCalled();
      expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();

      // The same cookie, unedited, is accepted for the same state and reaches the code exchange.
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state, 'microsoft_365_identity')]));
      exchangeCodeMock.mockRejectedValueOnce(new Error('code already redeemed'));
      const intact = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code`, {
        headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
      });

      expect(intact.status).toBe(302);
      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(exchangeCodeMock).toHaveBeenCalledWith(expect.objectContaining({ tenantHint: TENANT_GUID }));
    });

    it.each([
      ['tenant', `tenant=${OTHER_TENANT_GUID}`],
      ['admin_consent', 'admin_consent=True'],
    ])('refuses a sign-in callback that carries %s next to its code', async (_name, extra) => {
      const state = 'd'.repeat(64);
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(state, 'microsoft_365_identity')]));

      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${state}&code=auth-code&${extra}`, {
        headers: { Cookie: identityPhaseCookie(state, TENANT_GUID) },
      });

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain('c2c_error=Invalid%20consent%20callback');
      expect(exchangeCodeMock).not.toHaveBeenCalled();
      expect(acquireClientCredentialsTokenMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
    });

    /** Leg 1: admin consent for `tenant`; returns what the browser carries to leg 2. */
    async function runAdminConsentLeg(adminState: string, tenant = TENANT_GUID) {
      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(adminState)]));
      insertMock.mockReturnValueOnce(chainMock([]));
      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${adminState}&tenant=${tenant}&admin_consent=True`, {
        headers: { Cookie: adminPhaseCookie(adminState) },
      });
      const authorize = new URL(res.headers.get('location') ?? '');
      const setCookie = res.headers.get('set-cookie') ?? '';
      const cookieValue = /breeze_c2c_m365_consent=([^;]+)/.exec(setCookie)?.[1];
      return {
        state: authorize.searchParams.get('state') ?? '',
        nonce: authorize.searchParams.get('nonce') ?? '',
        codeChallenge: authorize.searchParams.get('code_challenge') ?? '',
        cookie: `breeze_c2c_m365_consent=${cookieValue ?? ''}`,
      };
    }

    it('redeems the code with the verifier and checks the nonce issued in the first leg for this browser', async () => {
      const leg1 = await runAdminConsentLeg('state-two-leg');
      expect(leg1.nonce).not.toBe('');
      expect(leg1.codeChallenge).not.toBe('');

      deleteMock.mockReturnValueOnce(chainMock([consentSessionRow(leg1.state, 'microsoft_365_identity')]));
      exchangeCodeMock.mockResolvedValueOnce({ idToken: 'signed-id-token', accessToken: null });
      verifyIdTokenMock.mockResolvedValueOnce({ tid: TENANT_GUID, oid: SIGNER_OID, sub: 'subject', wids: [GLOBAL_ADMIN_ROLE_ID] });
      selectMock.mockReturnValueOnce(chainMock([]));
      insertMock.mockReturnValueOnce(chainMock([makeConnection()]));
      acquireClientCredentialsTokenMock.mockResolvedValueOnce({ accessToken: 'fresh-access-token', expiresIn: 3600 });

      const res = await callbackApp.request(`/api/v1/c2c/m365/callback?state=${leg1.state}&code=auth-code`, {
        headers: { Cookie: leg1.cookie },
      });

      expect(res.headers.get('location')).toContain('c2c_connected=true');
      const exchangeArgs = exchangeCodeMock.mock.calls[0]?.[0] as { codeVerifier: string };
      expect(createHash('sha256').update(exchangeArgs.codeVerifier).digest('base64url')).toBe(leg1.codeChallenge);
      const verifyArgs = verifyIdTokenMock.mock.calls[0]?.[1] as { nonce: string };
      expect(verifyArgs.nonce).toBe(leg1.nonce);
    });

    it('issues a different nonce and verifier for each browser session', async () => {
      const first = await runAdminConsentLeg('state-browser-one');
      const second = await runAdminConsentLeg('state-browser-two');

      expect(first.state).not.toBe(second.state);
      expect(first.nonce).not.toBe(second.nonce);
      expect(first.codeChallenge).not.toBe(second.codeChallenge);
    });
  });
});
