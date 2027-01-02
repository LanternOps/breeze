import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { tunnelRoutes, vncExchangeRoutes, vncViewerRoutes } from './tunnels';
import { __resetTunnelOriginConfigForTests } from '../config/tunnelOrigin';
import { isTunnelOriginEnabledForOrg } from '../services/tunnelOriginOptIn';
import { getTrustedClientIp } from '../services/clientIp';

// --- UUID constants ---
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG_ID    = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_ID   = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu';
const SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PARTNER_ID = 'pppppppp-pppp-4ppp-8ppp-pppppppppppp';
const DEVICE_SITE_ID = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6';

const { rateLimiterMock } = vi.hoisted(() => ({
  rateLimiterMock: vi.fn(async () => ({
    allowed: true,
    remaining: 19,
    resetAt: new Date(Date.now() + 60_000),
  })),
}));

const { cancelPendingMock } = vi.hoisted(() => ({ cancelPendingMock: vi.fn(() => 0) }));
vi.mock('../services/tunnelOriginOptIn', () => ({
  isTunnelOriginEnabledForOrg: vi.fn(async () => true),
}));

vi.mock('../services/agentCommandAwait', () => ({
  sendCommandToAgentAwaitResult: vi.fn(),
  cancelPendingAgentCommandsByPrefix: cancelPendingMock,
}));

const { authorizeContinuationMock } = vi.hoisted(() => ({
  authorizeContinuationMock: vi.fn(async (): Promise<any> => ({ ok: true, context: { agentId: 'agent-of-the-session' } })),
}));

vi.mock('../services/remoteWsAuthorization', () => ({
  authorizeRemoteSessionContinuation: authorizeContinuationMock,
}));

const { evaluateCapability, partnerIdForDevice, partnerTrustMode, unresolvedPartnerDecision } = vi.hoisted(() => ({
  evaluateCapability: vi.fn(async (): Promise<any> => ({ allow: true })),
  partnerIdForDevice: vi.fn((): Promise<string | null> => Promise.resolve('pppppppp-pppp-4ppp-8ppp-pppppppppppp')),
  partnerTrustMode: vi.fn(() => 'off'),
  unresolvedPartnerDecision: vi.fn(async (): Promise<any> => ({ allow: true })),
}));

// --- DB mock ---
const { afterCommitWork } = vi.hoisted(() => ({ afterCommitWork: [] as Array<() => unknown> }));

vi.mock('../db', () => {
  const mockDb: Record<string, any> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  // `transaction` hands the callback a DISTINCT `tx` whose insert delegates to
  // the same mocked queue — so tests can assert the savepointed write went
  // through `tx` (a write through the ambient `db` inside the callback would
  // defeat the savepoint in production).
  const mockTx = {
    insert: vi.fn((...args: unknown[]) => mockDb.insert(...args)),
    select: vi.fn((...args: unknown[]) => mockDb.select(...args)),
  };
  mockDb.transaction = vi.fn(async (fn: (tx: any) => any) => fn(mockTx));
  mockDb.__tx = mockTx;
  return {
    db: mockDb,
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
    // runTerminalWrite (#11839) opens a savepoint only when a context is held.
    withDbTransactionIfHeld: vi.fn(async (fn: () => any) => fn()),
    // Work deferred until the request transaction commits; tests run it.
    runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => {
      afterCommitWork.push(work);
    }),
  };
});

vi.mock('../db/schema', () => ({
  tunnelSessions: {},
  tunnelAllowlists: {
    orgId: 'tunnelAllowlists.orgId',
    siteId: 'tunnelAllowlists.siteId',
    createdAt: 'tunnelAllowlists.createdAt',
    direction: 'tunnelAllowlists.direction',
    pattern: 'tunnelAllowlists.pattern',
  },
  devices: {},
  users: {},
  remoteSessions: {},
  sites: { id: 'sites.id', orgId: 'sites.orgId' },
  auditLogs: {},
  discoveredAssets: { id: 'discoveredAssets.id', orgId: 'discoveredAssets.orgId' },
}));

// --- Sentry (audit-write failures escalate here) ---
vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

// --- Auth middleware ---
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    // Partner-scope callers (MSP users with an org selected in the picker) send
    // their org via the `?orgId=` query param, NOT a JWT org claim. Tests opt
    // into that shape with `x-test-scope: partner` + `x-test-accessible-orgs`
    // (comma-separated), mirroring how the web client scopes API calls.
    const testScope = c.req.header('x-test-scope');
    if (testScope === 'partner') {
      const accessibleOrgIds = (c.req.header('x-test-accessible-orgs') || '')
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean);
      c.set('auth', {
        scope: 'partner',
        partnerId: PARTNER_ID,
        orgId: null,
        accessibleOrgIds,
        user: { id: USER_ID, email: 'test@example.com' },
        token: { sub: USER_ID, type: 'access', aep: 4, mep: 2 },
        canAccessOrg: (id: string) => accessibleOrgIds.includes(id),
      });
    } else {
      c.set('auth', {
        scope: 'organization',
        partnerId: null,
        orgId: ORG_ID,
        accessibleOrgIds: [ORG_ID],
        user: { id: USER_ID, email: 'test@example.com' },
        token: { sub: USER_ID, type: 'access', aep: 4, mep: 2 },
        canAccessOrg: (id: string) => id === ORG_ID,
      });
    }
    // NOTE: authMiddleware does NOT populate `permissions` in production — only
    // requirePermission does. Keep it out here so a route relying on permissions
    // for site-scoping but lacking a permission gate fails its tests (not masks).
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    // Mirror prod: requirePermission is the gate that populates `permissions`.
    // A caller lacking the required grant is rejected with 403. Tests opt into
    // that via `x-deny-permission: <resource>:<action>` (e.g. devices:execute).
    const denied = c.req.header('x-deny-permission');
    if (denied && denied === `${resource}:${action}`) {
      return c.json({ error: 'Insufficient permissions' }, 403);
    }
    const restrict = c.req.header('x-restrict-site');
    c.set('permissions', restrict ? {
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: null,
      orgId: ORG_ID,
      roleId: 'role-1',
      scope: 'organization',
      allowedSiteIds: restrict === '__empty__' ? [] : [restrict],
    } : undefined);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => (
    c.req.header('x-test-mfa') === 'false'
      ? c.json({ error: 'MFA verification required' }, 403)
      : next()
  )),
}));

// --- Agent WS helpers ---
vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true),
}));

const { dispatchMock } = vi.hoisted(() => ({ dispatchMock: vi.fn(async (): Promise<{ status: string; via?: string }> => ({ status: 'sent', via: 'relay' })) }));
vi.mock('../services/agentRouting', () => ({ dispatch: dispatchMock }));

vi.mock('./tunnelRelayState', () => ({
  releaseTunnelRelayState: vi.fn(() => true),
  trackOpeningTunnel: vi.fn(),
}));

// --- Remote access policy ---
const { resolveDesktopSessionPolicyMock } = vi.hoisted(() => ({
  resolveDesktopSessionPolicyMock: vi.fn(async (_deviceId: string): Promise<any> => ({
    clipboard: { hostToViewer: true, viewerToHost: true },
    idleTimeoutMinutes: 30,
    maxSessionDurationHours: 8,
  })),
}));
vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
  resolveDesktopSessionPolicy: resolveDesktopSessionPolicyMock,
}));

// --- VNC consent gate (default: the device's prompt policy allows VNC) ---
const { checkVncConsentGate } = vi.hoisted(() => ({
  checkVncConsentGate: vi.fn(async (): Promise<unknown> => ({ ok: true })),
}));
vi.mock('./remote/vncConsentGate', () => ({ checkVncConsentGate }));

// --- Remote session auth ---
vi.mock('../services/remoteSessionAuth', () => ({
  createWsTicket: vi.fn(async () => ({ ticket: 'ws-ticket-abc', expiresInSeconds: 60 })),
  createLegacyViewerCompatibilityWsTicket: vi.fn(async () => ({ ticket: 'legacy-ticket', expiresInSeconds: 60 })),
  createVncConnectCode: vi.fn(async () => ({ code: 'test-connect-code-32bytes', expiresInSeconds: 60 })),
  consumeVncConnectCode: vi.fn(),
  getViewerAccessTokenExpirySeconds: vi.fn(() => 900),
  HTTP_TICKET_TTL_MS: 300_000,
}));

// --- JWT service ---
vi.mock('../services/jwt', () => ({
  createViewerAccessToken: vi.fn(async () => 'mock-viewer-access-token'),
  createViewerDescendantAccessToken: vi.fn(async () => 'mock-viewer-descendant-token'),
  verifyViewerAccessToken: vi.fn(async () => null),
}));

// --- Redis (used by requireViewerToken session-revoke check) ---
const { redisSetMock } = vi.hoisted(() => ({ redisSetMock: vi.fn(async () => 'OK') }));
vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({
    set: redisSetMock,
    get: vi.fn(async () => null),
  })),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: rateLimiterMock,
}));

vi.mock('../config/partnerTrustMode', () => ({ partnerTrustMode }));
vi.mock('../services/partnerTrust', () => ({
  evaluateCapability,
  partnerIdForDevice,
  unresolvedPartnerDecision,
  trustDenyBody: (d: Record<string, unknown>, reviewRequested: boolean) => ({
    error: d.code,
    capability: d.capability,
    reason: d.reason,
    reviewRequested,
    meetingUrl: null,
  }),
}));

// Partial mock: only the IP SOURCE is stubbed. rateLimitIpKey (the IPv6 /64
// bucket folding used to build limiter keys) is kept REAL so the test exercises
// the same key the production path produces.
vi.mock('../services/clientIp', async (importOriginal) => ({
  rateLimitIpKey: (await importOriginal<typeof import('../services/clientIp')>()).rateLimitIpKey,
  getTrustedClientIp: vi.fn(() => '127.0.0.1'),
}));

// --- Viewer token revocation ---
vi.mock('../services/viewerTokenRevocation', () => ({
  isViewerJtiRevoked: vi.fn(async () => false),
  isViewerSessionRevoked: vi.fn(async () => false),
  revokeViewerJti: vi.fn(async () => undefined),
  revokeViewerSession: vi.fn(async () => undefined),
}));

import { db, withSystemDbAccessContext } from '../db';
import { isAgentConnected, sendCommandToAgent } from './agentWs';
import { metricsRegistry } from '../services/metricsRegistry';
import { releaseTunnelRelayState, trackOpeningTunnel } from './tunnelRelayState';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { checkRemoteAccess } from '../services/remoteAccessPolicy';
import { createWsTicket, createVncConnectCode, consumeVncConnectCode } from '../services/remoteSessionAuth';
import {
  createViewerAccessToken,
  createViewerDescendantAccessToken,
  verifyViewerAccessToken,
} from '../services/jwt';
import { captureException } from '../services/sentry';
import { isViewerJtiRevoked, isViewerSessionRevoked } from '../services/viewerTokenRevocation';

// Reusable device fixture (online, agent connected)
const onlineDevice = {
  id: DEVICE_ID,
  orgId: ORG_ID,
  siteId: DEVICE_SITE_ID,
  agentId: 'agent-abc',
  status: 'online',
};

// Reusable session fixture (what the DB insert returns)
const sessionRecord = {
  id: SESSION_ID,
  deviceId: DEVICE_ID,
  userId: USER_ID,
  orgId: ORG_ID,
  type: 'vnc',
  status: 'pending',
  targetHost: '127.0.0.1',
  targetPort: 5900,
  sourceIp: '127.0.0.1',
  createdAt: new Date(),
  updatedAt: new Date(),
  endedAt: null,
  errorMessage: null,
  lastActivityAt: null,
};

/**
 * makeSelectChain — resolves `rows` for both:
 *   db.select().from(t).where(cond).limit(n)  → device lookup
 *   db.select().from(t).where(cond)            → allowlist queries (awaited directly)
 */
function makeSelectChain(rows: any[]) {
  const whereResult = Object.assign(Promise.resolve(rows), {
    limit: vi.fn().mockResolvedValue(rows),
    orderBy: vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue(rows),
    }),
  });
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue(whereResult),
    }),
  };
}

function makeJoinedSelectChain(rows: any[]) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  };
}

function makeInsertChain(rows: any[]) {
  return {
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(rows),
    }),
  };
}

// Audit inserts call `db.insert(auditLogs).values({...})` and await the result
// directly (no `.returning()`). This chain supports BOTH that and the
// `.values().returning()` shape used for the primary row insert, so a single
// mock can stand in for every db.insert call a handler makes.
function makeAuditAwareInsertChain(returningRows: any[]) {
  const values = vi.fn().mockImplementation(() => {
    const p: any = Promise.resolve(undefined);
    p.returning = vi.fn().mockResolvedValue(returningRows);
    return p;
  });
  return { values };
}

// Pull the audit-row payload out of the db.insert(...).values(...) calls.
// Returns every values() arg whose object carries an `action` field.
function auditCalls(insertMock: any): any[] {
  const calls: any[] = [];
  const seen = new Set<any>();
  for (const result of insertMock.mock.results) {
    const chain = result.value;
    if (!chain?.values?.mock || seen.has(chain)) continue;
    seen.add(chain);
    for (const call of chain.values.mock.calls) {
      const arg = call[0];
      if (arg && typeof arg === 'object' && 'action' in arg) calls.push(arg);
    }
  }
  return calls;
}

