import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHmac } from 'crypto';

const FIXED_SECRET = 'test-jwt-secret-must-be-at-least-32-characters-long';
const LABEL = 'ticket-mailbox-oauth';
const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTNER_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ATTACKER_TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MICROSOFT_OID = '55555555-5555-4555-8555-555555555555';
const ATTEMPT_ID = '66666666-6666-4666-8666-666666666666';
const ORG_ID = '77777777-7777-4777-8777-777777777777';
const GMAIL_CONN_ID = '88888888-8888-4888-8888-888888888888';

type PermissionName = 'ticket_mailbox:read' | 'ticket_mailbox:admin';
type AuthState = {
  scope: 'partner' | 'system' | 'organization';
  partnerId: string | null;
  partnerOrgAccess: 'all' | 'selected' | 'none' | null;
  mfa: boolean;
  permissions: Set<PermissionName>;
};

const { authRef, mocks, IdentityError } = vi.hoisted(() => ({
  IdentityError: class MicrosoftIdentityVerificationError extends Error {
    override readonly name = 'MicrosoftIdentityVerificationError';
  },
  authRef: { current: null as AuthState | null },
  mocks: {
    createPendingConnection: vi.fn(),
    createGmailConnection: vi.fn(),
    connectImapMailbox: vi.fn(),
    getMailboxConnection: vi.fn(),
    markPendingConsentFailed: vi.fn(async () => true),
    setConnectedMailboxStatus: vi.fn(async () => true),
    restoreVerifiedConnection: vi.fn(async () => true),
    isMailboxConnectionSnapshotCurrent: vi.fn(async () => true),
    probeMailbox: vi.fn(),
    rebaselineImapCursor: vi.fn(),
    refreshErrorReason: vi.fn(),
    bindVerifiedTenant: vi.fn(async () => {}),
    listMailboxConnections: vi.fn(async (): Promise<unknown[]> => []),
    disableConnection: vi.fn(async () => true),
    updateTrustedArcSealers: vi.fn(),
    updateGmailHandling: vi.fn(),
    createAdminConsentSession: vi.fn(),
    createIdentityVerificationSession: vi.fn(),
    consumeConsentSession: vi.fn(),
    hashTenantHint: vi.fn((tenant: string) => `tenant-hash:${tenant.toLowerCase()}`),
    exchangeMicrosoftAuthorizationCode: vi.fn(),
    verifyMicrosoftAdminIdToken: vi.fn(),
    hasMailboxConsentAdminRole: vi.fn(() => true),
    checkMailboxConsentAdminRoleViaGraph: vi.fn(async (): Promise<{ ok: boolean; reason?: string }> => ({ ok: false, reason: 'no_accepted_role' })),
    writeRouteAudit: vi.fn(),
    writeAuditEvent: vi.fn(),
    captureException: vi.fn(),
    platformConfig: vi.fn((): { clientId: string; clientSecret: string } | null => ({
      clientId: 'platform-client-id', clientSecret: 'platform-client-secret',
    })),
  },
}));

vi.mock('../../middleware/auth', () => ({
  dbAccessContextFromAuth: vi.fn(() => ({ scope: 'partner', accessiblePartnerIds: [PARTNER_ID] })),
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', {
      ...authRef.current,
      orgId: null,
      accessibleOrgIds: [],
      user: { id: USER_ID, email: 'admin@example.com', name: 'Admin' },
      token: { mfa: authRef.current.mfa },
    });
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'Not authenticated' }, 401);
    if (!scopes.includes(auth.scope)) return c.json({ error: 'Insufficient permissions' }, 403);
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

vi.mock('../../db', () => ({
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));

vi.mock('../../services/ticketMailbox/imapConnection', () => ({
  connectImapMailbox: mocks.connectImapMailbox,
}));

vi.mock('../../services/ticketMailbox/mailboxToken', () => ({
  getMailboxPlatformConfig: () => mocks.platformConfig(),
  getMailboxCallbackUri: () => 'https://app.example.com/api/v1/tickets/mailbox/callback',
}));
vi.mock('../../services/ticketMailbox/connectionService', () => ({
  createPendingConnection: mocks.createPendingConnection,
  createGmailConnection: mocks.createGmailConnection,
  getMailboxConnection: mocks.getMailboxConnection,
  markPendingConsentFailed: mocks.markPendingConsentFailed,
  setConnectedMailboxStatus: mocks.setConnectedMailboxStatus,
  restoreVerifiedConnection: mocks.restoreVerifiedConnection,
  isMailboxConnectionSnapshotCurrent: mocks.isMailboxConnectionSnapshotCurrent,
  probeMailbox: mocks.probeMailbox,
  rebaselineImapCursor: mocks.rebaselineImapCursor,
  refreshErrorReason: mocks.refreshErrorReason,
  bindVerifiedTenant: mocks.bindVerifiedTenant,
  listMailboxConnections: mocks.listMailboxConnections,
  disableConnection: mocks.disableConnection,
  updateGmailHandling: mocks.updateGmailHandling,
  updateTrustedArcSealers: mocks.updateTrustedArcSealers,
  MAILBOX_VERIFICATION_FAILED: 'Mailbox verification failed',
}));
vi.mock('../../services/ticketMailbox/consentSessionService', () => ({
  createAdminConsentSession: mocks.createAdminConsentSession,
  createIdentityVerificationSession: mocks.createIdentityVerificationSession,
  consumeConsentSession: mocks.consumeConsentSession,
  hashTenantHint: mocks.hashTenantHint,
}));
vi.mock('../../services/ticketMailbox/microsoftIdentity', () => ({
  MicrosoftIdentityVerificationError: IdentityError,
  buildMicrosoftAuthorizationUrl: vi.fn((input: Record<string, string>) => {
    const url = new URL(`https://login.microsoftonline.com/${input.tenantHint}/oauth2/v2.0/authorize`);
    Object.entries(input).forEach(([key, value]) => url.searchParams.set(key, value));
    return url.toString();
  }),
  exchangeMicrosoftAuthorizationCode: mocks.exchangeMicrosoftAuthorizationCode,
  verifyMicrosoftAdminIdToken: mocks.verifyMicrosoftAdminIdToken,
  hasMailboxConsentAdminRole: mocks.hasMailboxConsentAdminRole,
  checkMailboxConsentAdminRoleViaGraph: mocks.checkMailboxConsentAdminRoleViaGraph,
}));
vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: mocks.writeRouteAudit,
  writeAuditEvent: mocks.writeAuditEvent,
}));
vi.mock('../../services/sentry', () => ({ captureException: mocks.captureException }));

import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/partnerWideAccess';
import { mailboxRoutes } from './mailboxConnect';
import { ERROR_CODES } from '@breeze/shared';

function cookieFor(
  phase: 'admin_consent' | 'identity_verification',
  state: string,
  tenantHint = phase === 'identity_verification' ? TENANT_ID : null,
): string {
  const signedPayload = tenantHint ? `${phase}:${state}:${tenantHint}` : `${phase}:${state}`;
  const mac = createHmac('sha256', FIXED_SECRET)
    .update(`${LABEL}-cookie:${signedPayload}`)
    .digest('base64url');
  return tenantHint ? `${phase}.${tenantHint}.${mac}` : `${phase}.${mac}`;
}