describe('POST /tunnels (VNC)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);

    // Default select: device lookup returns onlineDevice, allowlist returns []
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)  // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any);              // source-IP allowlist (no rules = allowed)

    // Insert returns the session record
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([sessionRecord]) as any);
  });

  it('rejects tunnel creation when the caller lacks REMOTE_ACCESS', async () => {
    const response = await app.request('/tunnels', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-deny-permission': 'remote:access',
      },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(response.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('does not include vncPassword in the 201 response body (ARD auth is used at the client)', async () => {
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).not.toHaveProperty('vncPassword');
  });

  it('does not include vncPassword in the tunnel_open command payload sent to the agent', async () => {
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);

    // Verify the command dispatched to the agent has no vncPassword
    expect(sendCommandToAgent).toHaveBeenCalledOnce();
    const [, command] = vi.mocked(sendCommandToAgent).mock.calls[0]!;
    expect(command.payload).not.toHaveProperty('vncPassword');
  });

  it('records the sign-in of the access token on the tunnel', async () => {
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });
    expect(res.status).toBe(201);
    const inserted = vi.mocked(db.insert).mock.results
      .flatMap((result) => (result.value as any)?.values?.mock?.calls ?? []).map((args: any[]) => args[0]);
    expect(inserted).toContainEqual(expect.objectContaining({
      deviceId: DEVICE_ID, type: 'vnc', authEpochSnapshot: 4, mfaEpochSnapshot: 2,
    }));
  });

  it('returns session fields in the 201 response body', async () => {
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toHaveProperty('id', SESSION_ID);
    expect(body).toHaveProperty('type', 'vnc');
    expect(body).toHaveProperty('status', 'pending');
  });

  it('refuses a device parked in a holding org with 403 before inserting or sending anything', async () => {
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as any);
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: expect.stringMatching(/waiting to be assigned/),
      code: 'DEVICE_PENDING_ASSIGNMENT',
    }));
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('maps partner-trust denial to a 403 without inserting a tunnel session', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'restricted',
    });

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'TRUST_RESTRICTED' }));
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ─── POST /tunnels — legacy tunnel_open dispatch skipped for proxy (#3199) ───
// The raw TCP socket tunnel_open opens is unused on the HTTP-proxy path and
// its 5-min agent-side idle reap was one of two independent mechanisms that
// killed proxy sessions early — skipping the dispatch removes that reaper.

describe('POST /tunnels — tunnel_open agent dispatch', () => {
  let app: Hono;
  const destAllowlistRule = {
    id: 'r2r2r2r2-r2r2-4r2r-8r2r-r2r2r2r2r2r2',
    orgId: ORG_ID,
    direction: 'destination',
    enabled: true,
    pattern: '10.0.0.0/8:*',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('does NOT dispatch tunnel_open for a proxy tunnel', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)       // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any)                   // source-IP allowlist
      .mockReturnValueOnce(makeSelectChain([destAllowlistRule]) as any); // destination allowlist
    vi.mocked(db.insert).mockReturnValue(
      makeInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }]) as any
    );

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }),
    });

    expect(res.status).toBe(201);
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('does not authorize a target from another site\'s rule', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([{
        ...destAllowlistRule,
        siteId: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
      }]) as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('does not apply another site\'s source restriction to this bridge', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{
        direction: 'source',
        enabled: true,
        pattern: '198.51.100.0/24',
        siteId: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
      }]) as any)
      .mockReturnValueOnce(makeSelectChain([{ ...destAllowlistRule, siteId: null }]) as any);
    vi.mocked(db.insert).mockReturnValue(
      makeInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }]) as any
    );

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }),
    });

    expect(res.status).toBe(201);
  });

  it('still dispatches tunnel_open for a vnc tunnel', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)  // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any);             // source-IP allowlist
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([sessionRecord]) as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    expect(sendCommandToAgent).toHaveBeenCalledOnce();
  });
});

// ─── POST /tunnels/proxy-connect — idempotent "Connect" (#3199, spec Architecture C) ──
// Folds "Enable Proxy Access" + "Connect" into one op: ensure a single-port
// destination allowlist rule for the discovered asset's port (insert-if-absent
// against the Task-1 unique index), then create the proxy tunnel session.

describe('POST /tunnels/proxy-connect', () => {
  let app: Hono;
  const ASSET_ID = 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5';
  const PROXY_SITE_ID = DEVICE_SITE_ID;
  const RULE_ID = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';

  const assetRow = {
    id: ASSET_ID,
    orgId: ORG_ID,
    siteId: PROXY_SITE_ID,
    ipAddress: '10.0.5.20',
  };

  const requestBody = {
    deviceId: DEVICE_ID,
    discoveredAssetId: ASSET_ID,
    port: 8080,
    scheme: 'http' as const,
    skipTlsVerify: false,
  };

  const newRule = {
    id: RULE_ID,
    orgId: ORG_ID,
    siteId: PROXY_SITE_ID,
    direction: 'destination',
    pattern: '10.0.5.20/32:8080',
    enabled: true,
    source: 'discovery',
    discoveredAssetId: ASSET_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const proxySessionRow = {
    id: 'session-proxy-0001',
    deviceId: DEVICE_ID,
    userId: USER_ID,
    orgId: ORG_ID,
    type: 'proxy',
    status: 'pending',
    targetHost: '10.0.5.20',
    targetPort: 8080,
    scheme: 'http',
    skipTlsVerify: false,
    sourceIp: '127.0.0.1',
    createdAt: new Date(),
  };

  const uniqueViolationError = {
    cause: Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint_name: 'tunnel_allowlists_org_direction_pattern_site_idx',
    }),
  };

  const rejectingInsertChain = () => ({
    values: vi.fn().mockReturnValue({ returning: vi.fn().mockRejectedValue(uniqueViolationError) }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  // #5213 — discovered_assets.ip_address is nullable now (manual website /
  // DNS-only assets). `String(null)` is the literal "null", which would sail
  // past isTargetBlocked and reach the agent as a garbage tunnel target.
  it('refuses to open a proxy tunnel to an asset with no IP', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ ...assetRow, ipAddress: null }]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/no IP address/i);
    // No allowlist rule and no session may be written for an unreachable target.
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('creates exactly one allowlist rule across two identical calls (idempotency); the rule has a single-port pattern + correct siteId/discoveredAssetId', async () => {
    vi.mocked(db.select)
      // --- Call 1: no existing rule, gets created ---
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)   // device lookup
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)       // discovered asset lookup
      .mockReturnValueOnce(makeSelectChain([]) as any)               // source-ip allowlist (none = allowed)
      .mockReturnValueOnce(makeSelectChain([]) as any)               // pre-check: no rule yet
      // --- Call 2: pre-check finds the rule, no insert attempted ---
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([newRule]) as any);       // pre-check: existing rule

    vi.mocked(db.insert)
      // --- Call 1 ---
      .mockReturnValueOnce(makeInsertChain([newRule]) as any)             // allowlist insert succeeds
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any)          // audit: allowlist.create
      .mockReturnValueOnce(makeInsertChain([proxySessionRow]) as any)     // session insert
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any)          // audit: tunnel.open
      // --- Call 2 ---
      .mockReturnValueOnce(makeInsertChain([{ ...proxySessionRow, id: 'session-proxy-0002' }]) as any) // session insert
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any);         // audit: tunnel.open

    const res1 = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    expect(res1.status).toBe(201);
    const body1 = await res1.json();
    expect(body1.tunnel).toBeDefined();
    expect(body1).not.toHaveProperty('ticket');

    const res2 = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    expect(res2.status).toBe(201);
    const body2 = await res2.json();
    expect(body2.tunnel).toBeDefined();
    expect(body2).not.toHaveProperty('ticket');

    // Only ONE allowlist row was ever actually created — call 2 hit the
    // unique index and re-selected instead of inserting a duplicate.
    const allowlistCreateAudits = auditCalls(db.insert as any).filter(
      (a) => a.action === 'tunnel.allowlist.create'
    );
    expect(allowlistCreateAudits).toHaveLength(1);
    expect(allowlistCreateAudits[0]).toMatchObject({
      details: {
        pattern: '10.0.5.20/32:8080', // single port, not a range
        siteId: PROXY_SITE_ID,
        discoveredAssetId: ASSET_ID,
      },
    });

    // Both calls still mint a tunnel session (two distinct tunnel.open audits).
    const tunnelOpenAudits = auditCalls(db.insert as any).filter((a) => a.action === 'tunnel.open');
    expect(tunnelOpenAudits).toHaveLength(2);
  });

  it('returns 403 PROXY_TARGET_DISABLED — and never re-enables the rule — when the matching rule exists but is disabled', async () => {
    const disabledRule = { ...newRule, enabled: false };

    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)   // device lookup
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)       // discovered asset lookup
      .mockReturnValueOnce(makeSelectChain([]) as any)               // source-ip allowlist
      .mockReturnValueOnce(makeSelectChain([disabledRule]) as any);  // pre-check finds the (disabled) rule

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('PROXY_TARGET_DISABLED');

    // Never silently re-enabled, and no tunnel session created for a
    // disabled target.
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled(); // the pre-check found it; nothing to insert
  });

  // Concurrent first-Connect race: the pre-check misses, the savepointed insert
  // loses to the other writer (23505), and the winner's row is re-selected.
  // The savepoint keeps the request transaction usable for that re-select and
  // the session insert that follows (prod 2026-09-15: without it, 25P02 → 500).
  it('re-selects the winner\'s rule when the savepointed insert loses a concurrent race', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)               // source-ip allowlist
      .mockReturnValueOnce(makeSelectChain([]) as any)               // pre-check: nothing yet
      .mockReturnValueOnce(makeSelectChain([newRule]) as any);       // re-select the winner's row

    vi.mocked(db.insert)
      .mockReturnValueOnce(rejectingInsertChain() as any)                 // allowlist insert loses (23505)
      .mockReturnValueOnce(makeInsertChain([proxySessionRow]) as any)     // session insert
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any);         // audit: tunnel.open

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(201);
    expect((await res.json()).tunnel).toBeDefined();
    // The losing insert ran inside a nested transaction (savepoint) and went
    // through `tx`, not the ambient `db` proxy.
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect((db as any).__tx.insert).toHaveBeenCalledTimes(1);
    // No allowlist.create audit — this caller did not create the rule.
    expect(auditCalls(db.insert as any).filter((a) => a.action === 'tunnel.allowlist.create')).toHaveLength(0);
  });

  it('returns {tunnel} only — no ticket — on a successful connect', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);              // pre-check: no rule yet

    const sessionInsert = makeInsertChain([proxySessionRow]);
    vi.mocked(db.insert)
      .mockReturnValueOnce(makeInsertChain([newRule]) as any)
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any)
      .mockReturnValueOnce(sessionInsert as any)
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(201);
    // The row records the sign-in of the access token.
    expect(sessionInsert.values).toHaveBeenCalledWith(expect.objectContaining({ authEpochSnapshot: 4, mfaEpochSnapshot: 2 }));
    const body = await res.json();
    expect(body).toHaveProperty('tunnel');
    expect(body.tunnel).toMatchObject({ type: 'proxy', targetHost: '10.0.5.20', targetPort: 8080 });
    expect(body).not.toHaveProperty('ticket');
  });

  it('refuses a device parked in a holding org with 403 before resolving the asset or creating anything', async () => {
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as any);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);
    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
    expect(checkRemoteAccess).toHaveBeenCalledWith(DEVICE_ID, 'proxy');
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('maps partner-trust denial to a 403 without creating a tunnel session (allowlist rule still created)', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'restricted',
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([assetRow]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);              // pre-check: no rule yet

    vi.mocked(db.insert)
      .mockReturnValueOnce(makeInsertChain([newRule]) as any)
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'TRUST_RESTRICTED' }));
    // Only the allowlist-create insert + its audit row happened — no session insert.
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  it('rejects a discovered asset outside the caller site ceiling', async () => {
    const hiddenSiteId = 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6';
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ ...assetRow, siteId: hiddenSiteId }]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-restrict-site': DEVICE_SITE_ID,
      },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects an asset at a different site than the bridge device', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ ...assetRow, siteId: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6' }]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ─── Malformed params/query ───────────────────────────────────────────────────

describe('Malformed UUID params and query strings', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('returns 400 on GET /:id with malformed UUID', async () => {
    const res = await app.request('/tunnels/not-a-uuid', { method: 'GET' });
    expect(res.status).toBe(400);
  });

  it('returns 400 on DELETE /:id with malformed UUID', async () => {
    const res = await app.request('/tunnels/invalid-id-format', { method: 'DELETE' });
    expect(res.status).toBe(400);
  });

  it('returns 400 on POST /:id/ws-ticket with malformed UUID', async () => {
    const res = await app.request('/tunnels/bad-uuid/ws-ticket', { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('returns 400 on POST /:id/connect-code with malformed UUID', async () => {
    const res = await app.request('/tunnels/bad-uuid/connect-code', { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('returns 400 on PUT /allowlist/:id with malformed UUID', async () => {
    const res = await app.request('/tunnels/allowlist/not-uuid', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pattern: '10.0.0.0/8:*' }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 on DELETE /allowlist/:id with malformed UUID', async () => {
    const res = await app.request('/tunnels/allowlist/malformed', { method: 'DELETE' });
    expect(res.status).toBe(400);
  });

  it('returns 400 on GET /allowlist with malformed siteId query', async () => {
    const res = await app.request('/tunnels/allowlist?siteId=not-a-uuid', { method: 'GET' });
    expect(res.status).toBe(400);
  });

  it('accepts GET /allowlist without siteId query', async () => {
    // Create fresh app to reset mocks for this test
    const testApp = new Hono();
    testApp.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValue(makeSelectChain([]) as any);
    const res = await testApp.request('/tunnels/allowlist', { method: 'GET' });
    expect(res.status).toBe(200);
  });

  it('accepts GET /allowlist with valid UUID siteId query', async () => {
    const testApp = new Hono();
    testApp.route('/tunnels', tunnelRoutes);
    const validSiteId = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
    vi.mocked(db.select).mockReturnValue(makeSelectChain([]) as any);
    const res = await testApp.request(`/tunnels/allowlist?siteId=${validSiteId}`, { method: 'GET' });
    expect(res.status).toBe(200);
  });

  it('returns 403 when GET /allowlist filters to a site outside the allowlist', async () => {
    const deniedSiteId = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
    const res = await app.request(`/tunnels/allowlist?siteId=${deniedSiteId}`, {
      method: 'GET',
      headers: { 'x-restrict-site': 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0' },
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });
});

// ─── Site-scope enforcement on tunnel session reads ──────────────────────────

describe('GET /tunnels — site-scope enforcement (partner-scope callers)', () => {
  let app: Hono;
  const SITE_A = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
  const SITE_B = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
  const DEVICE_IN_A = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
  const DEVICE_IN_B = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    // Default no-op lazy-expiry sweep — most tests in this block don't care
    // about it, just that it doesn't throw on the unconfigured mock.
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  // List flow when site-restricted: 1st select resolves org devices (id+siteId),
  // then the lazy-expiry sweep (db.update), then the 2nd select — the joined
  // (already narrowed) sessions list, returned as `{session, siteId}` rows.
  function rigListNarrowing(orgDevices: Array<{ id: string; siteId: string | null }>, rows: Array<{ session: any; siteId: string | null }>) {
    const deviceWhere = vi.fn().mockResolvedValue(orgDevices);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: deviceWhere }),
    } as any);
    const listWhere = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ leftJoin: vi.fn().mockReturnThis(), where: listWhere }),
    } as any);
    return { deviceWhere, listWhere };
  }

  it('narrows the session list to allowed-site devices for a site-restricted caller', async () => {
    const { listWhere } = rigListNarrowing(
      [
        { id: DEVICE_IN_A, siteId: SITE_A },
        { id: DEVICE_IN_B, siteId: SITE_B },
      ],
      [{ session: { ...sessionRecord, deviceId: DEVICE_IN_A }, siteId: SITE_A }]
    );

    const res = await app.request('/tunnels', {
      method: 'GET',
      headers: { 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].deviceId).toBe(DEVICE_IN_A);
    expect(listWhere).toHaveBeenCalledTimes(1);
  });

  it('returns an empty session list when a site-restricted caller has no in-scope devices', async () => {
    const deviceWhere = vi.fn().mockResolvedValue([{ id: DEVICE_IN_B, siteId: SITE_B }]);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: deviceWhere }),
    } as any);

    const res = await app.request('/tunnels', {
      method: 'GET',
      headers: { 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    // Only the org-device narrowing select ran; the sweep + sessions query
    // were both skipped by the early return.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does not narrow the session list for an unrestricted caller', async () => {
    const listWhere = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ session: sessionRecord, siteId: null }]) }),
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ leftJoin: vi.fn().mockReturnThis(), where: listWhere }),
    } as any);

    const res = await app.request('/tunnels', { method: 'GET' });

    expect(res.status).toBe(200);
    expect(await res.json()).toHaveLength(1);
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});

// ─── GET /tunnels — lazy expiry + siteId join + idleSeconds (#3199) ──────────
// With tunnel_open skipped for proxy tunnels, nothing else reaps a stale
// `active` row or an abandoned `pending` row — GET /tunnels sweeps them on
// every read instead. Row-level WHERE filtering is real-Postgres behavior
// that this fully-mocked unit suite cannot execute (no DB available here);
// these tests instead assert the sweep is unconditionally issued with the
// right `.set()` payload and a WHERE clause that structurally covers both
// branches at the correct 10-minute cutoff, then verify the response shape
// (siteId, idleSeconds) against whatever the (mocked) read returns.
describe('GET /tunnels — lazy expiry + siteId + idleSeconds', () => {
  let app: Hono;
  const FIXED_NOW = new Date('2026-08-08T12:00:00.000Z');
  const SITE_ID = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Rigs the update (sweep) mock and the joined-list select mock; returns the
  // update's `.where()` spy so the test can inspect what was swept for.
  function rigSweepAndRead(rows: Array<{ session: any; siteId: string | null }>) {
    const updateWhereSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.update).mockReturnValueOnce({
      set: vi.fn().mockReturnValue({ where: updateWhereSpy }),
    } as any);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      }),
    } as any);
    return updateWhereSpy;
  }

  it('issues the sweep unconditionally, covering both the stale-active and abandoned-pending branches at the 10-minute cutoff', async () => {
    const updateWhereSpy = rigSweepAndRead([{ session: sessionRecord, siteId: null }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    expect(res.status).toBe(200);

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(updateWhereSpy).toHaveBeenCalledTimes(1);
    const rendered = JSON.stringify(updateWhereSpy.mock.calls[0]![0]);
    const expectedCutoff = new Date(FIXED_NOW.getTime() - 10 * 60 * 1000).toISOString();
    // Branch (a): active + stale lastActivityAt.
    expect(rendered).toContain('"active"');
    // Branch (b): pending + stale createdAt + null lastActivityAt.
    expect(rendered).toContain('"pending"');
    // Scoped to proxy rows only (VNC has its own agent-side reaper).
    expect(rendered).toContain('"proxy"');
    // Same 10-minute cutoff feeds both branches.
    expect(rendered).toContain(expectedCutoff);
  });

  it('flips a stale-active proxy row to disconnected in the response (post-sweep read)', async () => {
    const staleLastActivity = new Date(FIXED_NOW.getTime() - 11 * 60 * 1000); // >10min stale
    rigSweepAndRead([{
      session: {
        ...sessionRecord,
        type: 'proxy',
        status: 'disconnected', // what the DB shows after the sweep matched this row
        lastActivityAt: staleLastActivity,
        createdAt: staleLastActivity,
      },
      siteId: SITE_ID,
    }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body[0].status).toBe('disconnected');
  });

  it('flips an abandoned pending proxy row (no lastActivityAt, >10min old) to disconnected in the response', async () => {
    const staleCreatedAt = new Date(FIXED_NOW.getTime() - 15 * 60 * 1000);
    rigSweepAndRead([{
      session: {
        ...sessionRecord,
        type: 'proxy',
        status: 'disconnected',
        lastActivityAt: null,
        createdAt: staleCreatedAt,
      },
      siteId: SITE_ID,
    }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body[0].status).toBe('disconnected');
  });

  it('leaves a fresh active proxy row untouched', async () => {
    const freshLastActivity = new Date(FIXED_NOW.getTime() - 30 * 1000); // 30s ago, well within window
    rigSweepAndRead([{
      session: {
        ...sessionRecord,
        type: 'proxy',
        status: 'active',
        lastActivityAt: freshLastActivity,
      },
      siteId: SITE_ID,
    }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body[0].status).toBe('active');
    expect(body[0].idleSeconds).toBe(30);
  });

  it('joins the bridge device siteId and computes idleSeconds from lastActivityAt when present', async () => {
    const lastActivity = new Date(FIXED_NOW.getTime() - 45 * 1000);
    rigSweepAndRead([{
      session: { ...sessionRecord, lastActivityAt: lastActivity },
      siteId: SITE_ID,
    }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    const body = await res.json();

    expect(body[0].siteId).toBe(SITE_ID);
    expect(body[0].idleSeconds).toBe(45);
  });

  it('falls back to createdAt for idleSeconds when lastActivityAt is null, and reports siteId null when the device has none', async () => {
    const createdAt = new Date(FIXED_NOW.getTime() - 120 * 1000);
    rigSweepAndRead([{
      session: { ...sessionRecord, lastActivityAt: null, createdAt },
      siteId: null,
    }]);

    const res = await app.request('/tunnels', { method: 'GET' });
    const body = await res.json();

    expect(body[0].siteId).toBeNull();
    expect(body[0].idleSeconds).toBe(120);
  });
});

describe('GET /tunnels/:id — site-scope enforcement', () => {
  let app: Hono;
  const SITE_A = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
  const SITE_B = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
  const DEVICE_IN_B = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('returns 403 when a site-restricted caller reads a tunnel whose device is out-of-site', async () => {
    // 1st select: tunnel session (joins userId); 2nd select: device siteId.
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, deviceId: DEVICE_IN_B }]) as any)
      .mockReturnValueOnce(makeSelectChain([{ siteId: SITE_B }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'GET',
      headers: { 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).not.toHaveProperty('targetHost');
  });

  it('returns 403 when a site-restricted caller reads a tunnel whose device has a null siteId', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, deviceId: DEVICE_IN_B }]) as any)
      .mockReturnValueOnce(makeSelectChain([{ siteId: null }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'GET',
      headers: { 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(403);
  });

  it('returns the tunnel when a site-restricted caller reads a tunnel whose device is in-site', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, deviceId: DEVICE_IN_B }]) as any)
      .mockReturnValueOnce(makeSelectChain([{ siteId: SITE_A }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'GET',
      headers: { 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(SESSION_ID);
  });

  it('returns the tunnel for an unrestricted caller without a device-site lookup', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });

    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(SESSION_ID);
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});

// ─── DELETE /tunnels/:id — permission, MFA and site-scope gates ───────────────
// Closing a tunnel tears down a live remote session, so it needs the same
// remote-access grants as opening one, and site-restricted callers may only
// close tunnels to devices in their allowed sites.
describe('DELETE /tunnels/:id — permission gates', () => {
  let app: Hono;
  const SITE_A = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
  const SITE_B = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
  const activeSession = { ...sessionRecord, status: 'active', userId: 'other-tech-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.insert).mockImplementation(vi.fn().mockReturnValue(makeAuditAwareInsertChain([])) as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  function expectSessionUntouched() {
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  }

  it('returns 403 and leaves the session open when the caller lacks remote access', async () => {
    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-scope': 'partner', 'x-test-accessible-orgs': ORG_ID, 'x-deny-permission': 'remote:access' },
    });

    expect(res.status).toBe(403);
    expectSessionUntouched();
  });

  it('returns 403 and leaves the session open when the caller lacks devices:execute', async () => {
    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-deny-permission': 'devices:execute' },
    });

    expect(res.status).toBe(403);
    expectSessionUntouched();
  });

  it('returns 403 and leaves the session open when MFA is not satisfied', async () => {
    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-mfa': 'false' },
    });

    expect(res.status).toBe(403);
    expectSessionUntouched();
  });

  it('returns 403 and leaves the session open when a site-restricted caller targets an out-of-site device', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([activeSession]) as any) // session lookup
      .mockReturnValueOnce(makeSelectChain([{ siteId: SITE_B }]) as any); // device site

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-scope': 'partner', 'x-test-accessible-orgs': ORG_ID, 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('closes the session for a permitted caller', async () => {
    afterCommitWork.length = 0;
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'active' }]) as any) // session lookup
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any); // device lookup

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ closed: true });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(sendCommandToAgent).toHaveBeenCalledWith('agent-abc', expect.objectContaining({ type: 'tunnel_close' }));
    // Released only once the session row update has committed.
    expect(releaseTunnelRelayState).not.toHaveBeenCalled();
    for (const work of afterCommitWork.splice(0)) work();
    expect(releaseTunnelRelayState).toHaveBeenCalledWith(SESSION_ID);
  });

  it('closes an in-site session for a site-restricted caller', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([activeSession]) as any) // session lookup
      .mockReturnValueOnce(makeSelectChain([{ siteId: SITE_A }]) as any) // device site
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any); // device lookup

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-scope': 'partner', 'x-test-accessible-orgs': ORG_ID, 'x-restrict-site': SITE_A },
    });

    expect(res.status).toBe(200);
    expect(db.update).toHaveBeenCalledTimes(1);
  });
});

// ─── GET /tunnels/:id — lazy expiry + idleSeconds (#3199) ─────────────────────
// ProxyTunnelPage's 5s poll hits this route directly (not the list route), so
// it needs the SAME stale-row flip + idleSeconds the list route already has
// (see the "GET /tunnels — lazy expiry + siteId + idleSeconds" block above) —
// otherwise a proxy row can read "active"/"pending" forever once tunnel_open
// stops being sent for proxy tunnels.
describe('GET /tunnels/:id — lazy expiry + idleSeconds', () => {
  let app: Hono;
  const FIXED_NOW = new Date('2026-08-08T12:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function rigUpdate() {
    const updateWhereSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.update).mockReturnValueOnce({
      set: vi.fn().mockReturnValue({ where: updateWhereSpy }),
    } as any);
    return updateWhereSpy;
  }

  it('returns idleSeconds computed from lastActivityAt and never sweeps a fresh row', async () => {
    const lastActivity = new Date(FIXED_NOW.getTime() - 45 * 1000);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord,
      type: 'proxy',
      status: 'active',
      lastActivityAt: lastActivity,
    }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.idleSeconds).toBe(45);
    expect(body.status).toBe('active');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('flips a stale active proxy row to disconnected on read', async () => {
    const staleLastActivity = new Date(FIXED_NOW.getTime() - 11 * 60 * 1000); // >10min
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord,
      type: 'proxy',
      status: 'active',
      lastActivityAt: staleLastActivity,
    }]) as any);
    const updateWhereSpy = rigUpdate();

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.status).toBe('disconnected');
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(updateWhereSpy).toHaveBeenCalledTimes(1);
  });

  it('flips an abandoned pending proxy row (no lastActivityAt, >10min old) to disconnected on read', async () => {
    const staleCreatedAt = new Date(FIXED_NOW.getTime() - 15 * 60 * 1000);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord,
      type: 'proxy',
      status: 'pending',
      lastActivityAt: null,
      createdAt: staleCreatedAt,
    }]) as any);
    const updateWhereSpy = rigUpdate();

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.status).toBe('disconnected');
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(updateWhereSpy).toHaveBeenCalledTimes(1);
  });

  it('leaves non-proxy tunnel types unaffected by the sweep', async () => {
    const staleLastActivity = new Date(FIXED_NOW.getTime() - 11 * 60 * 1000);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord,
      type: 'vnc',
      status: 'active',
      lastActivityAt: staleLastActivity,
    }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.status).toBe('active');
    expect(db.update).not.toHaveBeenCalled();
  });
});

// ─── POST /tunnels/:id/connect-code ───────────────────────────────────────────

describe('POST /tunnels/:id/connect-code', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('returns a code for a valid VNC tunnel the user owns', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('code');
    expect(typeof body.code).toBe('string');
    expect(body.code.length).toBeGreaterThanOrEqual(16);
    expect(createVncConnectCode).toHaveBeenCalledWith(expect.objectContaining({
      tunnelId: SESSION_ID,
      userId: USER_ID,
    }));
  });

  it('requires current MFA before reading the tunnel or minting a connect code', async () => {
    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, {
      method: 'POST',
      headers: { 'x-test-mfa': 'false' },
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(createVncConnectCode).not.toHaveBeenCalled();
  });

  it('returns 404 when tunnel is not found or user cannot access it', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('returns 400 when tunnel type is not vnc', async () => {
    const proxySession = { ...sessionRecord, type: 'proxy' };
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([proxySession]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/vnc/i);
  });

  it('returns 403 when user is not the session owner', async () => {
    const otherUserSession = { ...sessionRecord, userId: 'other-user-id' };
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([otherUserSession]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('rejects connect codes for closed VNC tunnels', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'disconnected' }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: 'Cannot mint VNC connect code for tunnel in current state',
      status: 'disconnected',
    }));
  });
});