function session(phase: 'admin_consent' | 'identity_verification', overrides: Record<string, unknown> = {}) {
  return {
    state: phase === 'admin_consent' ? 'admin-state' : 'identity-state',
    phase,
    partnerId: PARTNER_ID,
    connectionId: CONNECTION_ID,
    consentAttemptId: ATTEMPT_ID,
    userId: USER_ID,
    tenantHintHash: phase === 'identity_verification' ? `tenant-hash:${TENANT_ID}` : null,
    nonce: phase === 'identity_verification' ? 'stored-nonce' : null,
    codeVerifier: phase === 'identity_verification' ? 'stored-code-verifier' : null,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    consentAttemptId: ATTEMPT_ID,
    partnerId: PARTNER_ID,
    tenantId: TENANT_ID,
    mailboxAddress: 'support@example.com',
    displayName: 'Support',
    status: 'connected',
    deltaLink: null,
    strictSenderAuth: true,
    lastPolledAt: null,
    lastMessageAt: null,
    lastError: null,
    createdBy: USER_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function adminAuth(overrides: Partial<AuthState> = {}): AuthState {
  return {
    scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all', mfa: true,
    permissions: new Set<PermissionName>(['ticket_mailbox:read', 'ticket_mailbox:admin']),
    ...overrides,
  };
}

// #6936: an early callback exit (untrusted state/binding/params) must land the
// browser back on the settings card with a fixed reason code, never a bare JSON
// 400 on the API origin, and must not touch the connection row or audit log.
function expectCallbackRejected(response: Response, reason: string) {
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(
    `/settings/ticketing?ticketMailbox=error&reason=${reason}#email`,
  );
  expect(mocks.getMailboxConnection).not.toHaveBeenCalled();
  expect(mocks.markPendingConsentFailed).not.toHaveBeenCalled();
  expect(mocks.createIdentityVerificationSession).not.toHaveBeenCalled();
  expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
}

function expectNoLifecycleEffects() {
  expect(mocks.createPendingConnection).not.toHaveBeenCalled();
  expect(mocks.probeMailbox).not.toHaveBeenCalled();
  expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  expect(mocks.disableConnection).not.toHaveBeenCalled();
  expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
}

describe('M365 mailbox lifecycle routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = adminAuth();
    mocks.platformConfig.mockReturnValue({ clientId: 'platform-client-id', clientSecret: 'platform-client-secret' });
    mocks.createPendingConnection.mockResolvedValue(connection({ status: 'pending_consent', tenantId: null }));
    mocks.markPendingConsentFailed.mockResolvedValue(true);
    mocks.setConnectedMailboxStatus.mockResolvedValue(true);
    mocks.restoreVerifiedConnection.mockResolvedValue(true);
    mocks.isMailboxConnectionSnapshotCurrent.mockResolvedValue(true);
    mocks.bindVerifiedTenant.mockResolvedValue(undefined);
    mocks.disableConnection.mockResolvedValue(true);
    mocks.createAdminConsentSession.mockResolvedValue(session('admin_consent'));
    mocks.createIdentityVerificationSession.mockResolvedValue({
      session: session('identity_verification'), codeChallenge: 'stored-code-challenge',
    });
    mocks.consumeConsentSession.mockImplementation(async (_state: string, phase: string) => session(phase as never));
    mocks.exchangeMicrosoftAuthorizationCode.mockResolvedValue({
      idToken: 'verified-id-token', accessToken: 'delegated-access-token',
    });
    mocks.verifyMicrosoftAdminIdToken.mockResolvedValue({
      tid: TENANT_ID, oid: MICROSOFT_OID, sub: 'microsoft-sub', wids: ['accepted-role'],
    });
    mocks.hasMailboxConsentAdminRole.mockReturnValue(true);
    mocks.checkMailboxConsentAdminRoleViaGraph.mockResolvedValue({ ok: false, reason: 'no_accepted_role' });
    mocks.getMailboxConnection.mockResolvedValue(connection());
    mocks.probeMailbox.mockResolvedValue({ ok: true });
    app = new Hono();
    app.route('/', mailboxRoutes);
  });

  describe('GET /connections authorization', () => {
    it('denies unauthenticated callers', async () => {
      authRef.current = null;
      expect((await app.request('/connections')).status).toBe(401);
      expect(mocks.listMailboxConnections).not.toHaveBeenCalled();
    });

    it('denies organization scope', async () => {
      authRef.current = adminAuth({ scope: 'organization', partnerId: null, partnerOrgAccess: null });
      expect((await app.request('/connections')).status).toBe(403);
      expect(mocks.listMailboxConnections).not.toHaveBeenCalled();
    });

    it('denies callers missing mailbox read', async () => {
      authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:admin']) });
      expect((await app.request('/connections')).status).toBe(403);
      expect(mocks.listMailboxConnections).not.toHaveBeenCalled();
    });

    it('allows a read-only full-partner caller and returns the reduced service DTO', async () => {
      authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
      mocks.listMailboxConnections.mockResolvedValue([{ id: CONNECTION_ID, mailboxAddress: 'support@example.com' }]);
      const response = await app.request('/connections');
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        connections: [{ id: CONNECTION_ID, mailboxAddress: 'support@example.com' }],
        appId: 'platform-client-id',
        // #6936: the exact redirect URI to register on the Entra app, computed
        // by the same resolver the consent flow uses.
        redirectUri: 'https://app.example.com/api/v1/tickets/mailbox/callback',
      });
      expect(mocks.listMailboxConnections).toHaveBeenCalledWith(PARTNER_ID);
    });

    it('returns the public app id at runtime but never the client secret (#6935)', async () => {
      mocks.listMailboxConnections.mockResolvedValue([]);
      const response = await app.request('/connections');
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ connections: [], appId: 'platform-client-id', redirectUri: 'https://app.example.com/api/v1/tickets/mailbox/callback' });
      expect(text).not.toContain('platform-client-secret');
    });

    it('returns appId null when the Breeze Ticketing app is not configured (#6935)', async () => {
      mocks.platformConfig.mockReturnValue(null);
      mocks.listMailboxConnections.mockResolvedValue([]);
      const response = await app.request('/connections');
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ connections: [], appId: null, redirectUri: 'https://app.example.com/api/v1/tickets/mailbox/callback' });
    });

    it('allows system scope only when auth supplies a server-derived partner', async () => {
      authRef.current = adminAuth({ scope: 'system', partnerId: PARTNER_ID, partnerOrgAccess: null });
      expect((await app.request('/connections')).status).toBe(200);
      expect(mocks.listMailboxConnections).toHaveBeenCalledWith(PARTNER_ID);
    });

    it('denies system scope without a server-derived partner', async () => {
      authRef.current = adminAuth({ scope: 'system', partnerId: null, partnerOrgAccess: null });
      expect((await app.request('/connections')).status).toBe(403);
      expect(mocks.listMailboxConnections).not.toHaveBeenCalled();
    });
  });

  const mutations = [
    {
      name: 'connect',
      request: (target: Hono) => target.request('/connect', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mailboxAddress: 'support@example.com' }),
      }),
    },
    {
      name: 'retest',
      request: (target: Hono) => target.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' }),
    },
    {
      name: 'disable',
      request: (target: Hono) => target.request(`/connections/${CONNECTION_ID}`, { method: 'DELETE' }),
    },
  ];

  describe.each(mutations)('$name lifecycle authorization', ({ request }) => {
    it('denies callers missing mailbox admin', async () => {
      authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
      expect((await request(app)).status).toBe(403);
      expectNoLifecycleEffects();
    });

    it('denies callers missing MFA', async () => {
      authRef.current = adminAuth({ mfa: false });
      expect((await request(app)).status).toBe(403);
      expectNoLifecycleEffects();
    });

    it.each(['selected', 'none'] as const)('denies partner orgAccess=%s before service or audit calls', async (orgAccess) => {
      authRef.current = adminAuth({ partnerOrgAccess: orgAccess });
      const response = await request(app);
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED });
      expectNoLifecycleEffects();
    });

    it('allows system scope with a server-derived partner', async () => {
      authRef.current = adminAuth({ scope: 'system', partnerId: PARTNER_ID, partnerOrgAccess: null });
      expect((await request(app)).status).toBe(200);
    });

    it('denies system scope without a server-derived partner before mutation', async () => {
      authRef.current = adminAuth({ scope: 'system', partnerId: null, partnerOrgAccess: null });
      expect((await request(app)).status).toBe(403);
      expectNoLifecycleEffects();
    });
  });

  it('POST /connect creates a single-use admin session, binds its cookie, and audits once', async () => {
    const response = await app.request('/connect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mailboxAddress: 'support@example.com', displayName: 'Support' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('ticket_mailbox_oauth_state=admin_consent.');
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(mocks.createAdminConsentSession).toHaveBeenCalledWith({
      partnerId: PARTNER_ID, connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, userId: USER_ID,
    });
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.consent_initiated', resourceId: CONNECTION_ID,
      details: { partnerId: PARTNER_ID, connectionId: CONNECTION_ID, mailboxAddress: 'support@example.com', outcome: 'initiated' },
    }));
  });

  it('admin consent treats tenant as an endpoint hint only and rotates into identity verification', async () => {
    const adminState = 'admin-state';
    const response = await app.request(
      `/callback?state=${adminState}&tenant=${ATTACKER_TENANT}&admin_consent=True`,
      { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('admin_consent', adminState)}` } },
    );
    expect(response.status).toBe(302);
    expect(mocks.consumeConsentSession).toHaveBeenCalledWith(adminState, 'admin_consent');
    expect(mocks.createIdentityVerificationSession).toHaveBeenCalledWith({
      partnerId: PARTNER_ID, connectionId: CONNECTION_ID,
      consentAttemptId: ATTEMPT_ID, userId: USER_ID, tenantHint: ATTACKER_TENANT,
    });
    expect(response.headers.get('set-cookie')).toContain('ticket_mailbox_oauth_state=identity_verification.');
    expect(response.headers.get('location')).toContain(`/${ATTACKER_TENANT}/oauth2/v2.0/authorize`);
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.markPendingConsentFailed).not.toHaveBeenCalled();
  });

  it('sanitizes identity-session creation failures before sending them to telemetry', async () => {
    const rawDatabaseMessage = [
      'duplicate key',
      'admin-state',
      'leaked-nonce',
      'leaked-pkce-verifier',
    ].join(':');
    mocks.createIdentityVerificationSession.mockRejectedValue(new Error(rawDatabaseMessage));

    const response = await app.request(
      `/callback?state=admin-state&tenant=${TENANT_ID}&admin_consent=True`,
      { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('admin_consent', 'admin-state')}` } },
    );

    expect(response.status).toBe(302);
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    const telemetryError = mocks.captureException.mock.calls[0]?.[0];
    expect(telemetryError).toBeInstanceOf(Error);
    expect((telemetryError as Error).message).toBe('Mailbox identity setup failed');
    const serializedTelemetry = String((telemetryError as Error).message);
    expect(serializedTelemetry).not.toContain(rawDatabaseMessage);
    expect(serializedTelemetry).not.toContain('admin-state');
    expect(serializedTelemetry).not.toContain('leaked-nonce');
    expect(serializedTelemetry).not.toContain('leaked-pkce-verifier');
  });

  it.each(['admin_consent', 'identity_verification'] as const)(
    'consumes a %s provider error once, requires re-consent, and writes one sanitized failure audit',
    async (phase) => {
      const state = phase === 'admin_consent' ? 'admin-state' : 'identity-state';
      const response = await app.request(`/callback?state=${state}&error=access_denied&error_description=raw-provider-detail`, {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor(phase, state)}` },
      });
      expect(response.status).toBe(302);
      expect(mocks.consumeConsentSession).toHaveBeenCalledWith(state, phase);
      expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
      expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'ticket_mailbox.verification_failed', actorId: USER_ID,
        details: expect.objectContaining({ outcome: 'invalid_identity' }),
      }));
      expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('raw-provider-detail');
      expect(mocks.probeMailbox).not.toHaveBeenCalled();
      expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
      expect(mocks.markPendingConsentFailed).toHaveBeenCalledWith(
        CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed',
      );
    },
  );

  it('treats Microsoft\'s admin-consent error shape (error + admin_consent=True) as a provider error, not a malformed callback', async () => {
    // Observed in production 2026-09-21: a Conditional Access refusal (AADSTS50097)
    // came back as ?error=invalid_grant&error_description=...&admin_consent=True&state=...
    // and the route answered 400 "Invalid OAuth callback parameters", leaving the
    // connection stuck in pending_consent with no recorded failure.
    const response = await app.request(
      '/callback?state=admin-state&error=invalid_grant&error_description=AADSTS50097%3a+Device+authentication+is+required&admin_consent=True',
      { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('admin_consent', 'admin-state')}` } },
    );
    expect(response.status).toBe(302);
    expect(mocks.consumeConsentSession).toHaveBeenCalledWith('admin-state', 'admin_consent');
    expect(mocks.markPendingConsentFailed).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed',
    );
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('AADSTS50097');
  });

  it('treats a consumed callback from an older consent attempt as one audited stale no-op', async () => {
    mocks.markPendingConsentFailed.mockResolvedValue(false);
    const response = await app.request(
      '/callback?state=identity-state&error=access_denied',
      { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` } },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=stale');
    expect(mocks.markPendingConsentFailed).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed',
    );
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.verification_failed',
      details: expect.objectContaining({ outcome: 'stale_attempt' }),
    }));
  });

  it.each([
    ['missing', undefined],
    ['mismatched', 'identity_verification.invalid-cookie-mac'],
  ])('rejects a %s browser-binding cookie before consuming state', async (_label, cookie) => {
    const response = await app.request('/callback?state=admin-state&tenant=11111111-1111-4111-8111-111111111111&admin_consent=True', {
      headers: cookie ? { cookie: `ticket_mailbox_oauth_state=${cookie}` } : undefined,
    });
    expectCallbackRejected(response, 'binding_mismatch');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
  });

  it('identity callback uses stored PKCE/nonce/platform credentials and binds only verified tid', async () => {
    const identityState = 'identity-state';
    const response = await app.request(`/callback?state=${identityState}&code=authorization-code`, {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', identityState)}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=connected');
    expect(mocks.consumeConsentSession).toHaveBeenCalledWith(identityState, 'identity_verification');
    expect(mocks.exchangeMicrosoftAuthorizationCode).toHaveBeenCalledWith({
      tenantHint: TENANT_ID,
      clientId: 'platform-client-id',
      clientSecret: 'platform-client-secret',
      redirectUri: 'https://app.example.com/api/v1/tickets/mailbox/callback',
      code: 'authorization-code',
      codeVerifier: 'stored-code-verifier',
    });
    expect(mocks.verifyMicrosoftAdminIdToken).toHaveBeenCalledWith('verified-id-token', {
      tenantHint: TENANT_ID, clientId: 'platform-client-id', nonce: 'stored-nonce',
    });
    expect(mocks.getMailboxConnection).toHaveBeenCalledWith(CONNECTION_ID, PARTNER_ID);
    expect(mocks.probeMailbox).toHaveBeenCalledWith(TENANT_ID, 'support@example.com');
    expect(mocks.bindVerifiedTenant).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID, {
      microsoftOid: MICROSOFT_OID, breezeUserId: USER_ID,
      },
    );
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.tenant_binding_verified', actorId: USER_ID,
      details: {
        partnerId: PARTNER_ID, connectionId: CONNECTION_ID, mailboxAddress: 'support@example.com',
        verifiedTenantId: TENANT_ID, outcome: 'verified',
      },
    }));
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('authorization-code');
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('verified-id-token');
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('platform-client-secret');
  });

  it('cannot bind a completed callback after a newer connect attempt replaced its generation', async () => {
    mocks.bindVerifiedTenant.mockRejectedValue(new Error('Pending mailbox connection attempt is stale'));
    mocks.markPendingConsentFailed.mockResolvedValue(false);

    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=stale');
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.verification_failed',
      details: expect.objectContaining({ outcome: 'stale_attempt' }),
    }));
  });

  it('rejects an identity cookie tenant whose hash does not match the consumed session', async () => {
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: {
        cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state', ATTACKER_TENANT)}`,
      },
    });

    expectCallbackRejected(response, 'binding_mismatch');
    expect(mocks.consumeConsentSession).toHaveBeenCalledWith('identity-state', 'identity_verification');
    expect(mocks.exchangeMicrosoftAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.verifyMicrosoftAdminIdToken).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects an identity cookie without its tenant before consuming state', async () => {
    const mac = createHmac('sha256', FIXED_SECRET)
      .update(`${LABEL}-cookie:identity_verification:identity-state`)
      .digest('base64url');
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=identity_verification.${mac}` },
    });

    expectCallbackRejected(response, 'binding_mismatch');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.exchangeMicrosoftAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['tampered', `identity_verification.${TENANT_ID}.invalid-signature`],
  ])('rejects a %s identity cookie before state or provider work', async (_label, cookie) => {
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: cookie ? { cookie: `ticket_mailbox_oauth_state=${cookie}` } : undefined,
    });

    expectCallbackRejected(response, 'binding_mismatch');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.exchangeMicrosoftAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.verifyMicrosoftAdminIdToken).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  });

  it('rejects callback query injection that mixes identity code with a tenant hint', async () => {
    const identityState = 'identity-state';
    const response = await app.request(
      `/callback?state=${identityState}&code=authorization-code&tenant=${ATTACKER_TENANT}`,
      { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', identityState)}` } },
    );
    expectCallbackRejected(response, 'invalid_callback');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid code', 'exchange'],
    ['invalid issuer', 'verify'],
    ['invalid audience', 'verify'],
    ['invalid nonce', 'verify'],
    ['invalid tenant', 'verify'],
  ])('%s fails closed without probing or binding', async (_label, failureAt) => {
    if (failureAt === 'exchange') mocks.exchangeMicrosoftAuthorizationCode.mockRejectedValue(new Error('raw token body'));
    else mocks.verifyMicrosoftAdminIdToken.mockRejectedValue(new Error('raw identity detail'));
    const response = await app.request('/callback?state=identity-state&code=bad-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=error');
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.verification_failed', actorId: USER_ID,
      details: expect.objectContaining({ outcome: 'invalid_identity' }),
    }));
    const serialized = JSON.stringify(mocks.writeAuditEvent.mock.calls);
    expect(serialized).not.toContain('raw token body');
    expect(serialized).not.toContain('raw identity detail');
    expect(serialized).not.toContain('bad-code');
  });

  it('rejects an identity without an accepted administrator role via wids or a live Graph lookup', async () => {
    mocks.hasMailboxConsentAdminRole.mockReturnValue(false);
    mocks.checkMailboxConsentAdminRoleViaGraph.mockResolvedValue({ ok: false, reason: 'no_accepted_role' });
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'insufficient_role' }),
    }));
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it('logs which admin-role check failed server-side, without token material', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.hasMailboxConsentAdminRole.mockReturnValue(false);
      mocks.checkMailboxConsentAdminRoleViaGraph.mockResolvedValue({ ok: false, reason: 'graph_http_error', status: 403 } as never);
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(warn).toHaveBeenCalledWith(
        '[ticketMailbox] consent admin-role check failed',
        expect.objectContaining({ widsAdminRole: false, graphCheck: 'graph_http_error', graphStatus: 403 }),
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('delegated-access-token');
      expect(logged).not.toContain('verified-id-token');
      expect(mocks.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Mailbox consent admin-role check failed via Graph: graph_http_error' }),
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('skips the live Graph lookup when the wids claim already carries an accepted role', async () => {
    mocks.hasMailboxConsentAdminRole.mockReturnValue(true);
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.headers.get('location')).toContain('ticketMailbox=connected');
    expect(mocks.checkMailboxConsentAdminRoleViaGraph).not.toHaveBeenCalled();
  });

  it('falls back to a live Graph directory-role check when wids has no accepted role, and connects on success', async () => {
    // Reproduces tenants where wids is absent or unaccepted in the ID token
    // despite correct optionalClaims.idToken configuration.
    mocks.hasMailboxConsentAdminRole.mockReturnValue(false);
    mocks.checkMailboxConsentAdminRoleViaGraph.mockResolvedValue({ ok: true });
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=connected');
    expect(mocks.checkMailboxConsentAdminRoleViaGraph).toHaveBeenCalledWith(
      'delegated-access-token',
      { tid: TENANT_ID, oid: MICROSOFT_OID },
    );
    expect(mocks.probeMailbox).toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).toHaveBeenCalled();
  });

  it('rejects replayed state before any identity or audit work', async () => {
    mocks.consumeConsentSession.mockResolvedValue(null);
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expectCallbackRejected(response, 'expired');
    expect(mocks.exchangeMicrosoftAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
  });

  it('never binds tenant ownership when the probe fails for an auth/consent reason (re-consent is the right next step)', async () => {
    mocks.probeMailbox.mockResolvedValue({ ok: false, kind: 'auth', error: 'Graph leaked body' });
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=needs_policy');
    expect(mocks.probeMailbox).toHaveBeenCalledWith(TENANT_ID, 'support@example.com');
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.markPendingConsentFailed).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed',
    );
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ verifiedTenantId: TENANT_ID, outcome: 'probe_failed' }),
    }));
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain('Graph leaked body');
  });

  it.each([
    ['policy not yet propagated (403)', 'policy', 'Graph 403 (ErrorAccessDenied)'],
    ['mailbox not found yet (404)', 'policy', 'Graph 404 (ErrorInvalidUser)'],
    ['transient Graph outage (503)', 'transient', 'Graph 503'],
  ] as const)('#7569: %s keeps the verified tenant bound in `error` so the Application Access step stays visible', async (_l, kind, reason) => {
    mocks.probeMailbox.mockResolvedValue({ ok: false, kind, error: 'x', reason });
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=needs_policy');
    expect(mocks.bindVerifiedTenant).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID,
      { microsoftOid: MICROSOFT_OID, breezeUserId: USER_ID },
      { status: 'error', lastError: `Mailbox verification failed: ${reason}` },
    );
    expect(mocks.markPendingConsentFailed).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.verification_failed',
      details: expect.objectContaining({ outcome: 'probe_failed', probeReason: reason }),
    }));
  });

  it('#7569: falls back to reauth_required when the tenant cannot be bound after a non-auth probe failure', async () => {
    mocks.probeMailbox.mockResolvedValue({ ok: false, kind: 'policy', error: 'x', reason: 'Graph 403' });
    mocks.bindVerifiedTenant.mockRejectedValue(new Error('Mailbox tenant is already owned by another partner'));
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=error');
    expect(mocks.markPendingConsentFailed).toHaveBeenCalled();
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'ownership_conflict' }),
    }));
  });

  it('#7569: an absent probe kind fails closed to reauth_required (no tenant bind)', async () => {
    mocks.probeMailbox.mockResolvedValue({ ok: false, error: 'x' });
    await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.markPendingConsentFailed).toHaveBeenCalled();
  });

  it('carries the sanitized probe reason into lastError and the audit details', async () => {
    mocks.probeMailbox.mockResolvedValue({ ok: false, kind: 'auth', error: 'Graph returned 401', reason: 'Graph 403 (ErrorAccessDenied)' });
    await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(mocks.markPendingConsentFailed).toHaveBeenCalledWith(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed: Graph 403 (ErrorAccessDenied)',
    );
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'probe_failed', probeReason: 'Graph 403 (ErrorAccessDenied)' }),
    }));
  });

  it('retest returns and stores the sanitized probe reason', async () => {
    mocks.setConnectedMailboxStatus.mockResolvedValue(true);
    mocks.getMailboxConnection.mockResolvedValueOnce(connection({ status: 'connected' }));
    mocks.probeMailbox.mockResolvedValueOnce({ ok: false, error: 'Graph returned 404', reason: 'Graph 404 (ErrorInvalidUser)' });
    const res = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    await expect(res.json()).resolves.toEqual({
      ok: false, error: 'Mailbox verification failed: Graph 404 (ErrorInvalidUser)',
    });
    expect(mocks.setConnectedMailboxStatus).toHaveBeenCalledWith(
      expect.anything(), 'error', 'Mailbox verification failed: Graph 404 (ErrorInvalidUser)',
    );
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ probeReason: 'Graph 404 (ErrorInvalidUser)' }),
    }));
  });

  it('refreshes the stored reason on a repeated failed retest of an already-error connection (#6192)', async () => {
    mocks.refreshErrorReason.mockResolvedValue(true);
    mocks.getMailboxConnection.mockResolvedValueOnce(connection({ status: 'error' }));
    mocks.probeMailbox.mockResolvedValueOnce({ ok: false, error: 'Graph returned 404', reason: 'Graph 404 (ErrorInvalidUser)' });
    const res = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    await expect(res.json()).resolves.toEqual({
      ok: false, error: 'Mailbox verification failed: Graph 404 (ErrorInvalidUser)',
    });
    expect(mocks.refreshErrorReason).toHaveBeenCalledWith(
      expect.anything(), 'Mailbox verification failed: Graph 404 (ErrorInvalidUser)',
    );
  });

  it('audits a cross-partner ownership conflict without exposing the service error', async () => {
    mocks.bindVerifiedTenant.mockRejectedValue(new Error(`Mailbox tenant is already owned by another partner: ${OTHER_PARTNER_ID}`));
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('ticketMailbox=error');
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'ownership_conflict' }),
    }));
    expect(JSON.stringify(mocks.writeAuditEvent.mock.calls)).not.toContain(OTHER_PARTNER_ID);
  });

  it('does not misclassify a non-ownership bind failure as a cross-partner conflict', async () => {
    mocks.bindVerifiedTenant.mockRejectedValue(new Error('Pending mailbox connection not found'));
    await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'invalid_identity' }),
    }));
  });

  it('writes one sanitized failure audit even when callback cleanup reads and writes fail', async () => {
    mocks.exchangeMicrosoftAuthorizationCode.mockRejectedValue(new Error('sanitized upstream failure'));
    mocks.getMailboxConnection.mockRejectedValue(new Error('database read detail'));
    mocks.markPendingConsentFailed.mockRejectedValue(new Error('database write detail'));
    const response = await app.request('/callback?state=identity-state&code=authorization-code', {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expect(response.status).toBe(302);
    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.verification_failed', actorId: USER_ID,
      details: { partnerId: PARTNER_ID, connectionId: CONNECTION_ID, outcome: 'invalid_identity' },
    }));
    const serialized = JSON.stringify(mocks.writeAuditEvent.mock.calls);
    expect(serialized).not.toContain('database read detail');
    expect(serialized).not.toContain('database write detail');
  });

  it.each([
    ['reauth_required', TENANT_ID],
    ['pending_consent', null],
    ['pending_consent', TENANT_ID],
    ['disabled', TENANT_ID],
    ['error', null],
    ['connected', null],
  ])('retest rejects %s/tenant=%s with re-consent required', async (status, tenantId) => {
    mocks.getMailboxConnection.mockResolvedValue(connection({ status, tenantId }));
    const response = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'Mailbox re-consent required', code: ERROR_CODES.MAILBOX_RECONSENT_REQUIRED });
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('retests only a connected verified tenant and audits exactly once', async () => {
    const response = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mocks.probeMailbox).toHaveBeenCalledWith(TENANT_ID, 'support@example.com');
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    expect(mocks.setConnectedMailboxStatus).not.toHaveBeenCalled();
    expect(mocks.restoreVerifiedConnection).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.retested',
      details: expect.objectContaining({ verifiedTenantId: TENANT_ID, outcome: 'verified' }),
    }));
  });

  it('allows a failed verified retest to succeed on retry without re-consent', async () => {
    mocks.setConnectedMailboxStatus.mockResolvedValue(true);
    mocks.restoreVerifiedConnection.mockResolvedValue(true);
    mocks.getMailboxConnection
      .mockResolvedValueOnce(connection({ status: 'connected' }))
      .mockResolvedValueOnce(connection({ status: 'error' }));
    mocks.probeMailbox
      .mockResolvedValueOnce({ ok: false, error: 'Graph leaked body' })
      .mockResolvedValueOnce({ ok: true });

    const failed = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    const retried = await app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });

    expect(failed.status).toBe(200);
    await expect(failed.json()).resolves.toEqual({ ok: false, error: 'Mailbox verification failed' });
    expect(retried.status).toBe(200);
    await expect(retried.json()).resolves.toEqual({ ok: true });
    expect(mocks.probeMailbox).toHaveBeenCalledTimes(2);
    expect(mocks.setConnectedMailboxStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: CONNECTION_ID, consentAttemptId: ATTEMPT_ID }),
      'error', 'Mailbox verification failed',
    );
    expect(mocks.restoreVerifiedConnection).toHaveBeenCalledWith(expect.objectContaining({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    }));
  });

  it('does not overwrite disable when a failed retest finishes after it', async () => {
    let finishProbe!: (value: { ok: false; error: string }) => void;
    mocks.probeMailbox.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));
    mocks.setConnectedMailboxStatus.mockResolvedValue(false);

    const retest = app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    await vi.waitFor(() => expect(mocks.probeMailbox).toHaveBeenCalledOnce());
    // disableConnection rotates the generation while the Graph probe is paused.
    finishProbe({ ok: false, error: 'Graph denied' });
    const response = await retest;

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'Mailbox connection changed during retest', code: ERROR_CODES.CONFLICT });
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.retested',
      details: expect.objectContaining({ outcome: 'stale' }),
    }));
  });

  it('returns stale when disable wins during a successful connected retest with no transition', async () => {
    let finishProbe!: (value: { ok: true }) => void;
    mocks.probeMailbox.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));
    mocks.isMailboxConnectionSnapshotCurrent.mockResolvedValue(false);

    const retest = app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    await vi.waitFor(() => expect(mocks.probeMailbox).toHaveBeenCalledOnce());
    finishProbe({ ok: true });
    const response = await retest;

    expect(response.status).toBe(409);
    expect(mocks.isMailboxConnectionSnapshotCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ id: CONNECTION_ID, consentAttemptId: ATTEMPT_ID }),
      'connected',
    );
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'stale' }),
    }));
  });

  it('returns stale when generation rotates during a failed error retest with no transition', async () => {
    mocks.getMailboxConnection.mockResolvedValue(connection({ status: 'error' }));
    let finishProbe!: (value: { ok: false; error: string }) => void;
    mocks.probeMailbox.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));
    mocks.refreshErrorReason.mockResolvedValue(false);

    const retest = app.request(`/connections/${CONNECTION_ID}/retest`, { method: 'POST' });
    await vi.waitFor(() => expect(mocks.probeMailbox).toHaveBeenCalledOnce());
    finishProbe({ ok: false, error: 'Graph denied' });
    const response = await retest;

    expect(response.status).toBe(409);
    expect(mocks.refreshErrorReason).toHaveBeenCalledWith(
      expect.objectContaining({ id: CONNECTION_ID, consentAttemptId: ATTEMPT_ID }),
      'Mailbox verification failed',
    );
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ outcome: 'stale' }),
    }));
  });

  it('disables and audits exactly once after the service succeeds', async () => {
    const response = await app.request(`/connections/${CONNECTION_ID}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(mocks.disableConnection).toHaveBeenCalledWith(CONNECTION_ID, PARTNER_ID);
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ticket_mailbox.disabled',
      details: {
        partnerId: PARTNER_ID, connectionId: CONNECTION_ID,
        mailboxAddress: 'support@example.com', verifiedTenantId: TENANT_ID, outcome: 'disabled',
      },
    }));
  });

  it.each([
    ['/callback?state=admin-state', 'admin_consent'],
    ['/callback?state=admin-state&tenant=not-a-guid&admin_consent=True', 'admin_consent'],
    ['/callback?state=identity-state', 'identity_verification'],
    ['/callback?state=identity-state&code=x&error=access_denied', 'identity_verification'],
  ])('rejects missing or ambiguous callback input: %s', async (path, phase) => {
    const state = phase === 'admin_consent' ? 'admin-state' : 'identity-state';
    const response = await app.request(path, {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor(phase as never, state)}` },
    });
    expectCallbackRejected(response, 'invalid_callback');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  });

  it.each([
    [`/callback?state=admin-state&tenant=${TENANT_ID}&admin_consent=True&code=`, 'admin_consent'],
    [`/callback?state=admin-state&tenant=${TENANT_ID}&admin_consent=True&error=`, 'admin_consent'],
    [`/callback?state=admin-state&tenant=${TENANT_ID}&admin_consent=True&error_description=`, 'admin_consent'],
    ['/callback?state=identity-state&code=authorization-code&tenant=', 'identity_verification'],
    ['/callback?state=identity-state&code=authorization-code&admin_consent=', 'identity_verification'],
    ['/callback?state=identity-state&code=authorization-code&error=', 'identity_verification'],
    ['/callback?state=identity-state&code=authorization-code&error_description=', 'identity_verification'],
    ['/callback?state=identity-state&error=access_denied&code=', 'identity_verification'],
    ['/callback?state=identity-state&error=access_denied&tenant=', 'identity_verification'],
    ['/callback?state=identity-state&error=access_denied&admin_consent=', 'identity_verification'],
    ['/callback?state=identity-state&error_description=stray', 'identity_verification'],
    ['/callback?state=identity-state&error=&error_description=detail', 'identity_verification'],
  ])('rejects callback fields mixed by presence before consuming state: %s', async (path, phase) => {
    const state = phase === 'admin_consent' ? 'admin-state' : 'identity-state';
    const response = await app.request(path, {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor(phase as never, state)}` },
    });
    expectCallbackRejected(response, 'invalid_callback');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
    expect(mocks.probeMailbox).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
  });

  it.each([
    ['no query at all', '/callback'],
    ['an empty state', '/callback?state=&code=authorization-code'],
  ])('redirects a callback with %s back to the card without consuming state', async (_label, path) => {
    const response = await app.request(path, {
      headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
    });
    expectCallbackRejected(response, 'invalid_callback');
    expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
  });

  it.each(['state', 'code', 'tenant', 'admin_consent', 'error'])(
    'rejects duplicate %s callback parameters without consuming state',
    async (field) => {
      const base = new URL('https://example.test/callback');
      base.searchParams.set('state', 'identity-state');
      base.searchParams.set('code', 'authorization-code');
      base.searchParams.append(field, field === 'state' ? 'other-state' : 'duplicate');
      const response = await app.request(`${base.pathname}${base.search}`, {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expectCallbackRejected(response, 'invalid_callback');
      expect(mocks.consumeConsentSession).not.toHaveBeenCalled();
      expect(mocks.probeMailbox).not.toHaveBeenCalled();
      expect(mocks.bindVerifiedTenant).not.toHaveBeenCalled();
    },
  );
  // Self-hosters have no Sentry DSN: every consent-callback failure must leave
  // one sanitized `[ticketMailbox]` line in stdout (`docker logs`), and never
  // tokens, codes, state, cookies, query tenant hints or raw Microsoft text.
  describe('stdout diagnostics for callback failures', () => {
    const SECRET_BITS = ['admin-state', 'identity-state', 'authorization-code', 'stored-nonce', 'stored-code-verifier'];

    function warnCalls(): string {
      return JSON.stringify(vi.mocked(console.warn).mock.calls);
    }

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.mocked(console.warn).mockRestore();
    });

    it('logs a provider error with only its validated code and AADSTS number, never the raw description', async () => {
      const response = await app.request(
        '/callback?state=identity-state&error=invalid_client&error_description=AADSTS7000215%3A+Invalid+client+secret+provided+for+app+xyz-SECRET-HINT',
        { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` } },
      );
      expect(response.status).toBe(302);
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        connectionId: CONNECTION_ID,
        phase: 'identity_verification',
        outcome: 'invalid_identity',
        step: 'provider_error',
        providerError: 'invalid_client',
        aadsts: 'AADSTS7000215',
      }));
      const logged = warnCalls();
      expect(logged).not.toContain('Invalid client secret');
      expect(logged).not.toContain('SECRET-HINT');
      for (const bit of SECRET_BITS) expect(logged).not.toContain(bit);
    });

    it('replaces an unexpected provider error code rather than echoing it', async () => {
      await app.request(
        '/callback?state=identity-state&error=Evil%20Code%3Cscript%3E',
        { headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` } },
      );
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        outcome: 'invalid_identity', providerError: 'unrecognized',
      }));
      expect(warnCalls()).not.toContain('Evil');
      expect(warnCalls()).not.toContain('aadsts');
    });

    it.each([
      ['an ownership conflict', new Error(`Mailbox tenant is already owned by another partner: ${OTHER_PARTNER_ID}`), 'ownership_conflict'],
      ['any other bind failure', new Error('connection reset'), 'invalid_identity'],
    ])('logs %s at tenant binding with its outcome', async (_label, error, outcome) => {
      mocks.bindVerifiedTenant.mockRejectedValue(error);
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        connectionId: CONNECTION_ID, outcome, step: 'tenant_binding',
      }));
      expect(warnCalls()).not.toContain(OTHER_PARTNER_ID);
      expect(warnCalls()).not.toContain('connection reset');
    });

    it('logs a non-identity exception during verification with its error class only', async () => {
      mocks.exchangeMicrosoftAuthorizationCode.mockRejectedValue(new TypeError('fetch failed: raw socket detail'));
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        outcome: 'invalid_identity', step: 'unexpected_error', errorName: 'TypeError',
      }));
      expect(warnCalls()).not.toContain('raw socket detail');
    });

    it('logs an identity-check rejection as identity_verification (the check itself is logged by the service)', async () => {
      mocks.verifyMicrosoftAdminIdToken.mockRejectedValue(new IdentityError('Microsoft identity verification failed'));
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        outcome: 'invalid_identity', step: 'identity_verification',
      }));
    });

    it('logs a replaced consent attempt as stale_attempt', async () => {
      mocks.getMailboxConnection.mockResolvedValue(connection({ consentAttemptId: '12121212-1212-4212-8212-121212121212' }));
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        connectionId: CONNECTION_ID, outcome: 'stale_attempt', step: 'attempt_replaced',
      }));
    });

    it('logs an unconfigured platform app', async () => {
      mocks.platformConfig.mockReturnValue(null);
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        outcome: 'invalid_identity', step: 'platform_not_configured',
      }));
    });

    it('logs a failed identity-session setup after admin consent', async () => {
      mocks.createIdentityVerificationSession.mockRejectedValue(new Error('db down'));
      await app.request(`/callback?state=admin-state&tenant=${TENANT_ID}&admin_consent=True`, {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('admin_consent', 'admin-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        phase: 'admin_consent', outcome: 'invalid_identity', step: 'identity_session_setup',
      }));
      expect(warnCalls()).not.toContain(TENANT_ID);
    });

    it('logs a failed connection lookup', async () => {
      mocks.getMailboxConnection.mockRejectedValue(new Error('db down'));
      await app.request('/callback?state=identity-state&code=authorization-code', {
        headers: { cookie: `ticket_mailbox_oauth_state=${cookieFor('identity_verification', 'identity-state')}` },
      });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback failed', expect.objectContaining({
        outcome: 'invalid_identity', step: 'connection_lookup',
      }));
    });

    it.each([
      ['binding_mismatch', '/callback?state=admin-state&tenant=11111111-1111-4111-8111-111111111111&admin_consent=True', undefined],
      ['invalid_callback', '/callback?state=identity-state&code=authorization-code&tenant=' + ATTACKER_TENANT, cookieFor('identity_verification', 'identity-state')],
      ['expired', '/callback?state=identity-state&code=authorization-code', cookieFor('identity_verification', 'identity-state')],
    ])('logs a pre-session %s rejection with its reason and no connection id or query data', async (reason, path, cookie) => {
      if (reason === 'expired') mocks.consumeConsentSession.mockResolvedValue(null);
      await app.request(path, { headers: cookie ? { cookie: `ticket_mailbox_oauth_state=${cookie}` } : undefined });
      expect(console.warn).toHaveBeenCalledWith('[ticketMailbox] consent callback rejected', expect.objectContaining({ reason }));
      const logged = warnCalls();
      expect(logged).not.toContain('connectionId');
      expect(logged).not.toContain(ATTACKER_TENANT);
      expect(logged).not.toContain(TENANT_ID);
      for (const bit of SECRET_BITS) expect(logged).not.toContain(bit);
    });
  });
});

describe('POST /connect/imap', () => {
  const password = 'example-app-password';
  const post = (body = { host: 'mail.example', username: 'support', password, mailboxAddress: 'help@example.com' }) =>
    new Hono().route('/', mailboxRoutes).request('/connect/imap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', 'mail.example');
    vi.stubEnv('APP_ENCRYPTION_KEY_ID', 'test-key');
    authRef.current = adminAuth();
    mocks.connectImapMailbox.mockResolvedValue(CONNECTION_ID);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { mfa: false },
    { permissions: new Set<PermissionName>(['ticket_mailbox:read']) },
    { partnerOrgAccess: 'selected' as const },
  ])('requires MFA, mailbox admin and full partner access (%j)', async (overrides) => {
    authRef.current = adminAuth(overrides);
    expect((await post()).status).toBe(403);
    expect(mocks.connectImapMailbox).not.toHaveBeenCalled();
  });

  it('does not probe in hosted mode or with an empty allowlist', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    expect((await post()).status).toBe(400);
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', '');
    expect((await post()).status).toBe(400);
    expect(mocks.connectImapMailbox).not.toHaveBeenCalled();
  });

  it('uses the caller partner, defaults the folder, and never echoes the credential', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connectionId: CONNECTION_ID, status: 'connected' });
    expect(mocks.connectImapMailbox).toHaveBeenCalledWith(expect.objectContaining({
      partnerId: PARTNER_ID, folder: 'INBOX', password,
    }), expect.objectContaining({ accessiblePartnerIds: [PARTNER_ID] }));
    expect(JSON.stringify(mocks.writeRouteAudit.mock.calls)).not.toContain(password);
  });
});

describe('POST /connect/gmail (production Gmail connect route, #6593)', () => {
  let app: Hono;

  const gmailBody = (overrides: Record<string, unknown> = {}) => ({
    orgId: ORG_ID, mailboxAddress: 'help@client.example', displayName: 'Support', ...overrides,
  });
  const postGmail = (target: Hono, body: Record<string, unknown> = gmailBody()) =>
    target.request('/connect/gmail', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = adminAuth();
    mocks.createGmailConnection.mockResolvedValue({ ok: true, id: GMAIL_CONN_ID });
    app = new Hono();
    app.route('/', mailboxRoutes);
  });

  it('denies unauthenticated callers', async () => {
    authRef.current = null;
    expect((await postGmail(app)).status).toBe(401);
    expect(mocks.createGmailConnection).not.toHaveBeenCalled();
  });

  it('denies callers missing mailbox admin', async () => {
    authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
    expect((await postGmail(app)).status).toBe(403);
    expect(mocks.createGmailConnection).not.toHaveBeenCalled();
  });

  it('denies callers missing MFA', async () => {
    authRef.current = adminAuth({ mfa: false });
    expect((await postGmail(app)).status).toBe(403);
    expect(mocks.createGmailConnection).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)('denies partner orgAccess=%s before the service or audit', async (orgAccess) => {
    authRef.current = adminAuth({ partnerOrgAccess: orgAccess });
    const response = await postGmail(app);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED });
    expect(mocks.createGmailConnection).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('rejects an invalid body (missing orgId, bad email) before the service', async () => {
    expect((await postGmail(app, { mailboxAddress: 'help@client.example' } as Record<string, unknown>)).status).toBe(400);
    expect((await postGmail(app, gmailBody({ mailboxAddress: 'not-an-email' }))).status).toBe(400);
    expect(mocks.createGmailConnection).not.toHaveBeenCalled();
  });

  it('provisions the connection, returns the connected DTO, and audits once', async () => {
    const response = await postGmail(app);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ connectionId: GMAIL_CONN_ID, status: 'connected' });
    expect(mocks.createGmailConnection).toHaveBeenCalledWith({
      partnerId: PARTNER_ID, orgId: ORG_ID, mailboxAddress: 'help@client.example',
      displayName: 'Support', createdBy: USER_ID,
    });
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID, action: 'ticket_mailbox.gmail_connected',
      resourceId: GMAIL_CONN_ID, resourceName: 'help@client.example',
      details: { provider: 'gmail' },
    }));
  });

  it.each([
    ['org_not_in_partner', 404],
    ['no_google_connection', 400],
    ['mailbox_unreadable', 422],
  ] as const)('maps service failure %s to HTTP %d and does not audit', async (code, status) => {
    mocks.createGmailConnection.mockResolvedValue({ ok: false, code, error: `err:${code}` });
    const response = await postGmail(app);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: `err:${code}` });
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });
});

describe('PATCH /connections/:id/trusted-arc-sealers (#10862)', () => {
  let app: Hono;
  const M365_ID = '33333333-3333-4333-8333-333333333333';

  const patch = (target: Hono, body: unknown, id = M365_ID) =>
    target.request(`/connections/${id}/trusted-arc-sealers`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = adminAuth();
    mocks.updateTrustedArcSealers.mockResolvedValue({ id: M365_ID, mailboxAddress: 'help@client.example' });
    app = new Hono();
    app.route('/', mailboxRoutes);
  });

  it('denies unauthenticated, read-only and non-MFA callers before the service', async () => {
    authRef.current = null;
    expect((await patch(app, { sealers: ['gateway.example'] })).status).toBe(401);
    authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
    expect((await patch(app, { sealers: ['gateway.example'] })).status).toBe(403);
    authRef.current = adminAuth({ mfa: false });
    expect((await patch(app, { sealers: ['gateway.example'] })).status).toBe(403);
    expect(mocks.updateTrustedArcSealers).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)('denies partner orgAccess=%s before the service or audit', async (orgAccess) => {
    authRef.current = adminAuth({ partnerOrgAccess: orgAccess });
    expect((await patch(app, { sealers: ['gateway.example'] })).status).toBe(403);
    expect(mocks.updateTrustedArcSealers).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('saves the list, audits once and returns it', async () => {
    const response = await patch(app, { sealers: ['gateway.example', 'mx.gateway.example'] });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, trustedArcSealers: ['gateway.example', 'mx.gateway.example'] });
    expect(mocks.updateTrustedArcSealers).toHaveBeenCalledWith(M365_ID, PARTNER_ID, ['gateway.example', 'mx.gateway.example']);
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit.mock.calls[0]![1]).toMatchObject({
      action: 'ticket_mailbox.trusted_arc_sealers_updated',
      details: { provider: 'm365', sealers: ['gateway.example', 'mx.gateway.example'] },
    });
  });

  it('accepts an empty list, which turns it off', async () => {
    expect((await patch(app, { sealers: [] })).status).toBe(200);
    expect(mocks.updateTrustedArcSealers).toHaveBeenCalledWith(M365_ID, PARTNER_ID, []);
  });

  it.each([
    ['uppercase', ['Gateway.Example']],
    ['single label', ['localhost']],
    ['a public suffix alone', ['co.uk']],
    ['a wildcard', ['*.gateway.example']],
    ['an email address', ['a@gateway.example']],
    ['a trailing dot', ['gateway.example.']],
    ['a leading hyphen', ['-gateway.example']],
    ['surrounding space', [' gateway.example']],
    ['an IP address', ['192.0.2.1']],
    ['a too-long name', [`${'a'.repeat(250)}.example`]],
    ['a duplicate', ['gateway.example', 'gateway.example']],
    ['too many entries', Array.from({ length: 11 }, (_, i) => `g${i}.example`)],
    ["Exchange's own sealing domain", ['microsoft.com']],
    ["a mail provider's shared sealing domain", ['google.com']],
    ['a host under a shared provider domain', ['arc.outlook.com']],
  ])('rejects %s before the service', async (_label, sealers) => {
    expect((await patch(app, { sealers })).status).toBe(400);
    expect(mocks.updateTrustedArcSealers).not.toHaveBeenCalled();
  });

  it('rejects an unknown field, a missing or non-array list, and a non-uuid id', async () => {
    expect((await patch(app, { sealers: [], extra: 1 })).status).toBe(400);
    expect((await patch(app, {})).status).toBe(400);
    expect((await patch(app, { sealers: 'gateway.example' })).status).toBe(400);
    expect((await patch(app, { sealers: [] }, 'not-a-uuid')).status).toBe(400);
    expect(mocks.updateTrustedArcSealers).not.toHaveBeenCalled();
  });

  it('denies organization scope before the service or audit', async () => {
    authRef.current = adminAuth({ scope: 'organization', partnerId: null, partnerOrgAccess: null });
    expect((await patch(app, { sealers: [] })).status).toBe(403);
    expect(mocks.updateTrustedArcSealers).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('404s when no matching Microsoft 365 connection exists and writes no audit', async () => {
    mocks.updateTrustedArcSealers.mockResolvedValue(null);
    expect((await patch(app, { sealers: [] })).status).toBe(404);
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });
});

describe('PATCH /connections/:id/gmail-handling (per-mailbox mark handled, #7949)', () => {
  let app: Hono;

  const patch = (target: Hono, body: unknown, id = GMAIL_CONN_ID) =>
    target.request(`/connections/${id}/gmail-handling`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = adminAuth();
    mocks.updateGmailHandling.mockResolvedValue({ id: GMAIL_CONN_ID, mailboxAddress: 'help@client.example', orgId: ORG_ID });
    app = new Hono();
    app.route('/', mailboxRoutes);
  });

  it('denies unauthenticated, read-only and non-MFA callers before the service', async () => {
    authRef.current = null;
    expect((await patch(app, { label: 'Breeze', archive: true })).status).toBe(401);
    authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
    expect((await patch(app, { label: 'Breeze', archive: true })).status).toBe(403);
    authRef.current = adminAuth({ mfa: false });
    expect((await patch(app, { label: 'Breeze', archive: true })).status).toBe(403);
    expect(mocks.updateGmailHandling).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)('denies partner orgAccess=%s before the service or audit', async (orgAccess) => {
    authRef.current = adminAuth({ partnerOrgAccess: orgAccess });
    const response = await patch(app, { label: 'Breeze', archive: true });
    expect(response.status).toBe(403);
    expect(mocks.updateGmailHandling).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('sets a trimmed label and the archive flag, and audits once', async () => {
    const response = await patch(app, { label: '  Breeze/Ticketed ', archive: false });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true, gmailHandling: { label: 'Breeze/Ticketed', archive: false, error: null, errorAt: null },
    });
    expect(mocks.updateGmailHandling).toHaveBeenCalledWith(GMAIL_CONN_ID, PARTNER_ID, { label: 'Breeze/Ticketed', archive: false });
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID, action: 'ticket_mailbox.gmail_handling_updated', resourceId: GMAIL_CONN_ID,
      details: { provider: 'gmail', enabled: true, archive: false },
    }));
  });

  it.each([null, '', '   '])('turns it off for label %j', async (label) => {
    expect((await patch(app, { label, archive: true })).status).toBe(200);
    expect(mocks.updateGmailHandling).toHaveBeenCalledWith(GMAIL_CONN_ID, PARTNER_ID, { label: null, archive: true });
  });

  it.each(['INBOX', 'trash', 'CATEGORY_SOCIAL', 'x'.repeat(101)])('refuses unusable label %s with 400 before the service', async (label) => {
    const response = await patch(app, { label, archive: true });
    expect(response.status).toBe(400);
    expect(mocks.updateGmailHandling).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('rejects a malformed body and unknown fields', async () => {
    expect((await patch(app, { label: 'Breeze' })).status).toBe(400);
    expect((await patch(app, { label: 'Breeze', archive: 'yes' })).status).toBe(400);
    expect((await patch(app, { label: 'Breeze', archive: true, gmailHandledError: null })).status).toBe(400);
    expect((await patch(app, { label: 'Breeze', archive: true }, 'not-a-uuid')).status).toBe(400);
    expect(mocks.updateGmailHandling).not.toHaveBeenCalled();
  });

  it('returns 404 and does not audit when no live Gmail row of this partner matched', async () => {
    mocks.updateGmailHandling.mockResolvedValue(null);
    const response = await patch(app, { label: 'Breeze', archive: true });
    expect(response.status).toBe(404);
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });
});

describe('POST /connections/:id/imap/rebaseline (#10952)', () => {
  let app: Hono;

  const rebaseline = (target: Hono) =>
    target.request(`/connections/${CONNECTION_ID}/imap/rebaseline`, { method: 'POST' });

  function pausedConnection(overrides: Record<string, unknown> = {}) {
    return connection({
      tenantId: null,
      status: 'rebaseline_required',
      lastError: "folder UIDVALIDITY changed from 123 to 456; the folder's UIDs were recycled",
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = adminAuth();
    mocks.getMailboxConnection.mockResolvedValue(pausedConnection());
    mocks.rebaselineImapCursor.mockResolvedValue(true);
    app = new Hono();
    app.route('/', mailboxRoutes);
  });

  it('denies callers missing mailbox admin', async () => {
    authRef.current = adminAuth({ permissions: new Set(['ticket_mailbox:read']) });
    expect((await rebaseline(app)).status).toBe(403);
    expect(mocks.getMailboxConnection).not.toHaveBeenCalled();
  });

  it('denies callers missing MFA', async () => {
    authRef.current = adminAuth({ mfa: false });
    expect((await rebaseline(app)).status).toBe(403);
    expect(mocks.getMailboxConnection).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)('denies partner orgAccess=%s before service or audit calls', async (orgAccess) => {
    authRef.current = adminAuth({ partnerOrgAccess: orgAccess });
    const response = await rebaseline(app);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED });
    expect(mocks.getMailboxConnection).not.toHaveBeenCalled();
  });

  it('allows system scope with a server-derived partner', async () => {
    authRef.current = adminAuth({ scope: 'system', partnerId: PARTNER_ID, partnerOrgAccess: null });
    expect((await rebaseline(app)).status).toBe(200);
  });

  it('clears the cursor, returns connected, and audits exactly once', async () => {
    const response = await rebaseline(app);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, status: 'connected' });
    expect(mocks.rebaselineImapCursor).toHaveBeenCalledWith({
      id: CONNECTION_ID, partnerId: PARTNER_ID, consentAttemptId: ATTEMPT_ID,
    });
    expect(mocks.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: null, action: 'ticket_mailbox.imap_rebaselined',
      resourceType: 'ticket_mailbox_connection', resourceId: CONNECTION_ID,
      resourceName: 'support@example.com',
      details: { partnerId: PARTNER_ID, connectionId: CONNECTION_ID, mailboxAddress: 'support@example.com', outcome: 'rebaselined' },
    }));
  });

  it('rejects a malformed connection id', async () => {
    const response = await app.request('/connections/not-a-uuid/imap/rebaseline', { method: 'POST' });
    expect(response.status).toBe(400);
    expect(mocks.getMailboxConnection).not.toHaveBeenCalled();
  });

  it('returns 404 and does not audit when no live connection of this partner matched', async () => {
    mocks.getMailboxConnection.mockResolvedValue(null);
    const response = await rebaseline(app);
    expect(response.status).toBe(404);
    expect(mocks.rebaselineImapCursor).not.toHaveBeenCalled();
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it.each(['connected', 'pending_consent', 'error', 'reauth_required', 'disabled'] as const)(
    'returns 409 for a %s row without re-baselining', async (status) => {
      mocks.getMailboxConnection.mockResolvedValue(connection({ status }));
      const response = await rebaseline(app);
      expect(response.status).toBe(409);
      expect(mocks.rebaselineImapCursor).not.toHaveBeenCalled();
      expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
    },
  );

  it('returns 409 when the row changed under the re-baseline and does not audit', async () => {
    mocks.rebaselineImapCursor.mockResolvedValue(false);
    const response = await rebaseline(app);
    expect(response.status).toBe(409);
    expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
  });
});