describe.each([
  {
    routeName: 'ws-ticket',
    path: `/tunnels/${SESSION_ID}/ws-ticket`,
    minted: () => vi.mocked(createWsTicket),
  },
  {
    routeName: 'http-ticket',
    path: `/tunnels/${SESSION_ID}/http-ticket`,
    minted: () => vi.mocked(createWsTicket),
  },
  {
    routeName: 'connect-code',
    path: `/tunnels/${SESSION_ID}/connect-code`,
    minted: () => vi.mocked(createVncConnectCode),
  },
])('ticket-time partner trust re-check: $routeName', ({ path, minted }) => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
  });

  it('returns TRUST_PROBATION under enforce without minting a ticket or code', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_PROBATION',
      capability: 'remote_control',
      reason: 'probation_default_deny',
    });

    const res = await app.request(path, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: 'TRUST_PROBATION',
      capability: 'remote_control',
      reason: 'probation_default_deny',
      reviewRequested: false,
    }));
    expect(partnerIdForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(evaluateCapability).toHaveBeenCalledWith('remote_control', {
      partnerId: PARTNER_ID,
      deviceId: DEVICE_ID,
      userId: USER_ID,
      detail: { stage: 'ticket', kind: 'tunnel' },
    });
    expect(minted()).not.toHaveBeenCalled();
  });

  it('keeps ticket or code issuance unchanged for a trusted partner', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({ allow: true });

    const res = await app.request(path, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(partnerIdForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(evaluateCapability).toHaveBeenCalledWith('remote_control', expect.objectContaining({
      partnerId: PARTNER_ID,
      deviceId: DEVICE_ID,
      userId: USER_ID,
    }));
    expect(minted()).toHaveBeenCalledOnce();
  });

  it('does not resolve the partner or evaluate trust when mode is off', async () => {
    partnerTrustMode.mockReturnValueOnce('off');

    const res = await app.request(path, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(partnerIdForDevice).not.toHaveBeenCalled();
    expect(evaluateCapability).not.toHaveBeenCalled();
    expect(minted()).toHaveBeenCalledOnce();
  });

  it('returns TRUST_RESTRICTED under enforce when the device partner cannot be resolved', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    partnerIdForDevice.mockResolvedValueOnce(null);
    unresolvedPartnerDecision.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'partner_unresolved',
    });

    const res = await app.request(path, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'partner_unresolved',
    }));
    expect(unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
    expect(evaluateCapability).not.toHaveBeenCalled();
    expect(minted()).not.toHaveBeenCalled();
  });

  it('mints the ticket or code under shadow when the device partner cannot be resolved', async () => {
    partnerTrustMode.mockReturnValueOnce('shadow');
    partnerIdForDevice.mockResolvedValueOnce(null);
    unresolvedPartnerDecision.mockResolvedValueOnce({ allow: true });

    const res = await app.request(path, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
    expect(minted()).toHaveBeenCalledOnce();
  });
});

describe.each([
  { path: `/tunnels/${SESSION_ID}/ws-ticket`, minted: () => vi.mocked(createWsTicket) },
  { path: `/tunnels/${SESSION_ID}/http-ticket`, minted: () => vi.mocked(createWsTicket) },
  { path: `/tunnels/${SESSION_ID}/connect-code`, minted: () => vi.mocked(createVncConnectCode) },
])('live authorization at credential mint: $path', ({ path, minted }) => {
  it('denies revoked role authority before mint or audit', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    authorizeContinuationMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'permission_denied',
    });

    const response = await app.request(path, { method: 'POST' });

    expect(response.status).toBe(403);
    expect(minted()).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('with slots configured, an agent that is not connected here (#13656 W3a2)', () => {
  const asked: unknown[] = [];
  const proxyAsset = { id: 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5', orgId: ORG_ID, siteId: DEVICE_SITE_ID, ipAddress: '10.0.5.20' };
  const proxyConnectBody = { deviceId: DEVICE_ID, discoveredAssetId: proxyAsset.id, port: 80, scheme: 'http', skipTlsVerify: false };
  let app: Hono;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    asked.length = 0;
    app = new Hono();
    // What middleware/apiSlotRouting.ts reads once the route has returned.
    app.use('*', async (c, next) => { await next(); asked.push(c.get('agentOwnerLookup')); });
    app.route('/tunnels', tunnelRoutes);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['/tunnels', { deviceId: DEVICE_ID, type: 'vnc' }],
    ['/tunnels/proxy-connect', proxyConnectBody],
  ])('%s is refused before any write or send, and asks for the owner', async (path, body) => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);
    if (path !== '/tunnels') vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([proxyAsset]) as any);
    vi.mocked(db.select).mockReturnValue(makeSelectChain([]) as any);
    const res = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status).toBe(400);
    expect(asked).toEqual([{ agentId: 'agent-abc', answer: 'refuse' }]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it.each([
    ['without the permission', { 'x-deny-permission': 'remote:access' }, 403],
    ['without access to the device', {}, 404],
  ])('a caller %s is told nothing about the owner', async (_name, headers, status) => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockReturnValue(makeSelectChain([]) as any);
    const res = await app.request('/tunnels', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers as Record<string, string> },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });
    expect(res.status).toBe(status);
    expect(asked).toEqual([undefined]);
  });

  it('the viewer switch to VNC is refused before any write or send, and asks for the owner', async () => {
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID, email: 'test@example.com', sessionId: SESSION_ID, purpose: 'viewer', jti: 'viewer-jti-slot',
      mfaSatisfied: true, assuranceAbsoluteExpiresAt: Date.now() + 60_000,
    } as never);
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID, orgId: ORG_ID, deviceId: DEVICE_ID, deviceStatus: 'online', agentId: 'agent-abc', userEmail: 'test@example.com',
    }]) as any);
    const res = await app.request('/vnc-viewer/downgrade-to-vnc', { method: 'POST', headers: { Authorization: 'Bearer viewer-token' } });
    expect(res.status).toBe(400);
    expect(asked).toEqual([{ agentId: 'agent-abc', answer: 'refuse' }]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  // The answer of a process that does not hold the agent, beside main's: one process, agent connected, no slots.
  describe('a caller the policy denies gets the answer of main and never a slot', () => {
    const denied = { allowed: false, reason: 'Remote access is disabled by policy', policyName: 'Locked' };
    const viewerRow = {
      userId: USER_ID, orgId: ORG_ID, deviceId: DEVICE_ID, deviceStatus: 'online', agentId: 'agent-abc', userEmail: 'test@example.com',
    };
    const consentRefusal = { ok: false, status: 409, body: { error: 'VNC cannot ask for consent', code: 'VNC_CONSENT_UNSUPPORTED' } };
    const deny = () => { vi.mocked(checkRemoteAccess).mockResolvedValueOnce(denied as any); };
    const refuseConsent = () => { checkVncConsentGate.mockResolvedValueOnce(consentRefusal); };
    const device = () => [makeSelectChain([onlineDevice])];

    it.each<[string, string, unknown, () => void, () => unknown[], number]>([
      ['tunnel create, by the policy', '/tunnels', { deviceId: DEVICE_ID, type: 'vnc' }, deny, device, 403],
      ['tunnel create, by the consent gate', '/tunnels', { deviceId: DEVICE_ID, type: 'vnc' }, refuseConsent, device, 409],
      ['proxy connect, by the policy', '/tunnels/proxy-connect', proxyConnectBody, deny, device, 403],
      ['proxy connect, by a target an administrator disabled', '/tunnels/proxy-connect', proxyConnectBody, () => {},
        () => [makeSelectChain([onlineDevice]), makeSelectChain([proxyAsset]), makeSelectChain([]), makeSelectChain([{ id: 'rule', enabled: false }])], 403],
      ['the viewer switch to VNC, by the policy', '/vnc-viewer/downgrade-to-vnc', undefined, deny, () => [makeJoinedSelectChain([viewerRow])], 403],
      ['the viewer switch to VNC, by the consent gate', '/vnc-viewer/downgrade-to-vnc', undefined, refuseConsent, () => [makeJoinedSelectChain([viewerRow])], 409],
    ])('%s', async (_name, path, body, refuse, rows, status) => {
      app.route('/vnc-viewer', vncViewerRoutes);
      const send = async (slots: string) => {
        vi.stubEnv('BREEZE_API_SLOTS', slots);
        vi.mocked(db.select).mockReset();
        for (const row of rows()) vi.mocked(db.select).mockReturnValueOnce(row as any);
        if (!body) vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
          sub: USER_ID, email: 'test@example.com', sessionId: SESSION_ID, purpose: 'viewer', jti: `viewer-jti-denied-${slots}`,
          mfaSatisfied: true, assuranceAbsoluteExpiresAt: Date.now() + 60_000,
        } as never);
        refuse();
        const res = await app.request(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer viewer-token' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: await res.json() };
      };
      const main = await send('');
      expect(main.status).toBe(status);
      expect(await send('api-1,api-2')).toEqual(main);
      expect(asked).toEqual([undefined, undefined]);
      expect(db.insert).not.toHaveBeenCalled();
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });
  });

  describe('the agent moves between the check and the open (#13656 W3b)', () => {
    let here = true;
    let socket = 'socket-1';
    const viewerRow = { userId: USER_ID, orgId: ORG_ID, deviceId: DEVICE_ID, deviceStatus: 'online', agentId: 'agent-abc', userEmail: 'test@example.com' };
    const rows: unknown[] = [];
    beforeEach(() => {
      here = true;
      rows.length = 0;
      afterCommitWork.length = 0;
      socket = 'socket-1';
      registerLocalAgentSockets({ hasLiveSocket: () => here, liveSocketToken: () => socket } as unknown as LocalAgentSockets);
      app.route('/vnc-viewer', vncViewerRoutes);
      vi.mocked(db.select).mockReset();
      vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([sessionRecord]) as any);
      vi.mocked(db.update).mockReturnValue({ set: (row: unknown) => { rows.push(row); return { where: async () => undefined }; } } as any);
    });
    afterEach(() => { registerLocalAgentSockets({ hasLiveSocket: () => false } as unknown as LocalAgentSockets); });
    const create = () => {
      vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([onlineDevice]) as any).mockReturnValue(makeSelectChain([]) as any);
      return app.request('/tunnels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }) });
    };
    const switchToVnc = () => {
      vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
        sub: USER_ID, email: 'test@example.com', sessionId: SESSION_ID, purpose: 'viewer', jti: 'viewer-jti-move',
        mfaSatisfied: true, assuranceAbsoluteExpiresAt: Date.now() + 60_000,
      } as never);
      vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([viewerRow]) as any).mockReturnValue(makeSelectChain([]) as any);
      return app.request('/vnc-viewer/downgrade-to-vnc', { method: 'POST', headers: { Authorization: 'Bearer viewer-token' } });
    };
    const commit = async () => { for (const work of afterCommitWork.splice(0)) await work(); };

    // #15024: the session history joins the two parts by this id.
    it('the viewer switch to VNC records which desktop session it came from, a plain tunnel records none', async () => {
      const inserted: Array<Record<string, unknown>> = [];
      const chain = makeAuditAwareInsertChain([sessionRecord]) as any;
      vi.mocked(db.insert).mockReturnValue({ values: (row: Record<string, unknown>) => { inserted.push(row); return chain.values(row); } } as any);
      await switchToVnc();
      await create();
      const tunnels = inserted.filter((row) => row.type === 'vnc');
      expect(tunnels.map((row) => row.remoteSessionId)).toEqual([SESSION_ID, undefined]);
    });

    it.each([['tunnel create', create], ['the viewer switch to VNC', switchToVnc]])('%s: the row is ended, and the answer asks for the new owner', async (_name, send) => {
      vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { here = false; return false; });
      const res = await send();
      expect(res.status).toBe(503);
      expect(rows).toEqual([expect.objectContaining({ status: 'failed', endReason: 'start_failed' })]);
      expect(asked).toEqual([{ agentId: 'agent-abc', answer: 'refuse' }]);
      await commit();
      expect(trackOpeningTunnel).not.toHaveBeenCalled();
    });

    it('a send refused by a socket that is still here asks for nobody', async () => {
      vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
      expect((await create()).status).toBe(503);
      expect(asked).toEqual([undefined]);
    });

    it.each([['tunnel create', create], ['the viewer switch to VNC', switchToVnc]])('%s: a tunnel whose open was sent is tracked once its row is committed, with the socket it went out on, and only with slots', async (_name, send) => {
      vi.mocked(sendCommandToAgent).mockReset().mockReturnValue(true).mockImplementationOnce(() => { socket = 'replaced'; return true; });
      expect((await send()).ok).toBe(true);
      await commit();
      expect(trackOpeningTunnel).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'agent-abc', DEVICE_ID, 'socket-1');
      vi.mocked(trackOpeningTunnel).mockClear();
      vi.stubEnv('BREEZE_API_SLOTS', '');
      vi.mocked(isAgentConnected).mockReturnValueOnce(true);
      expect((await send()).ok).toBe(true);
      await commit();
      expect(trackOpeningTunnel).not.toHaveBeenCalled();
    });
  });

  /** A close of SESSION_ID on this process, its post-commit work included. */
  async function close() {
    afterCommitWork.length = 0;
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'active' }]) as any)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);
    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(dispatchMock, 'nothing is relayed inside the transaction').not.toHaveBeenCalled();
    for (const work of afterCommitWork.splice(0)) await work();
  }
  const closeFrame = expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: SESSION_ID } });
  const relayed = async (outcome: string) => (await metricsRegistry.getSingleMetric('breeze_api_slot_routing_total')!.get())
    .values.find((v) => v.labels.outcome === outcome)?.value ?? 0;

  it('a close whose local socket is superseded or gone is relayed to the owner', async () => {
    vi.mocked(isAgentConnected).mockReturnValueOnce(true);
    vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    const before = await relayed('close_relayed');
    await close();
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith('agent-abc', closeFrame);
    expect(dispatchMock).toHaveBeenCalledExactlyOnceWith('agent-abc', closeFrame, { forceRelay: true });
    expect(await relayed('close_relayed')).toBe(before + 1);
  });

  it('a close written to the local socket is not relayed', async () => {
    vi.mocked(isAgentConnected).mockReturnValueOnce(true);
    await close();
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith('agent-abc', closeFrame);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['offline', 'indeterminate', 'expired', 'owner_mismatch', 'infrastructure_error'])(
    'a close the owner did not confirm (%s) is logged and counted', async (status) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(isAgentConnected).mockReturnValueOnce(false);
      dispatchMock.mockResolvedValueOnce({ status });
      const before = await relayed('close_unconfirmed');
      await close();
      expect(await relayed('close_unconfirmed')).toBe(before + 1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(status));
      warn.mockRestore();
    });

  it.each([true, false])('with no slots, a close is one direct send or none, and nothing is relayed (connected here: %s)', async (connected) => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    vi.mocked(isAgentConnected).mockReturnValueOnce(connected);
    if (connected) vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    await close();
    expect(sendCommandToAgent).toHaveBeenCalledTimes(connected ? 1 : 0);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('a close is never refused: the command goes to the owner once the close has committed', async () => {
    afterCommitWork.length = 0;
    vi.mocked(db.select).mockReset();
    vi.mocked(isAgentConnected).mockReturnValueOnce(false);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'active' }]) as any)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);
    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    for (const work of afterCommitWork.splice(0)) await work();
    expect(dispatchMock).toHaveBeenCalledExactlyOnceWith('agent-abc', closeFrame, { forceRelay: true });
  });
});

describe('the URLs minted for a tunnel (#13656 W3a2)', () => {
  const ticket = { ticket: 'tkt', expiresInSeconds: 60 };
  async function mintedUrls(issued: typeof ticket & { slotUrl?: string }) {
    vi.clearAllMocks();
    vi.stubEnv('PUBLIC_APP_URL', 'https://app.example.test');
    vi.mocked(createWsTicket).mockResolvedValueOnce(issued).mockResolvedValueOnce(issued);
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 19, resetAt: new Date(Date.now() + 60_000) });
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    app.route('/vnc-exchange', vncExchangeRoutes);
    try {
      vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
      const http = await (await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' })).json();
      vi.mocked(consumeVncConnectCode).mockResolvedValueOnce({
        tunnelId: SESSION_ID, deviceId: DEVICE_ID, orgId: ORG_ID, userId: USER_ID, email: 'test@example.com', expiresAt: Date.now() + 60_000,
      });
      vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
      const vnc = await (await app.request('/vnc-exchange/code', { method: 'POST' })).json();
      return { http: http.url, vnc: vnc.wsUrl };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('with no slot, the same URLs as on main', async () => {
    expect(await mintedUrls(ticket)).toEqual({
      http: `/api/v1/tunnel-http/${SESSION_ID}/?__bzt=tkt`,
      vnc: `wss://app.example.test/api/v1/tunnel-ws/${SESSION_ID}/ws?ticket=tkt`,
    });
  });

  it("with the owner's slot, the same URLs under it", async () => {
    expect(await mintedUrls({ ...ticket, slotUrl: '/i/api-2' })).toEqual({
      http: `/i/api-2/api/v1/tunnel-http/${SESSION_ID}/?__bzt=tkt`,
      vnc: `wss://app.example.test/i/api-2/api/v1/tunnel-ws/${SESSION_ID}/ws?ticket=tkt`,
    });
  });
});

describe('a minted ticket names the agent of the session, so it can be bound to its owner (#13656 W3a1)', () => {
  it.each(['ws-ticket', 'http-ticket'])('%s', async (route) => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
    expect((await app.request(`/tunnels/${SESSION_ID}/${route}`, { method: 'POST' })).status).toBe(200);
    expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-of-the-session' }));
  });
});

// ─── POST /vnc-exchange/:code ─────────────────────────────────────────────────

describe('POST /vnc-exchange/:code', () => {
  let app: Hono;

  const vncCodeRecord = {
    tunnelId: SESSION_ID,
    deviceId: DEVICE_ID,
    orgId: ORG_ID,
    userId: USER_ID,
    email: 'test@example.com',
    expiresAt: Date.now() + 60_000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    rateLimiterMock.mockResolvedValue({
      allowed: true,
      remaining: 19,
      resetAt: new Date(Date.now() + 60_000),
    });
    app = new Hono();
    app.route('/vnc-exchange', vncExchangeRoutes);
  });

  it('returns accessToken, tunnelId, wsUrl, deviceId for a valid code', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(createViewerAccessToken).mockResolvedValueOnce('viewer-token-xyz');

    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('accessToken', 'viewer-token-xyz');
    expect(body).toHaveProperty('tunnelId', SESSION_ID);
    expect(body).toHaveProperty('wsUrl');
    expect(body).toHaveProperty('deviceId', DEVICE_ID);
    expect(typeof body.wsUrl).toBe('string');
  });

  it('returns 404 for a missing or expired code (single-use)', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(null);

    const res = await app.request('/vnc-exchange/bad-code', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('invalidates the code on exchange (second call returns 404)', async () => {
    vi.mocked(consumeVncConnectCode)
      .mockResolvedValueOnce(vncCodeRecord)
      .mockResolvedValueOnce(null);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(createViewerAccessToken).mockResolvedValue('tok');

    const res1 = await app.request('/vnc-exchange/dup-code', { method: 'POST' });
    expect(res1.status).toBe(200);

    const res2 = await app.request('/vnc-exchange/dup-code', { method: 'POST' });
    expect(res2.status).toBe(404);
  });

  it('returns 404 when session not found in DB', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([]) as any);

    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('rejects VNC exchange when the tunnel has already closed', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'disconnected' }]) as any);

    const res = await app.request('/vnc-exchange/closed-code', { method: 'POST' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: 'Tunnel session is not available for connection',
      status: 'disconnected',
    }));
    expect(createViewerAccessToken).not.toHaveBeenCalled();
  });

  it('denies a valid one-time code when the owner lost live authority before credential mint', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    authorizeContinuationMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'site_denied',
    });

    const response = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(response.status).toBe(403);
    expect(createWsTicket).not.toHaveBeenCalled();
    expect(createViewerAccessToken).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rate limits VNC exchange attempts before consuming the code', async () => {
    rateLimiterMock.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(429);
    expect(consumeVncConnectCode).not.toHaveBeenCalled();
  });
});

// ─── POST /vnc-viewer/upgrade-to-webrtc ──────────────────────────────────────

describe('GET /vnc-viewer/desktop-access live authorization', () => {
  it('denies a revoked viewer before reading device state', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-live-denied',
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: Date.now() + 60_000,
    });
    authorizeContinuationMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'permission_denied',
    });

    const response = await app.request('/vnc-viewer/desktop-access', {
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(response.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('POST /vnc-viewer/upgrade-to-webrtc', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
  });

  it('denies revoked live authority before descendant token or session mutation', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-live-denied',
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: Date.now() + 60_000,
    });
    authorizeContinuationMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'permission_denied',
    });

    const response = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(response.status).toBe(403);
    expect(createViewerDescendantAccessToken).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('rejects a legacy viewer token before lookup, mutation, command, ticket, token, or audit', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'legacy-viewer-jti',
      iat: 1_000,
      exp: 2_000,
    });
    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer legacy-viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'legacy_viewer_transition_forbidden' });
    expect(isViewerJtiRevoked).not.toHaveBeenCalled();
    expect(isViewerSessionRevoked).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
    expect(createViewerAccessToken).not.toHaveBeenCalled();
    expect(createViewerDescendantAccessToken).not.toHaveBeenCalled();
  });

  it('rejects upgrade when the bound VNC tunnel has closed', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-1',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      tunnelUserId: USER_ID,
      tunnelOrgId: ORG_ID,
      deviceId: DEVICE_ID,
      tunnelType: 'vnc',
      tunnelStatus: 'disconnected',
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);

    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({
      error: 'Tunnel session is not available for upgrade',
      status: 'disconnected',
    }));
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('fails descendant issuance before creating or changing a desktop session', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-expiring',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(createViewerDescendantAccessToken).mockRejectedValueOnce(
      new Error('Viewer token lineage has expired'),
    );

    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(401);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
  });

  it('passes the parked-device code through and creates no desktop session', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-parked',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      tunnelUserId: USER_ID,
      tunnelOrgId: ORG_ID,
      deviceId: DEVICE_ID,
      tunnelType: 'vnc',
      tunnelStatus: 'pending',
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as any);

    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('maps partner-trust denial to a 403 without creating a desktop session', async () => {
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'restricted',
    });
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-deny',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      tunnelUserId: USER_ID,
      tunnelOrgId: ORG_ID,
      deviceId: DEVICE_ID,
      tunnelType: 'vnc',
      tunnelStatus: 'pending',
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    // The straggler sweep now runs through the terminal-intent contract:
    // db.update(...).set(...).where(...).returning(...) —
    // .returning() must resolve (no live stragglers here, so []) or the
    // update throws before createRemoteSession/evaluateCapability ever run,
    // silently stranding this test's queued mockResolvedValueOnce for a
    // later, unrelated test to consume.
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);

    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'TRUST_RESTRICTED' }));
    // The descendant token is minted up front (bound to the pre-generated
    // transitionSessionId, before any DB write) and the straggler-disconnect
    // update (which precedes the gated service call) has already run — only
    // the session insert is blocked by the gate inside createRemoteSession.
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });
});

describe('POST /vnc-viewer/downgrade-to-vnc assurance', () => {
  it('denies revoked live authority before descendant token, tunnel creation, or agent command', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-live-denied',
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: Date.now() + 60_000,
    });
    authorizeContinuationMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'site_denied',
    });

    const response = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(response.status).toBe(403);
    expect(createViewerDescendantAccessToken).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('passes the parked-device code through and opens no tunnel', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-parked-down',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as any);

    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('rejects a legacy viewer token before any side effect', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'legacy-viewer-jti',
      iat: 1_000,
      exp: 2_000,
    });
    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer legacy-viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'legacy_viewer_transition_forbidden' });
    expect(isViewerJtiRevoked).not.toHaveBeenCalled();
    expect(isViewerSessionRevoked).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
    expect(createViewerAccessToken).not.toHaveBeenCalled();
    expect(createViewerDescendantAccessToken).not.toHaveBeenCalled();
  });

  it('fails descendant issuance before creating a tunnel or sending an agent command', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-expiring',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(createViewerDescendantAccessToken).mockRejectedValueOnce(
      new Error('Viewer token lineage has expired'),
    );

    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(401);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
  });

  it('maps partner-trust denial to a 403 without creating a tunnel or sending an agent command', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    partnerTrustMode.mockReturnValueOnce('enforce');
    evaluateCapability.mockResolvedValueOnce({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'restricted',
    });
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-deny',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);

    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'TRUST_RESTRICTED' }));
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });
});

// ─── The sign-in a viewer switch hands on ───────────────────────────────────

describe('a session the viewer switches to keeps the sign-in of the one it replaces', () => {
  afterEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
  });

  const signIn = { authEpochSnapshot: 4, mfaEpochSnapshot: 2 };
  const joined = { deviceId: DEVICE_ID, deviceStatus: 'online', agentId: 'agent-abc', userEmail: 'test@example.com', ...signIn };

  const upgrade = { ...joined, tunnelUserId: USER_ID, tunnelOrgId: ORG_ID, tunnelType: 'vnc', tunnelStatus: 'active' };
  const downgrade = { ...joined, userId: USER_ID, orgId: ORG_ID };
  const none = { authEpochSnapshot: null, mfaEpochSnapshot: null };

  it.each([
    ['/vnc-viewer/upgrade-to-webrtc', 'a record', upgrade, signIn],
    ['/vnc-viewer/downgrade-to-vnc', 'a record', downgrade, signIn],
    ['/vnc-viewer/upgrade-to-webrtc', 'no record', { ...upgrade, ...none }, none],
    ['/vnc-viewer/downgrade-to-vnc', 'no record', { ...downgrade, ...none }, none],
  ])('%s from a row with %s', async (path, _label, sourceRow, expected) => {
    vi.clearAllMocks();
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID, email: 'test@example.com', sessionId: SESSION_ID, purpose: 'viewer', jti: 'viewer-jti-sign-in',
      iat: 1_000, exp: 2_000, mfaSatisfied: true, assuranceAbsoluteExpiresAt: 2_000,
    });
    // The user row already moved on: a sign-out committed after the source was checked.
    vi.mocked(db.select)
      .mockReturnValueOnce(makeJoinedSelectChain([sourceRow]) as any)
      .mockReturnValue(makeSelectChain([{ permissionsEpoch: 1, authEpoch: 5, mfaEpoch: 2 }]) as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);
    const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'next', status: 'pending' }]) });
    vi.mocked(db.insert).mockReturnValue({ values } as any);

    await app.request(path, { method: 'POST', headers: { Authorization: 'Bearer viewer-token' } });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID, deviceId: DEVICE_ID, ...expected }));
  });
});

// ─── VNC under a consent-mode prompt policy ─────────────────────────────────
// VNC has no end-user consent prompt, so every route that opens a VNC tunnel
// or hands out credentials to reach one is refused when the device's resolved
// prompt mode is `consent` (and when that policy cannot be read).

describe('VNC consent gate', () => {
  const consentRefusal = {
    ok: false,
    status: 409,
    body: {
      error: 'This device requires the user\'s consent before remote access. VNC can\'t ask for consent — use the remote desktop viewer.',
      code: 'CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE',
    },
  };
  const viewerPayload = {
    sub: USER_ID,
    email: 'test@example.com',
    sessionId: SESSION_ID,
    purpose: 'viewer',
    jti: 'viewer-jti-consent',
    iat: 1_000,
    exp: 2_000,
    mfaSatisfied: true,
    assuranceAbsoluteExpiresAt: 2_000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    checkVncConsentGate.mockResolvedValue({ ok: true });
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 19, resetAt: new Date(Date.now() + 60_000) });
  });

  it('POST /tunnels refuses a VNC tunnel before any session row or tunnel_open', async () => {
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([sessionRecord]) as any);
    checkVncConsentGate.mockResolvedValueOnce(consentRefusal);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(consentRefusal.body);
    expect(checkVncConsentGate).toHaveBeenCalledWith(DEVICE_ID);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('POST /tunnels passes a policy-resolution refusal through unchanged', async () => {
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);
    checkVncConsentGate.mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { error: 'unavailable', code: 'REMOTE_PROMPT_POLICY_UNAVAILABLE' },
    });

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('REMOTE_PROMPT_POLICY_UNAVAILABLE');
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('POST /tunnels does not consult the consent gate for a proxy tunnel', async () => {
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValue(makeSelectChain([]) as any);
    checkVncConsentGate.mockResolvedValue(consentRefusal);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 80 }),
    });

    expect(res.status).not.toBe(409);
    expect(checkVncConsentGate).not.toHaveBeenCalled();
  });

  // ws-ticket, connect-code and vnc-exchange re-prove live authority through
  // authorizeRemoteSessionContinuation, which carries the consent check for VNC
  // tunnels (remoteWsAuthorization.ts). The route maps its denial reasons to
  // the same technician-facing codes as POST /tunnels.
  it.each([
    { routeName: 'ws-ticket', minted: () => vi.mocked(createWsTicket) },
    { routeName: 'connect-code', minted: () => vi.mocked(createVncConnectCode) },
  ])('POST /tunnels/:id/$routeName answers a consent_required live denial with 409 CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE', async ({ routeName, minted }) => {
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'consent_required' });

    const res = await app.request(`/tunnels/${SESSION_ID}/${routeName}`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(consentRefusal.body);
    expect(minted()).not.toHaveBeenCalled();
    expect(checkVncConsentGate).not.toHaveBeenCalled();
  });

  it('POST /tunnels/:id/ws-ticket answers a prompt_policy_unavailable live denial with 503 REMOTE_PROMPT_POLICY_UNAVAILABLE', async () => {
    const app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 503, reason: 'prompt_policy_unavailable' });

    const res = await app.request(`/tunnels/${SESSION_ID}/ws-ticket`, { method: 'POST' });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('REMOTE_PROMPT_POLICY_UNAVAILABLE');
    expect(createWsTicket).not.toHaveBeenCalled();
  });

  it('POST /vnc-exchange/:code answers a consent_required live denial with 409 and mints nothing', async () => {
    const app = new Hono();
    app.route('/vnc-exchange', vncExchangeRoutes);
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce({
      tunnelId: SESSION_ID,
      deviceId: DEVICE_ID,
      orgId: ORG_ID,
      userId: USER_ID,
      email: 'test@example.com',
      expiresAt: Date.now() + 60_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'consent_required' });

    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE');
    expect(createWsTicket).not.toHaveBeenCalled();
    expect(createViewerAccessToken).not.toHaveBeenCalled();
  });

  it('POST /vnc-viewer/downgrade-to-vnc refuses before creating a tunnel or sending tunnel_open', async () => {
    const app = new Hono();
    app.route('/vnc-viewer', vncViewerRoutes);
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce(viewerPayload as never);
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    checkVncConsentGate.mockResolvedValueOnce(consentRefusal);

    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(consentRefusal.body);
    expect(checkVncConsentGate).toHaveBeenCalledWith(DEVICE_ID);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
  });
});

// ─── Allowlist routes — partner-scope org resolution ─────────────────────────
// Regression for "Failed to create allowlist entry" (Enable Proxy Access on the
// discovery page): partner-scope sessions carry no JWT org claim and pass the
// target org via `?orgId=`. The routes must resolve that, not reject with 400.

describe('Allowlist routes — partner-scope org resolution', () => {
  let app: Hono;
  const ORG_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'; // accessible to the partner
  const ORG_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'; // NOT accessible
  const RULE_ID = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';

  const ruleBody = {
    direction: 'destination',
    pattern: '10.1.2.50/32:80-443',
    description: 'Auto-created for Printer',
    source: 'discovery',
    discoveredAssetId: '99999999-9999-4999-8999-999999999999',
  };

  // Capture the values passed to db.insert(...).values(...) so we can assert the
  // resolved orgId is persisted.
  function rigInsertCapture(returned: any) {
    const valuesSpy = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([returned]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesSpy } as any);
    return valuesSpy;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('POST /allowlist resolves the org from ?orgId= for a partner caller (201)', async () => {
    const valuesSpy = rigInsertCapture({ id: RULE_ID, orgId: ORG_A, ...ruleBody });

    const res = await app.request(`/tunnels/allowlist?orgId=${ORG_A}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(201);
    // Two values() calls now: the rule insert (first) + the additive audit_logs
    // write. The first carries the resolved org.
    expect(valuesSpy).toHaveBeenCalledTimes(2);
    expect(valuesSpy.mock.calls[0]![0]).toEqual(expect.objectContaining({ orgId: ORG_A }));
  });

  it('POST /allowlist returns 403 when the partner cannot access the requested org', async () => {
    rigInsertCapture({ id: RULE_ID });

    const res = await app.request(`/tunnels/allowlist?orgId=${ORG_B}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('POST /allowlist auto-resolves the single accessible org when no ?orgId= is given', async () => {
    const valuesSpy = rigInsertCapture({ id: RULE_ID, orgId: ORG_A, ...ruleBody });

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(201);
    expect(valuesSpy.mock.calls[0]![0]).toEqual(expect.objectContaining({ orgId: ORG_A }));
  });

  it('POST /allowlist returns 400 when a multi-org partner omits ?orgId=', async () => {
    rigInsertCapture({ id: RULE_ID });

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': `${ORG_A},${ORG_B}`,
      },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('GET /allowlist binds the RESOLVED org (not the null JWT org) into the WHERE clause', async () => {
    // drizzle-orm is unmocked and schema columns are mocked as strings, so the
    // org value is inlined as a raw chunk — JSON of the WHERE node contains it.
    // This proves the route filters by the resolved ORG_A, not auth.orgId (null
    // for partners), which a status-only assertion can't distinguish.
    const where = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockResolvedValue([{ id: RULE_ID, orgId: ORG_A }]),
    });
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where }),
    } as any);

    const res = await app.request(`/tunnels/allowlist?orgId=${ORG_A}`, {
      method: 'GET',
      headers: {
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toHaveLength(1);
    expect(where).toHaveBeenCalledTimes(1);
    const whereSql = JSON.stringify(where.mock.calls[0]![0]);
    expect(whereSql).toContain(ORG_A);
  });

  it('POST /allowlist rejects an ORG-scope caller passing a foreign ?orgId= (403)', async () => {
    // Regression guard for resolveOrgId's org-scope branch: an org-scoped user
    // must not be able to redirect a write into another org via the query param.
    // Default auth mock (no x-test-scope header) is org-scoped to ORG_ID.
    rigInsertCapture({ id: RULE_ID });

    const res = await app.request(`/tunnels/allowlist?orgId=${ORG_B}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('POST /allowlist resolves an explicit ?orgId= for a MULTI-org partner (201, binds ORG_A)', async () => {
    // Distinct from the single-org auto-resolve path: a partner managing many
    // orgs picks one in the UI. canAccessOrg must admit it and it must persist.
    const valuesSpy = rigInsertCapture({ id: RULE_ID, orgId: ORG_A, ...ruleBody });

    const res = await app.request(`/tunnels/allowlist?orgId=${ORG_A}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': `${ORG_A},${ORG_B}`,
      },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(201);
    expect(valuesSpy.mock.calls[0]![0]).toEqual(expect.objectContaining({ orgId: ORG_A }));
  });

  it('PUT /allowlist/:id resolves the org for a partner caller, binding ORG_A (404 when no row)', async () => {
    // PUT got the identical resolveOrgId treatment as POST/GET/DELETE; cover its
    // partner path and prove the existence check filters by the resolved org.
    const existsWhere = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: existsWhere }),
    } as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}?orgId=${ORG_A}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
      body: JSON.stringify({ pattern: '10.1.2.50/32:80-443' }),
    });

    expect(res.status).toBe(404);
    expect(JSON.stringify(existsWhere.mock.calls[0]![0])).toContain(ORG_A);
  });

  it('PUT /allowlist/:id rejects a partner passing an inaccessible ?orgId= (403)', async () => {
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}?orgId=${ORG_B}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
      body: JSON.stringify({ pattern: '10.1.2.50/32:80-443' }),
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('DELETE /allowlist/:id resolves the org for a partner caller (404 when no row)', async () => {
    // No matching row in the resolved org → 404 (NOT the old 400 org-context error).
    vi.mocked(db.select).mockReturnValue(makeSelectChain([]) as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}?orgId=${ORG_A}`, {
      method: 'DELETE',
      headers: {
        'x-test-scope': 'partner',
        'x-test-accessible-orgs': ORG_A,
      },
    });

    expect(res.status).toBe(404);
  });
});

// ─── Allowlist mutation routes — RBAC (DEVICES_EXECUTE) + MFA gate ────────────
// Finding #7: the allowlist is consulted by isTargetAllowed() when a proxy
// tunnel opens. A low-privilege same-org user must NOT be able to widen,
// disable, or delete rules — those routes now require DEVICES_EXECUTE + MFA,
// matching POST /tunnels.

describe('Allowlist mutation routes — DEVICES_EXECUTE gate', () => {
  let app: Hono;
  const RULE_ID = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';
  const DENY = 'devices:execute';

  const ruleBody = {
    direction: 'destination',
    pattern: '10.0.0.0/8:*',
    description: 'overly broad rule',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('POST /allowlist returns 403 when caller lacks DEVICES_EXECUTE', async () => {
    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-deny-permission': DENY },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('POST /allowlist succeeds (201) for a caller WITH DEVICES_EXECUTE', async () => {
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID, ...ruleBody }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(201);
    // Rule insert + additive audit_logs write.
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  // The new expression unique index on (orgId, direction, pattern, siteId)
  // raises 23505 on a duplicate rule — map it to 409, not a raw 500.
  it('POST /allowlist returns 409 (not 500) when the unique index rejects a duplicate rule', async () => {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint_name: 'tunnel_allowlists_org_direction_pattern_site_idx',
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockRejectedValue({ cause: pgError }) }),
    } as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleBody),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toHaveProperty('error');
  });

  it('PUT /allowlist/:id returns 403 when caller lacks DEVICES_EXECUTE', async () => {
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-deny-permission': DENY },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('PUT /allowlist/:id succeeds for a caller WITH DEVICES_EXECUTE', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: RULE_ID, orgId: ORG_ID }]) as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: RULE_ID, enabled: false }]),
        }),
      }),
    } as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(200);
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('PUT /allowlist/:id rejects an org-wide rule for a site-restricted caller', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: RULE_ID, orgId: ORG_ID, siteId: null }]) as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-restrict-site': DEVICE_SITE_ID,
      },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('DELETE /allowlist/:id returns 403 when caller lacks DEVICES_EXECUTE', async () => {
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'DELETE',
      headers: { 'x-deny-permission': DENY },
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('DELETE /allowlist/:id succeeds for a caller WITH DEVICES_EXECUTE', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: RULE_ID, orgId: ORG_ID }]) as any);
    vi.mocked(db.delete).mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    } as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(db.delete).toHaveBeenCalledTimes(1);
  });

  it('DELETE /allowlist/:id rejects a hidden-site rule for a site-restricted caller', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      id: RULE_ID,
      orgId: ORG_ID,
      siteId: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
    }]) as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'DELETE',
      headers: { 'x-restrict-site': DEVICE_SITE_ID },
    });

    expect(res.status).toBe(403);
    expect(db.delete).not.toHaveBeenCalled();
  });
});

// ─── POST /allowlist — siteId cross-org validation ───────────────────────────
// Secondary hardening for Finding #7: a body.siteId is an arbitrary uuid until
// proven to belong to the resolved org. A site from another org is rejected
// before any rule is inserted.

describe('POST /allowlist — siteId belongs-to-org validation', () => {
  let app: Hono;
  const RULE_ID = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';
  const SITE_IN_ORG = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
  const FOREIGN_SITE = 'c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c9c9';

  const baseBody = {
    direction: 'destination',
    pattern: '10.1.2.50/32:80-443',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('rejects a siteId that does not belong to the resolved org (404, no insert)', async () => {
    // siteBelongsToOrg select returns no rows → site not in this org.
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseBody, siteId: FOREIGN_SITE }),
    });

    expect(res.status).toBe(404);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('accepts a siteId that belongs to the resolved org (201)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: SITE_IN_ORG }]) as any);
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID, siteId: SITE_IN_ORG }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseBody, siteId: SITE_IN_ORG }),
    });

    expect(res.status).toBe(201);
    // Rule insert + additive audit_logs write.
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  it('skips the site lookup entirely when no siteId is provided (201)', async () => {
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baseBody),
    });

    expect(res.status).toBe(201);
    expect(db.select).not.toHaveBeenCalled();
    // Rule insert + additive audit_logs write.
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  it('rejects an org-wide rule from a site-restricted caller', async () => {
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-restrict-site': SITE_IN_ORG,
      },
      body: JSON.stringify(baseBody),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects a hidden-site rule from a site-restricted caller', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: FOREIGN_SITE }]) as any);
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID, siteId: FOREIGN_SITE }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-restrict-site': SITE_IN_ORG,
      },
      body: JSON.stringify({ ...baseBody, siteId: FOREIGN_SITE }),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('accepts a permitted site rule from a site-restricted caller', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: SITE_IN_ORG }]) as any);
    vi.mocked(db.insert).mockReturnValue(makeInsertChain([{ id: RULE_ID, orgId: ORG_ID, siteId: SITE_IN_ORG }]) as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-restrict-site': SITE_IN_ORG,
      },
      body: JSON.stringify({ ...baseBody, siteId: SITE_IN_ORG }),
    });

    expect(res.status).toBe(201);
  });
});

// ─── Audit logging on mutating tunnel endpoints (Finding R1) ─────────────────
// Every mutating tunnel handler must write an audit_logs row so tunnel opens,
// closes, and allowlist changes are attributable. Sibling remote/sessions.ts
// audits its lifecycle via logSessionAudit; tunnels.ts did not.

describe('Audit logging — mutating tunnel endpoints', () => {
  let app: Hono;
  const RULE_ID = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('POST /tunnels writes a tunnel.open audit row with actor/resource/details', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any) // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any);            // source-IP allowlist
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([sessionRecord]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.open',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({
      deviceId: DEVICE_ID,
      type: 'vnc',
    }));
  });

  it('DELETE /tunnels/:id writes a tunnel.close audit row including the closed session owner', async () => {
    const otherOwnerSession = { ...sessionRecord, userId: 'owner-9999' };
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([otherOwnerSession]) as any) // session lookup
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);     // device lookup
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-scope': 'partner', 'x-test-accessible-orgs': ORG_ID },
    });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.close',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      actorId: USER_ID,
    }));
    // The session owner must be attributable when a partner tears down someone
    // else's tunnel.
    expect(audits[0].details).toEqual(expect.objectContaining({ sessionUserId: 'owner-9999' }));
  });

  it('DELETE /tunnels/:id cancels the tunnel’s in-flight proxied requests', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([sessionRecord]) as any)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.insert).mockImplementation(vi.fn().mockReturnValue(makeAuditAwareInsertChain([])) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}`, {
      method: 'DELETE',
      headers: { 'x-test-scope': 'partner', 'x-test-accessible-orgs': ORG_ID },
    });

    expect(res.status).toBe(200);
    expect(cancelPendingMock).toHaveBeenCalledWith(`http-req-${SESSION_ID}-`, 'tunnel_closed');
  });

  it('POST /allowlist writes a tunnel.allowlist.create audit row with the rule', async () => {
    const insertMock = vi.fn().mockReturnValue(
      makeAuditAwareInsertChain([{ id: RULE_ID, orgId: ORG_ID }])
    );
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'destination', pattern: '10.0.0.0/8:*' }),
    });

    expect(res.status).toBe(201);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.allowlist.create',
      resourceType: 'tunnel_allowlist',
      resourceId: RULE_ID,
      actorId: USER_ID,
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({
      direction: 'destination',
      pattern: '10.0.0.0/8:*',
    }));
  });

  it('PUT /allowlist/:id writes a tunnel.allowlist.update audit row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      makeSelectChain([{ id: RULE_ID, orgId: ORG_ID, pattern: '10.0.0.0/8:*' }]) as any
    );
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: RULE_ID, pattern: '192.168.0.0/16:*' }]),
        }),
      }),
    } as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pattern: '192.168.0.0/16:*' }),
    });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.allowlist.update',
      resourceType: 'tunnel_allowlist',
      resourceId: RULE_ID,
      actorId: USER_ID,
    }));
  });

  it('DELETE /allowlist/:id writes a tunnel.allowlist.delete audit row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      makeSelectChain([{ id: RULE_ID, orgId: ORG_ID, direction: 'destination', pattern: '10.0.0.0/8:*' }]) as any
    );
    vi.mocked(db.delete).mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) } as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.allowlist.delete',
      resourceType: 'tunnel_allowlist',
      resourceId: RULE_ID,
      actorId: USER_ID,
    }));
  });

  it('an audit-insert failure escalates to captureException without failing the operation', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);
    // Primary session insert succeeds; the audit insert throws.
    let call = 0;
    vi.mocked(db.insert).mockImplementation((() => {
      call += 1;
      if (call === 1) return makeInsertChain([sessionRecord]) as any;
      return { values: vi.fn().mockImplementation(() => { throw new Error('audit boom'); }) } as any;
    }) as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    // Primary operation still succeeds.
    expect(res.status).toBe(201);
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});

// ─── Audit logging on credential-minting tunnel endpoints (Finding R1b) ──────
// The three credential-mint / redeem handlers issue the actual access
// credentials (viewer WS ticket, VNC connect code, and the code redemption
// that hands back a viewer access token + ws-ticket). These are the most
// security-relevant tunnel events and must be attributable in audit_logs.

describe('Audit logging — credential-minting tunnel endpoints', () => {
  let app: Hono;

  const vncCodeRecord = {
    tunnelId: SESSION_ID,
    deviceId: DEVICE_ID,
    orgId: ORG_ID,
    userId: USER_ID,
    email: 'test@example.com',
    expiresAt: Date.now() + 60_000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    rateLimiterMock.mockResolvedValue({
      allowed: true,
      remaining: 19,
      resetAt: new Date(Date.now() + 60_000),
    });
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    app.route('/vnc-exchange', vncExchangeRoutes);
    app.route('/vnc-viewer', vncViewerRoutes);
  });

  it('POST /:id/ws-ticket writes a tunnel.ws_ticket.mint audit row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/ws-ticket`, { method: 'POST' });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.ws_ticket.mint',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID }));
  });

  it('POST /:id/connect-code writes a tunnel.connect_code.mint audit row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/connect-code`, { method: 'POST' });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.connect_code.mint',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID }));
  });

  it('POST /vnc-exchange/:code writes a tunnel.vnc_exchange.redeem audit row attributed to the code owner', async () => {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(createViewerAccessToken).mockResolvedValueOnce('viewer-token-xyz');
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    // No bearer auth on this route — the actor is the code-bound userId.
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.vnc_exchange.redeem',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID }));
  });

  it('POST /vnc-viewer/upgrade-to-webrtc writes a tunnel.upgrade_webrtc audit row attributed to the tunnel owner', async () => {
    const NEW_SESSION_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-up',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      tunnelUserId: USER_ID,
      tunnelOrgId: ORG_ID,
      deviceId: DEVICE_ID,
      tunnelType: 'vnc',
      tunnelStatus: 'pending',
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    // createRemoteSession reads users.permissions_epoch as the revocation-lease
    // baseline; a desktop create without it 503s instead of minting a session
    // the first renew would revoke.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ permissionsEpoch: 1 }]),
        }),
      }),
    } as any);
    // db.update (terminate stragglers, through the terminal-intent
    // contract) then db.insert (new desktop session). No live stragglers, so
    // .returning() resolves to [] — teardownDisconnectedSessions runs after
    // the system context above returns and is mocked separately below.
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([{ id: NEW_SESSION_ID }]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);
    vi.mocked(createViewerAccessToken).mockResolvedValueOnce('viewer-token-up');

    const res = await app.request('/vnc-viewer/upgrade-to-webrtc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(200);
    const descendantSessionId = vi.mocked(createViewerDescendantAccessToken).mock.calls[0]?.[1].sessionId;
    expect(descendantSessionId).toMatch(/^[0-9a-f-]{36}$/);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    // Viewer-token auth — actor is the tunnel-bound owner, not a JWT subject.
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.upgrade_webrtc',
      resourceType: 'tunnel_session',
      resourceId: descendantSessionId,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID, type: 'desktop' }));
  });

  it('POST /vnc-viewer/downgrade-to-vnc writes a tunnel.open audit row for the newly created tunnel', async () => {
    const NEW_TUNNEL_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-down',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([{ id: NEW_TUNNEL_ID }]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);
    vi.mocked(createViewerAccessToken).mockResolvedValueOnce('viewer-token-down');

    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(200);
    const descendantSessionId = vi.mocked(createViewerDescendantAccessToken).mock.calls[0]?.[1].sessionId;
    expect(descendantSessionId).toMatch(/^[0-9a-f-]{36}$/);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    // New tunnel created under viewer-token auth — actor is the session-bound owner.
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.open',
      resourceType: 'tunnel_session',
      resourceId: descendantSessionId,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID, type: 'vnc', via: 'downgrade_vnc' }));
  });
});

// ─── POST /tunnels/:id/http-ticket ───────────────────────────────────────────

describe('POST /tunnels/:id/http-ticket', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    rateLimiterMock.mockResolvedValue({
      allowed: true,
      remaining: 19,
      resetAt: new Date(Date.now() + 60_000),
    });
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('returns { ticket } for a session owner with a connectable tunnel', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('ticket');
  });

  describe('server-built url', () => {
    const hostEnv = () => {
      process.env.TUNNEL_ORIGIN_TEMPLATE = 'https://{id}.us.breezetunnel.test';
      process.env.TUNNEL_FRAME_ANCESTOR = 'https://app.breeze-app.test';
      __resetTunnelOriginConfigForTests();
    };
    const mint = async (query = '') => {
      vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
      vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
      return app.request(`/tunnels/${SESSION_ID}/http-ticket${query}`, { method: 'POST' });
    };

    beforeEach(() => {
      vi.mocked(isTunnelOriginEnabledForOrg).mockResolvedValue(true);
    });
    afterEach(() => {
      delete process.env.TUNNEL_ORIGIN_TEMPLATE;
      delete process.env.TUNNEL_FRAME_ANCESTOR;
      __resetTunnelOriginConfigForTests();
    });

    it('returns a path-mode url when host mode is off', async () => {
      const res = await mint();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ticket).toEqual({ ticket: 'ws-ticket-abc', expiresInSeconds: 60 });
      expect(body.url).toBe(`/api/v1/tunnel-http/${SESSION_ID}/?__bzt=ws-ticket-abc`);
      expect(body.mode).toBe('path');
    });

    it('returns the tunnel-origin enter url in host mode', async () => {
      hostEnv();
      const body = await (await mint()).json();
      expect(body.url).toBe(`https://${SESSION_ID}.us.breezetunnel.test/__bz/enter?t=ws-ticket-abc`);
      expect(body.mode).toBe('host');
      expect(isTunnelOriginEnabledForOrg).toHaveBeenCalledWith(ORG_ID);
    });

    it('falls back to path mode when the partner has not opted in', async () => {
      hostEnv();
      vi.mocked(isTunnelOriginEnabledForOrg).mockResolvedValue(false);
      const body = await (await mint()).json();
      expect(body.mode).toBe('path');
      expect(body.url).toBe(`/api/v1/tunnel-http/${SESSION_ID}/?__bzt=ws-ticket-abc`);
    });

    it('builds a new-tab url for ?mode=tab', async () => {
      hostEnv();
      const body = await (await mint('?mode=tab')).json();
      expect(body.url).toBe(`https://${SESSION_ID}.us.breezetunnel.test/__bz/enter?t=ws-ticket-abc&mode=tab`);
    });

    it('rejects an unknown mode', async () => {
      const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket?mode=popup`, { method: 'POST' });
      expect(res.status).toBe(400);
    });
  });

  it('returns 404 when the tunnel is not found', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('returns 403 when the caller is not the session owner', async () => {
    const otherUserSession = { ...sessionRecord, userId: 'other-user-id' };
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([otherUserSession]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('returns 400 when the tunnel is in a non-connectable state', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, status: 'disconnected' }]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('mints with sessionType tunnel-http and passes the 5-min TTL', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);

    await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });

    expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({
      sessionType: 'tunnel-http',
      ttlMs: 300_000,
      agentId: 'agent-of-the-session',
    }));
  });

  it('writes a tunnel.http_ticket.mint audit row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });

    expect(res.status).toBe(200);
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(expect.objectContaining({
      action: 'tunnel.http_ticket.mint',
      resourceType: 'tunnel_session',
      resourceId: SESSION_ID,
      orgId: ORG_ID,
      actorId: USER_ID,
      result: 'success',
    }));
    expect(audits[0].details).toEqual(expect.objectContaining({ deviceId: DEVICE_ID }));
  });

  // Absolute 12h cap (spec A.3-3): reject minting a fresh ticket for a row
  // past its lifetime, even if `status` still reads connectable — the
  // per-request enforcement lives in tunnelHttp.ts, this is the mint-time
  // backstop so a caller can't refresh past a session that should be dead.
  it('returns a coded 410 when the tunnel row is older than the 12h absolute cap', async () => {
    const expiredSession = {
      ...sessionRecord,
      createdAt: new Date(Date.now() - 13 * 60 * 60 * 1000), // 13h old
    };
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([expiredSession]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });

    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'session_expired');
    expect(createWsTicket).not.toHaveBeenCalled();
  });

  it('still mints a ticket for a row just under the 12h cap', async () => {
    const freshSession = {
      ...sessionRecord,
      createdAt: new Date(Date.now() - 11 * 60 * 60 * 1000), // 11h old
    };
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([freshSession]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);

    const res = await app.request(`/tunnels/${SESSION_ID}/http-ticket`, { method: 'POST' });

    expect(res.status).toBe(200);
  });
});

// ─── POST /tunnels — proxy scheme/skipTlsVerify persistence (#1916) ──────────

describe('POST /tunnels — proxy scheme/skipTlsVerify persistence', () => {
  let app: Hono;

  // Allowlist rule that permits any port on 10.0.0.0/8
  const destAllowlistRule = {
    id: 'r1r1r1r1-r1r1-4r1r-8r1r-r1r1r1r1r1r1',
    orgId: ORG_ID,
    direction: 'destination',
    enabled: true,
    pattern: '10.0.0.0/8:*',
  };

  // Return the non-audit values payload from the session insert call.
  // Mirrors auditCalls() but selects rows WITHOUT an `action` field.
  function sessionInsertValues(insertMock: any): any[] {
    const calls: any[] = [];
    const seen = new Set<any>();
    for (const result of insertMock.mock.results) {
      const chain = result.value;
      if (!chain?.values?.mock || seen.has(chain)) continue;
      seen.add(chain);
      for (const call of chain.values.mock.calls) {
        const arg = call[0];
        if (arg && typeof arg === 'object' && !('action' in arg)) calls.push(arg);
      }
    }
    return calls;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('persists resolved scheme + skipTlsVerify for an https proxy session', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)       // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any)                   // source-IP allowlist (no rules = allowed)
      .mockReturnValueOnce(makeSelectChain([destAllowlistRule]) as any)  // destination allowlist
      .mockReturnValueOnce(makeSelectChain([]) as any);                  // getActiveAllowlistPatterns
    const proxySession = { ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8443, scheme: 'https', skipTlsVerify: true };
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([proxySession]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        type: 'proxy',
        targetHost: '10.0.0.5',
        targetPort: 8443,
        scheme: 'https',
        skipTlsVerify: true,
      }),
    });

    expect(res.status).toBe(201);
    const sessionVals = sessionInsertValues(insertMock);
    expect(sessionVals).toHaveLength(1);
    expect(sessionVals[0]).toMatchObject({ scheme: 'https', skipTlsVerify: true });
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toEqual(expect.objectContaining({ scheme: 'https', skipTlsVerify: true }));
  });

  it('forces skipTlsVerify false when scheme is http', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)       // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any)                   // source-IP allowlist
      .mockReturnValueOnce(makeSelectChain([destAllowlistRule]) as any)  // destination allowlist
      .mockReturnValueOnce(makeSelectChain([]) as any);                  // getActiveAllowlistPatterns
    const proxySession = { ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 80, scheme: 'http', skipTlsVerify: false };
    const insertMock = vi.fn().mockReturnValue(makeAuditAwareInsertChain([proxySession]));
    vi.mocked(db.insert).mockImplementation(insertMock as any);

    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        type: 'proxy',
        targetHost: '10.0.0.5',
        targetPort: 80,
        scheme: 'http',
        skipTlsVerify: true, // should be normalized away
      }),
    });

    expect(res.status).toBe(201);
    const sessionVals = sessionInsertValues(insertMock);
    expect(sessionVals).toHaveLength(1);
    expect(sessionVals[0]).toMatchObject({ scheme: 'http', skipTlsVerify: false });
    const audits = auditCalls(insertMock);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toEqual(expect.objectContaining({ scheme: 'http', skipTlsVerify: false }));
  });
});

describe('GET /tunnels/:id — proxy viewer presence (gates cookie-less path-token auth)', () => {
  let app: Hono;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('marks the viewer present when the owner polls a live proxy tunnel', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord, type: 'proxy', status: 'active', lastActivityAt: new Date(),
    }]) as any);
    const res = await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(redisSetMock).toHaveBeenCalledWith(`tunnel-http:viewer:${SESSION_ID}`, '1', 'EX', expect.any(Number));
  });

  it('does not mark presence for a poll by someone other than the owner', async () => {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{
      ...sessionRecord, userId: 'another-user', type: 'proxy', status: 'active', lastActivityAt: new Date(),
    }]) as any);
    await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    expect(redisSetMock).not.toHaveBeenCalledWith(`tunnel-http:viewer:${SESSION_ID}`, expect.anything(), expect.anything(), expect.anything());
  });

  it('does not mark presence for a terminal or non-proxy tunnel', async () => {
    for (const row of [{ type: 'proxy', status: 'disconnected' }, { type: 'vnc', status: 'active' }]) {
      vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ ...sessionRecord, ...row, lastActivityAt: new Date() }]) as any);
      await app.request(`/tunnels/${SESSION_ID}`, { method: 'GET' });
    }
    expect(redisSetMock).not.toHaveBeenCalledWith(`tunnel-http:viewer:${SESSION_ID}`, expect.anything(), expect.anything(), expect.anything());
  });
});

// ─── Session clipboard policy on VNC tunnel responses (#8269) ────────────────
//
// The agent cannot filter the raw RFB stream, so the viewer gates VNC clipboard
// on the policy the API reports with the tunnel. The value must come from the
// same resolver the WebRTC path ships to the agent, never from client input.

describe('VNC tunnel responses carry the session clipboard policy (#8269)', () => {
  let app: Hono;
  // Tracks whether the resolver ran inside withSystemDbAccessContext: the
  // viewer-token / code-redemption routes have no request DB context, and a
  // contextless read sees zero rows under deny-default RLS (baseline policy).
  let systemDepth = 0;
  let resolvedInSystemContext: boolean[] = [];

  const ALLOW = { hostToViewer: true, viewerToHost: true };
  const DENY_PASTE = { hostToViewer: true, viewerToHost: false };
  const DENY_BOTH = { hostToViewer: false, viewerToHost: false };
  const policyWith = (clipboard: { hostToViewer: boolean; viewerToHost: boolean }) => ({
    clipboard,
    idleTimeoutMinutes: 30,
    maxSessionDurationHours: 8,
  });

  const vncCodeRecord = {
    tunnelId: SESSION_ID,
    deviceId: DEVICE_ID,
    orgId: ORG_ID,
    userId: USER_ID,
    email: 'test@example.com',
    expiresAt: Date.now() + 60_000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    systemDepth = 0;
    resolvedInSystemContext = [];
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => any) => {
      systemDepth++;
      try {
        return await fn();
      } finally {
        systemDepth--;
      }
    });
    resolveDesktopSessionPolicyMock.mockImplementation(async () => {
      resolvedInSystemContext.push(systemDepth > 0);
      return policyWith(ALLOW);
    });
    rateLimiterMock.mockResolvedValue({
      allowed: true,
      remaining: 19,
      resetAt: new Date(Date.now() + 60_000),
    });
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
    app.route('/vnc-exchange', vncExchangeRoutes);
    app.route('/vnc-viewer', vncViewerRoutes);
  });

  function primeVncCreate() {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)  // device lookup
      .mockReturnValueOnce(makeSelectChain([]) as any);              // source-IP allowlist
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([sessionRecord]) as any);
  }

  function primeExchange() {
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce(vncCodeRecord);
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    vi.mocked(createViewerAccessToken).mockResolvedValueOnce('viewer-token-xyz');
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
  }

  function primeDowngrade() {
    vi.mocked(verifyViewerAccessToken).mockResolvedValueOnce({
      sub: USER_ID,
      email: 'test@example.com',
      sessionId: SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti-clip',
      iat: 1_000,
      exp: 2_000,
      mfaSatisfied: true,
      assuranceAbsoluteExpiresAt: 2_000,
    });
    vi.mocked(db.select).mockReturnValueOnce(makeJoinedSelectChain([{
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      deviceStatus: 'online',
      agentId: 'agent-abc',
      userEmail: 'test@example.com',
    }]) as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([{ id: 'new-tunnel' }]) as any);
  }

  // --- POST /tunnels (tunnel create) ---

  it('POST /tunnels (vnc) returns the resolved clipboard policy for the tunnel device', async () => {
    primeVncCreate();
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.clipboard).toEqual(ALLOW);
    expect(body.id).toBe(SESSION_ID);
    expect(resolveDesktopSessionPolicyMock).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('POST /tunnels (vnc) reports a direction the policy blocks as false', async () => {
    primeVncCreate();
    resolveDesktopSessionPolicyMock.mockResolvedValueOnce(policyWith(DENY_PASTE));
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(201);
    expect((await res.json()).clipboard).toEqual(DENY_PASTE);
  });

  it('POST /tunnels (vnc) ignores a clipboard value supplied by the client', async () => {
    primeVncCreate();
    resolveDesktopSessionPolicyMock.mockResolvedValueOnce(policyWith(DENY_BOTH));
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc', clipboard: ALLOW }),
    });

    expect(res.status).toBe(201);
    expect((await res.json()).clipboard).toEqual(DENY_BOTH);
  });

  it('POST /tunnels (proxy) carries no clipboard policy and does not resolve one', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([{
        id: 'r2r2r2r2-r2r2-4r2r-8r2r-r2r2r2r2r2r2',
        orgId: ORG_ID,
        direction: 'destination',
        enabled: true,
        pattern: '10.0.0.0/8:*',
      }]) as any);
    vi.mocked(db.insert).mockReturnValue(
      makeAuditAwareInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }]) as any
    );
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('clipboard');
    expect(resolveDesktopSessionPolicyMock).not.toHaveBeenCalled();
  });

  // --- POST /vnc-exchange/:code (VNC deep link) ---

  it('POST /vnc-exchange/:code returns the clipboard policy, resolved in system DB context', async () => {
    primeExchange();
    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(200);
    expect((await res.json()).clipboard).toEqual(ALLOW);
    expect(resolveDesktopSessionPolicyMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(resolvedInSystemContext).toEqual([true]);
    // #13656 W3a1: the ticket can be bound to the agent's owner.
    expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-of-the-session' }));
  });

  it('POST /vnc-exchange/:code reports a policy that blocks both directions', async () => {
    primeExchange();
    resolveDesktopSessionPolicyMock.mockResolvedValueOnce(policyWith(DENY_BOTH));
    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(200);
    expect((await res.json()).clipboard).toEqual(DENY_BOTH);
  });

  // --- POST /vnc-viewer/downgrade-to-vnc (WebRTC → VNC) ---

  it('POST /vnc-viewer/downgrade-to-vnc returns the clipboard policy, resolved in system DB context', async () => {
    primeDowngrade();
    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).clipboard).toEqual(ALLOW);
    expect(resolveDesktopSessionPolicyMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(resolvedInSystemContext).toEqual([true]);
    expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-abc' }));
  });

  it('POST /vnc-viewer/downgrade-to-vnc reports a direction the policy blocks as false', async () => {
    primeDowngrade();
    resolveDesktopSessionPolicyMock.mockResolvedValueOnce(policyWith({ hostToViewer: false, viewerToHost: true }));
    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).clipboard).toEqual({ hostToViewer: false, viewerToHost: true });
  });

  // --- Resolution failure: error out before any side effect, never a response
  //     without the policy (the viewer would treat that as off, but a later
  //     fail-open catch must not slip past these). ---

  it('POST /tunnels (vnc) resolves the policy before creating the tunnel', async () => {
    primeVncCreate();
    resolveDesktopSessionPolicyMock.mockRejectedValueOnce(new Error('pool exhausted'));
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'vnc' }),
    });

    expect(res.status).toBe(500);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('POST /vnc-exchange/:code resolves the policy from the tunnel row before minting credentials', async () => {
    const OTHER_DEVICE_ID = 'abababab-abab-4bab-8bab-abababababab';
    vi.mocked(consumeVncConnectCode).mockResolvedValueOnce({ ...vncCodeRecord, deviceId: OTHER_DEVICE_ID });
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([sessionRecord]) as any);
    resolveDesktopSessionPolicyMock.mockRejectedValueOnce(new Error('pool exhausted'));
    const res = await app.request('/vnc-exchange/valid-code', { method: 'POST' });

    expect(res.status).toBe(500);
    expect(resolveDesktopSessionPolicyMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(createWsTicket).not.toHaveBeenCalled();
    expect(createViewerAccessToken).not.toHaveBeenCalled();
  });

  it('POST /vnc-viewer/downgrade-to-vnc resolves the policy before creating the tunnel', async () => {
    primeDowngrade();
    resolveDesktopSessionPolicyMock.mockRejectedValueOnce(new Error('pool exhausted'));
    const res = await app.request('/vnc-viewer/downgrade-to-vnc', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(500);
    expect(db.insert).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(createWsTicket).not.toHaveBeenCalled();
  });
});

describe('Tunnel destination and source rules (IPv4 and IPv6)', () => {
  let app: Hono;
  const RULE_ID = 'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2';

  function rigInsertCapture(returned: any) {
    const valuesSpy = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([returned]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesSpy } as any);
    return valuesSpy;
  }

  function postProxyTunnel(targetHost: string, targetPort: number) {
    return app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost, targetPort }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    app = new Hono();
    app.route('/tunnels', tunnelRoutes);
  });

  it('opens a proxy tunnel to an IPv6 target permitted by an IPv6 destination rule', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'destination', enabled: true, siteId: null, pattern: '2001:db8::/32:443' }]) as any);
    vi.mocked(db.insert).mockReturnValue(
      makeAuditAwareInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '2001:db8::10', targetPort: 443 }]) as any,
    );

    const res = await postProxyTunnel('2001:db8::10', 443);

    expect(res.status).toBe(201);
  });

  it('refuses an IPv6 target outside the IPv6 destination rule', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'destination', enabled: true, siteId: null, pattern: '2001:db8::/32:443' }]) as any);

    const res = await postProxyTunnel('2001:db9::10', 443);

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each(['::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', 'fe80::1'])(
    'refuses %s as a blocked target even when a rule would permit it',
    async (targetHost) => {
      vi.mocked(db.select)
        .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
        .mockReturnValueOnce(makeSelectChain([]) as any)
        .mockReturnValueOnce(makeSelectChain([{ direction: 'destination', enabled: true, siteId: null, pattern: '::/0:*' }]) as any);

      const res = await postProxyTunnel(targetHost, 8080);

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/Target blocked/);
      expect(db.insert).not.toHaveBeenCalled();
    },
  );

  it('admits a client whose address matches an IPv6 source rule', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'source', enabled: true, siteId: null, pattern: '::/0' }]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'destination', enabled: true, siteId: null, pattern: '10.0.0.0/8:*' }]) as any);
    vi.mocked(db.insert).mockReturnValue(
      makeAuditAwareInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }]) as any,
    );

    vi.mocked(getTrustedClientIp).mockReturnValue('2001:db8::77');
    const res = await app.request('/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, type: 'proxy', targetHost: '10.0.0.5', targetPort: 8080 }),
    });

    expect(res.status).toBe(201);
    vi.mocked(getTrustedClientIp).mockReturnValue('127.0.0.1');
  });

  it('refuses a client outside every IPv6 source rule', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'source', enabled: true, siteId: null, pattern: '2001:db8::/32' }]) as any);
    vi.mocked(getTrustedClientIp).mockReturnValue('2001:db9::77');

    const res = await postProxyTunnel('10.0.0.5', 8080);

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/Source IP/);
    vi.mocked(getTrustedClientIp).mockReturnValue('127.0.0.1');
  });

  it('refuses an IPv4 client when the only source rule is IPv6', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'source', enabled: true, siteId: null, pattern: '::/0' }]) as any);
    vi.mocked(getTrustedClientIp).mockReturnValue('198.51.100.7');

    const res = await postProxyTunnel('10.0.0.5', 8080);

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/Source IP/);
    vi.mocked(getTrustedClientIp).mockReturnValue('127.0.0.1');
  });

  it('refuses an IPv4 target when the only destination rule is IPv6', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([{ direction: 'destination', enabled: true, siteId: null, pattern: '::/0:*' }]) as any);

    const res = await postProxyTunnel('10.0.0.5', 8080);

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/allowlist/);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each(['2001:db8::/129:443', 'host.example:443', '2001:db8::/32:', '2001:db8::5/32:443', '10.0.0.1:+80'])(
    'POST /allowlist refuses the destination pattern %s',
    async (pattern) => {
      const valuesSpy = rigInsertCapture({ id: RULE_ID });
      const res = await app.request('/tunnels/allowlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction: 'destination', pattern }),
      });
      expect(res.status).toBe(400);
      expect(valuesSpy).not.toHaveBeenCalled();
    },
  );

  it('POST /allowlist refuses a source pattern that carries a port', async () => {
    const valuesSpy = rigInsertCapture({ id: RULE_ID });
    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'source', pattern: '198.51.100.0/24:443' }),
    });
    expect(res.status).toBe(400);
    expect(valuesSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['destination', '2001:db8::/32:80-443'],
    ['source', '2001:db8::/48'],
  ])('POST /allowlist stores the %s pattern %s', async (direction, pattern) => {
    const valuesSpy = rigInsertCapture({ id: RULE_ID, orgId: ORG_ID, direction, pattern });
    const res = await app.request('/tunnels/allowlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction, pattern }),
    });
    expect(res.status).toBe(201);
    expect(valuesSpy.mock.calls[0]![0]).toEqual(expect.objectContaining({ pattern }));
  });

  function rigExistingRule(existing: Record<string, unknown>) {
    vi.mocked(db.select).mockReturnValueOnce(makeSelectChain([{ id: RULE_ID, orgId: ORG_ID, siteId: null, ...existing }]) as any);
    const set = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: RULE_ID, ...existing }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set } as any);
    vi.mocked(db.insert).mockReturnValue(makeAuditAwareInsertChain([]) as any);
    return set;
  }

  it('PUT /allowlist/:id refuses an invalid replacement pattern', async () => {
    const set = rigExistingRule({ direction: 'destination', pattern: '10.0.0.0/8:*', enabled: true });
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pattern: '2001:db8::/129:443' }),
    });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it('PUT /allowlist/:id refuses to enable a stored rule that does not parse', async () => {
    const set = rigExistingRule({ direction: 'destination', pattern: '2001:db8::5/32:443', enabled: false });
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it('PUT /allowlist/:id still lets an administrator disable or describe a stored rule that does not parse', async () => {
    const set = rigExistingRule({ direction: 'destination', pattern: '2001:db8::5/32:443', enabled: true });
    const res = await app.request(`/tunnels/allowlist/${RULE_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, description: 'retired' }),
    });
    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, description: 'retired' }));
  });

  it('POST /proxy-connect writes a single-address /128 rule for an IPv6 asset', async () => {
    const ASSET_ID = 'a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a8';
    vi.mocked(db.select)
      .mockReturnValueOnce(makeSelectChain([onlineDevice]) as any)
      .mockReturnValueOnce(makeSelectChain([{ id: ASSET_ID, orgId: ORG_ID, siteId: DEVICE_SITE_ID, ipAddress: '2001:db8::20' }]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any)
      .mockReturnValueOnce(makeSelectChain([]) as any);
    const insertedRule = { id: RULE_ID, orgId: ORG_ID, siteId: DEVICE_SITE_ID, direction: 'destination', pattern: '2001:db8::20/128:8080', enabled: true };
    const ruleValues = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([insertedRule]) });
    vi.mocked(db.insert)
      .mockReturnValueOnce({ values: ruleValues } as any)
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any)
      .mockReturnValueOnce(makeInsertChain([{ ...sessionRecord, type: 'proxy', targetHost: '2001:db8::20', targetPort: 8080 }]) as any)
      .mockReturnValueOnce(makeAuditAwareInsertChain([]) as any);

    const res = await app.request('/tunnels/proxy-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID, discoveredAssetId: ASSET_ID, port: 8080, scheme: 'http', skipTlsVerify: false }),
    });

    expect(res.status).toBe(201);
    expect(ruleValues.mock.calls[0]![0]).toEqual(expect.objectContaining({ pattern: '2001:db8::20/128:8080' }));
  });
});
