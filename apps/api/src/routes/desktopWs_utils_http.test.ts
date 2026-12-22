import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  revokeViewerSessionMock,
  persistDesktopFinalizationIntentMock,
  finalizeDesktopSessionOnceMock,
  partnerTrustModeMock,
  partnerIdForDeviceMock,
  evaluateCapabilityMock,
  unresolvedPartnerDecisionMock,
  authorizeLiveRemoteSessionAccessMock,
} = vi.hoisted(() => {
  const revokeViewerSessionMock = vi.fn(async (_sessionId: string) => undefined);
  return {
    revokeViewerSessionMock,
    persistDesktopFinalizationIntentMock: vi.fn(async ({ finalization }: any) => ({
      input: finalization,
      canonicalPayload: JSON.stringify(finalization),
      payloadSha256: 'd'.repeat(64),
    })),
    finalizeDesktopSessionOnceMock: vi.fn(async (input: { sessionId: string }) => {
      await revokeViewerSessionMock(input.sessionId);
      return 'finalized' as const;
    }),
    partnerTrustModeMock: vi.fn((): 'off' | 'shadow' | 'enforce' => 'off'),
    partnerIdForDeviceMock: vi.fn(),
    evaluateCapabilityMock: vi.fn(),
    unresolvedPartnerDecisionMock: vi.fn(),
    authorizeLiveRemoteSessionAccessMock: vi.fn(),
  };
});

// -------------------------------------------------------------------
// Mocks — must be declared before any import that triggers the modules
// -------------------------------------------------------------------

// Existing route cases exercise the non-isolated ICE plan.
vi.mock('./remote/desktopRelayPolicy', async () => {
  const { getIceServers } = await import('./remote/helpers');
  return {
    resolveDesktopIcePlan: async (_deviceId: string, scope: import('./remote/helpers').TurnCredentialScope) => ({
      ok: true,
      relayOnly: false,
      iceServers: getIceServers(scope),
    }),
  };
});

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn()
  }
}));

vi.mock('../db/schema', () => ({
  remoteSessions: { id: 'remoteSessions.id', deviceId: 'remoteSessions.deviceId', status: 'remoteSessions.status' },
  devices: { id: 'devices.id' },
  users: { id: 'users.id', status: 'users.status' },
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {}
}));

vi.mock('../services/remoteSessionAuth', () => ({
  createWsTicket: vi.fn(),
  createLegacyViewerCompatibilityWsTicket: vi.fn(),
  consumeWsTicket: vi.fn(),
  consumeDesktopConnectCode: vi.fn(),
  getViewerAccessTokenExpirySeconds: vi.fn(() => 900)
}));

vi.mock('../config/partnerTrustMode', () => ({
  partnerTrustMode: partnerTrustModeMock,
}));

vi.mock('../services/partnerTrust', () => ({
  partnerIdForDevice: partnerIdForDeviceMock,
  evaluateCapability: evaluateCapabilityMock,
  unresolvedPartnerDecision: unresolvedPartnerDecisionMock,
  trustDenyBody: vi.fn((decision, reviewRequested) => ({
    error: decision.code,
    capability: decision.capability,
    reason: decision.reason,
    reviewRequested,
    meetingUrl: null,
  })),
}));

// The previewable list is pinned here so these cases do not depend on which keys ship as previewable.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits'] as const),
  };
});

vi.mock('../services/jwt', () => ({
  createViewerAccessToken: vi.fn(async () => 'mock-access-token-xyz'),
  verifyViewerAccessToken: vi.fn()
}));

vi.mock('../services/viewerTokenRevocation', () => ({
  isViewerJtiRevoked: vi.fn(async () => false),
  isViewerSessionRevoked: vi.fn(async () => false),
  revokeViewerSession: revokeViewerSessionMock,
}));

vi.mock('../services/desktopSessionFinalization', () => ({
  persistDesktopFinalizationIntent: persistDesktopFinalizationIntentMock,
  finalizeDesktopSessionOnce: finalizeDesktopSessionOnceMock,
}));

vi.mock('../jobs/desktopSessionFinalizationWorker', () => ({
  enqueueDesktopSessionFinalization: vi.fn(async ({
    sessionId,
    finalizationId,
  }: {
    sessionId: string;
    finalizationId: string;
  }) => ({
    acknowledged: true as const,
    jobId: `desktop-finalize-${sessionId}-${finalizationId}`,
  })),
}));

vi.mock('../services/desktopSessionStop', () => ({
  ensureDesktopStreamStopped: vi.fn(async ({ finalizationId }: {
    finalizationId: string;
  }) => ({
    state: 'pending',
    commandId: finalizationId,
    reason: 'delivery_unacknowledged',
  })),
}));

vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true)
}));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn().mockResolvedValue({ allowed: true }),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  })),
}));

vi.mock('../services/remoteRevocationLease', () => ({
  AGENT_UPGRADE_REQUIRED_CODE: 'agent_upgrade_required',
  AGENT_UPGRADE_REQUIRED_MESSAGE: 'agent update required',
  prepareRevocationLeaseForStart: vi.fn(async () => ({
    ok: true,
    lease: {
      token: 'lease-token',
      expiresAt: 1_000_060_000,
      hardDeadline: 1_000_600_000,
      renewEverySec: 25,
      graceSec: 90,
    },
  })),
  renewRevocationLease: vi.fn(async () => ({
    status: 'renewed',
    expiresAt: 1_000_060_000,
    hardDeadline: 1_000_600_000,
    renewEverySec: 25,
    graceSec: 90,
  })),
}));

vi.mock('../services/remoteWsAuthorization', () => ({
  authorizeConsumedRemoteWsTicket: vi.fn(),
  authorizeLiveRemoteSessionAccess: authorizeLiveRemoteSessionAccessMock,
}));

// -------------------------------------------------------------------
// Imports (after mocks)
// -------------------------------------------------------------------
import { db } from '../db';
import {
  consumeWsTicket,
  consumeDesktopConnectCode,
  createLegacyViewerCompatibilityWsTicket,
  createWsTicket,
  getViewerAccessTokenExpirySeconds,
} from '../services/remoteSessionAuth';
import { createViewerAccessToken, verifyViewerAccessToken } from '../services/jwt';
import { partnerFeaturePreviews } from '../db/schema/partnerFeaturePreviews';
import { __resetPartnerFeaturePreviewCacheForTests } from '../services/partnerFeaturePreviews';
import { evaluateCapability, partnerIdForDevice, unresolvedPartnerDecision } from '../services/partnerTrust';
import {
  isViewerJtiRevoked,
  isViewerSessionRevoked,
  revokeViewerSession,
} from '../services/viewerTokenRevocation';
import { sendCommandToAgent, isAgentConnected } from './agentWs';
import { renewRevocationLease } from '../services/remoteRevocationLease';
import {
  handleDesktopFrame,
  registerDesktopFrameCallback,
  unregisterDesktopFrameCallback,
  createDesktopWsRoutes,
  isDesktopSessionOwnedByAgent,
  getActiveDesktopSessionCount,
  __createDesktopSharedLeasesForTest,
  __resetDesktopWsForTest,
} from './desktopWs';

// -------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const AGENT_ID = 'agent-xyz';

// Use a unique user ID per successful onOpen to avoid the in-memory
// rate limiter (10 connections per user per 60s) blocking later tests.
let userIdCounter = 0;
function nextUserId(): string {
  userIdCounter += 1;
  return `44444444-4444-4444-8444-${userIdCounter.toString().padStart(12, '0')}`;
}

function wsMock() {
  return {
    send: vi.fn(),
    close: vi.fn()
  };
}

function mockSelectChain(result: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result)
      }),
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(result)
        })
      })
    })
  } as any;
}

function mockUpdateNoReturn() {
  return {
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined)
    })
  } as any;
}

/**
 * Capture the WS handler factory returned by createDesktopWsRoutes.
 */
function captureWsHandlers(sessionId: string, ticket?: string) {
  let capturedFactory: any;

  const upgradeWebSocket = vi.fn((factory: any) => {
    capturedFactory = factory;
    return (_c: any, _next: any) => {};
  });

  createDesktopWsRoutes(upgradeWebSocket, {
    sharedLeases: __createDesktopSharedLeasesForTest(),
  });

  const fakeContext = {
    req: {
      param: vi.fn((key: string) => (key === 'id' ? sessionId : undefined)),
      query: vi.fn((key: string) => (key === 'ticket' ? ticket : undefined)),
      header: vi.fn(() => undefined)
    }
  };

  return capturedFactory(fakeContext);
}

/**
 * Set up database + auth mocks so that onOpen succeeds.
 * Uses a unique user ID each time to avoid the in-memory rate limiter.
 */
function setupSuccessfulValidation() {
  const userId = nextUserId();

  const ticketRecord = {
    ok: true as const,
    sessionId: SESSION_ID,
    sessionType: 'desktop' as const,
    userId,
    expiresAt: Date.now() + 60_000
  };

  vi.mocked(consumeWsTicket).mockResolvedValue(ticketRecord);

  const user = { id: userId, status: 'active' };
  const session = {
    id: SESSION_ID,
    type: 'desktop',
    userId,
    status: 'pending',
    deviceId: DEVICE_ID
  };
  const device = {
    id: DEVICE_ID,
    agentId: AGENT_ID,
    hostname: 'test-host',
    osType: 'windows',
    status: 'online',
    orgId: ORG_ID,
  };

  vi.mocked(db.select).mockReset();
  vi.mocked(db.select)
    .mockReturnValueOnce(mockSelectChain([user]))
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ session, device }])
          })
        })
      })
    } as any);

  vi.mocked(isAgentConnected).mockReturnValue(true);
  vi.mocked(sendCommandToAgent).mockReturnValue(true);
  vi.mocked(db.update).mockReturnValue(mockUpdateNoReturn() as any);

  return { userId };
}

/**
 * Build the Hono app with the desktop WS routes mounted (for HTTP endpoint tests)
 */
function buildApp() {
  const upgradeWebSocket = vi.fn((_factory: any) => {
    return (_c: any, _next: any) => {};
  });
  return createDesktopWsRoutes(upgradeWebSocket);
}

function liveDesktopAccess(userId: string, email = 'test@example.com') {
  return {
    ok: true as const,
    user: { id: userId, email, status: 'active', partnerId: null },
    session: {
      id: SESSION_ID,
      type: 'desktop',
      userId,
      status: 'pending',
      deviceId: DEVICE_ID,
      orgId: ORG_ID,
    },
    device: {
      id: DEVICE_ID,
      agentId: AGENT_ID,
      hostname: 'test-host',
      osType: 'windows',
      status: 'online',
      orgId: ORG_ID,
      siteId: 'site-a',
    },
  };
}

// -------------------------------------------------------------------
// Tests
// -------------------------------------------------------------------


describe('desktopWs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued once-values; a select chain a case queued but never used must
    // not reach the next case (the connect exchange reads preview grants).
    vi.mocked(db.select).mockReset();
    partnerTrustModeMock.mockReturnValue('off');
    partnerIdForDeviceMock.mockResolvedValue(null);
    authorizeLiveRemoteSessionAccessMock.mockImplementation(async ({ userId }) => liveDesktopAccess(userId));
    __resetDesktopWsForTest();
    __resetPartnerFeaturePreviewCacheForTests();
  });

  // ==========================================
  // Exported utility functions
  // ==========================================

  describe('handleDesktopFrame', () => {
    it('invokes registered callback with frame data', () => {
      const cb = vi.fn();
      registerDesktopFrameCallback('desk-1', cb);

      const frameData = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]); // JPEG header bytes
      handleDesktopFrame('desk-1', frameData);

      expect(cb).toHaveBeenCalledWith(frameData);
      unregisterDesktopFrameCallback('desk-1');
    });

    it('does nothing when no callback is registered', () => {
      // Should not throw
      handleDesktopFrame('nonexistent', new Uint8Array([1, 2, 3]));
    });
  });

  describe('registerDesktopFrameCallback / unregisterDesktopFrameCallback', () => {
    it('replaces a previously registered callback', () => {
      const cb1 = vi.fn();
      const cb2 = vi.fn();
      registerDesktopFrameCallback('desk-2', cb1);
      registerDesktopFrameCallback('desk-2', cb2);

      const data = new Uint8Array([0x01]);
      handleDesktopFrame('desk-2', data);

      expect(cb1).not.toHaveBeenCalled();
      expect(cb2).toHaveBeenCalledWith(data);
      unregisterDesktopFrameCallback('desk-2');
    });

    it('unregisters callback so subsequent frames are dropped', () => {
      const cb = vi.fn();
      registerDesktopFrameCallback('desk-3', cb);
      unregisterDesktopFrameCallback('desk-3');
      handleDesktopFrame('desk-3', new Uint8Array([0x01]));
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('getActiveDesktopSessionCount', () => {
    it('returns zero when no sessions exist', () => {
      expect(getActiveDesktopSessionCount()).toBe(0);
    });
  });

  describe('isDesktopSessionOwnedByAgent', () => {
    it('returns false for non-existent session', () => {
      expect(isDesktopSessionOwnedByAgent('no-such', 'some-agent')).toBe(false);
    });
  });

  // ==========================================
  // POST /connect/exchange (HTTP endpoint)
  // ==========================================

  describe('POST /connect/exchange', () => {
    it('returns 401 when connect code is invalid', async () => {
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue(null);

      const app = buildApp();
      const res = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'bad-code' })
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toContain('Invalid or expired');
    });

    it('returns 401 when code sessionId does not match', async () => {
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: 'other-session',
        userId: 'user-1',
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000
      });

      const app = buildApp();
      const res = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'code-wrong-session' })
      });

      expect(res.status).toBe(401);
    });

    it('returns 401 when session type is not desktop', async () => {
      const userId = 'user-wrong-type';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000
      });

      authorizeLiveRemoteSessionAccessMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        reason: 'session_missing',
      });

      const app = buildApp();
      const res = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'code-wrong-type' })
      });

      expect(res.status).toBe(401);
    });

    it('returns 400 when session status is not connectable', async () => {
      const userId = 'user-disconnected';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000
      });

      authorizeLiveRemoteSessionAccessMock.mockResolvedValueOnce({
        ok: false,
        status: 403,
        reason: 'session_inactive',
      });

      const app = buildApp();
      const res = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'code-disconnected' })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('not available');
    });

    it('returns access token on successful exchange', async () => {
      const userId = 'user-success';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000
      });

      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending'
      }]));

      vi.mocked(createViewerAccessToken).mockResolvedValue('mock-access-token-xyz');
      vi.mocked(getViewerAccessTokenExpirySeconds).mockReturnValue(900);

      const app = buildApp();
      const res = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'valid-code' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.accessToken).toBe('mock-access-token-xyz');
      expect(body.expiresInSeconds).toBe(900);
    });

    describe('previewFeatures on the exchange response', () => {
      const exchange = async (code: string) => {
        const userId = 'user-preview';
        vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
          sessionId: SESSION_ID,
          userId,
          email: 'test@example.com',
          expiresAt: Date.now() + 60_000,
        });
        vi.mocked(createViewerAccessToken).mockResolvedValue('mock-access-token-xyz');
        vi.mocked(getViewerAccessTokenExpirySeconds).mockReturnValue(900);
        return buildApp().request('/connect/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: SESSION_ID, code }),
        });
      };

      // Preview grants per partner, as the partner_feature_previews table would hold them.
      let grantsByPartner: Record<string, string[]>;

      beforeEach(() => {
        grantsByPartner = {};
        vi.mocked(db.select).mockImplementation((() => ({
          from: (table: unknown) => {
            if (table !== partnerFeaturePreviews) throw new Error('unexpected table read');
            return {
              where: async () => {
                const partnerId = await partnerIdForDeviceMock.mock.results.at(-1)?.value;
                return (grantsByPartner[partnerId as string] ?? []).map((featureKey) => ({
                  featureKey,
                  reason: 'Trying a preview',
                  enabledBy: null,
                  enabledAt: new Date('2026-12-08T00:00:00Z'),
                }));
              },
            };
          },
        })) as any);
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      // Viewers 0.132.x and 0.133.0 show the display picker only when the answer lists this key,
      // so it is there whatever is previewed (#15033).
      const ALWAYS = 'remote_multi_monitor';

      it('lists remote_multi_monitor when nothing is previewed', async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
        const res = await exchange('valid-code');
        expect(res.status).toBe(200);
        expect((await res.json()).previewFeatures).toEqual([ALWAYS]);
      });

      it("adds the previews granted to the device's partner", async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
        grantsByPartner = { 'partner-a': ['asset_circuits'] };
        partnerIdForDeviceMock.mockResolvedValue('partner-a');
        const res = await exchange('valid-code');
        expect(res.status).toBe(200);
        expect((await res.json()).previewFeatures).toEqual([ALWAYS, 'asset_circuits']);
        expect(partnerIdForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
      });

      it("leaves out another partner's previews", async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
        grantsByPartner = { 'partner-a': ['asset_circuits'] };
        partnerIdForDeviceMock.mockResolvedValue('partner-b');
        const res = await exchange('valid-code');
        expect(res.status).toBe(200);
        expect((await res.json()).previewFeatures).toEqual([ALWAYS]);
        expect(partnerIdForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
      });

      it("falls back to the server list when the device's partner cannot be read", async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'device_compare');
        grantsByPartner = { 'partner-a': ['asset_circuits'] };
        partnerIdForDeviceMock.mockRejectedValue(new Error('database unavailable'));
        const res = await exchange('valid-code');
        expect(res.status).toBe(200);
        expect((await res.json()).previewFeatures).toEqual([ALWAYS, 'device_compare']);
        expect(partnerIdForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
      });

      it('lists it once when a stored grant and BREEZE_PREVIEW_FEATURES still name it', async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'remote_multi_monitor,device_compare');
        grantsByPartner = { 'partner-a': ['remote_multi_monitor'] };
        partnerIdForDeviceMock.mockResolvedValue('partner-a');
        const res = await exchange('valid-code');
        expect(res.status).toBe(200);
        expect((await res.json()).previewFeatures).toEqual([ALWAYS, 'device_compare']);
      });

      it('leaves error responses without the field', async () => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'device_compare');
        vi.mocked(consumeDesktopConnectCode).mockResolvedValue(null);
        const res = await buildApp().request('/connect/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: SESSION_ID, code: 'bad-code' }),
        });
        expect(res.status).toBe(401);
        expect(await res.json()).not.toHaveProperty('previewFeatures');
      });
    });

    it('does not mint a viewer bearer after the code owner loses site access', async () => {
      const userId = 'user-site-revoked';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      authorizeLiveRemoteSessionAccessMock.mockResolvedValueOnce({
        ok: false,
        status: 403,
        reason: 'site_denied',
      });

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'revoked-site-code' }),
      });

      expect(res.status).toBe(403);
      expect(createViewerAccessToken).not.toHaveBeenCalled();
      expect(partnerIdForDevice).not.toHaveBeenCalled();
    });

    it('returns 403 without issuing a token when probation denies ticket exchange', async () => {
      const userId = 'user-probation';
      partnerTrustModeMock.mockReturnValue('enforce');
      vi.mocked(partnerIdForDevice).mockResolvedValue('partner-1');
      vi.mocked(evaluateCapability).mockResolvedValue({
        allow: false,
        code: 'TRUST_PROBATION',
        capability: 'remote_control',
        reason: 'Partner is in trust probation',
      });
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending',
        deviceId: DEVICE_ID,
      }]));

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'probation-code' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'TRUST_PROBATION' });
      expect(evaluateCapability).toHaveBeenCalledWith('remote_control', {
        partnerId: 'partner-1',
        deviceId: DEVICE_ID,
        userId,
        detail: { stage: 'ticket', kind: 'desktop' },
      });
      expect(createViewerAccessToken).not.toHaveBeenCalled();
    });

    it('keeps trusted ticket exchange behavior unchanged under enforce mode', async () => {
      const userId = 'user-trusted';
      partnerTrustModeMock.mockReturnValue('enforce');
      vi.mocked(partnerIdForDevice).mockResolvedValue('partner-1');
      vi.mocked(evaluateCapability).mockResolvedValue({ allow: true });
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      // The session comes from the live authorization; the only database read is the preview grants.
      vi.mocked(db.select).mockImplementation((() => ({ from: () => ({ where: async () => [] }) })) as any);

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'trusted-code' }),
      });

      expect(res.status).toBe(200);
      expect(createViewerAccessToken).toHaveBeenCalledOnce();
    });

    it('does not run the trust check when trust mode is off', async () => {
      const userId = 'user-mode-off';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending',
        deviceId: DEVICE_ID,
      }]));

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'mode-off-code' }),
      });

      expect(res.status).toBe(200);
      // The device's partner is read once, for its preview features.
      expect(evaluateCapability).not.toHaveBeenCalled();
      expect(unresolvedPartnerDecision).not.toHaveBeenCalled();
    });

    it('returns 403 TRUST_RESTRICTED without issuing a token when the device partner cannot be resolved under enforce', async () => {
      const userId = 'user-unresolved-enforce';
      partnerTrustModeMock.mockReturnValue('enforce');
      vi.mocked(partnerIdForDevice).mockResolvedValue(null);
      vi.mocked(unresolvedPartnerDecision).mockResolvedValue({
        allow: false,
        code: 'TRUST_RESTRICTED',
        capability: 'remote_control',
        reason: 'partner_unresolved',
      });
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending',
        deviceId: DEVICE_ID,
      }]));

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'unresolved-partner-code' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'TRUST_RESTRICTED' });
      expect(unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
      expect(createViewerAccessToken).not.toHaveBeenCalled();
    });

    it('issues a token under shadow when the device partner cannot be resolved', async () => {
      const userId = 'user-unresolved-shadow';
      partnerTrustModeMock.mockReturnValue('shadow');
      vi.mocked(partnerIdForDevice).mockResolvedValue(null);
      vi.mocked(unresolvedPartnerDecision).mockResolvedValue({ allow: true });
      vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000,
      });
      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending',
        deviceId: DEVICE_ID,
      }]));

      const res = await buildApp().request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, code: 'unresolved-partner-shadow-code' }),
      });

      expect(res.status).toBe(200);
      expect(unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
      expect(createViewerAccessToken).toHaveBeenCalledOnce();
    });

    it('rejects a re-exchange of a consumed connect code (no re-exchange cache)', async () => {
      // Security: the connect code is strictly single-use. There is no
      // server-side cache that would let a second call within a TTL window
      // return the same token. Clients must guard against React strict-mode
      // double-fire on their own side (see DesktopViewer.tsx exchangeFiredRef).
      const userId = 'user-no-cache';
      vi.mocked(consumeDesktopConnectCode).mockResolvedValueOnce({
        sessionId: SESSION_ID,
        userId,
        email: 'test@example.com',
        expiresAt: Date.now() + 60_000
      });

      vi.mocked(db.select).mockReturnValueOnce(mockSelectChain([{
        id: SESSION_ID,
        userId,
        type: 'desktop',
        status: 'pending'
      }]));

      vi.mocked(createViewerAccessToken).mockResolvedValue('first-token');
      vi.mocked(getViewerAccessTokenExpirySeconds).mockReturnValue(900);

      const app = buildApp();
      const body = { sessionId: SESSION_ID, code: 'dup-code' };

      // First call — consumes the code, issues a token.
      const res1 = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      expect(res1.status).toBe(200);
      const json1 = await res1.json();
      expect(json1.accessToken).toBe('first-token');

      // Second call — `consumeDesktopConnectCode` is atomic, so a replay
      // gets back `null` and the endpoint must return 401. No cache means
      // a stolen one-time code is useless once the legit client used it.
      vi.mocked(consumeDesktopConnectCode).mockResolvedValueOnce(null);

      const res2 = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      expect(res2.status).toBe(401);
      const json2 = await res2.json();
      expect(json2.error).toContain('Invalid or expired');
    });

    it('validates required fields via Zod', async () => {
      const app = buildApp();

      // Missing sessionId
      const res1 = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'some-code' })
      });
      expect(res1.status).toBe(400);

      // Missing code
      const res2 = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID })
      });
      expect(res2.status).toBe(400);

      // Empty strings
      const res3 = await app.request('/connect/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: '', code: '' })
      });
      expect(res3.status).toBe(400);
    });

    describe('exchangeOrigin attribution and caching (#9557 W4)', () => {
      const DASHBOARD_ORIGIN = 'https://breeze.example.com';

      function primeCode(userId: string) {
        vi.mocked(consumeDesktopConnectCode).mockResolvedValue({
          sessionId: SESSION_ID,
          userId,
          email: 'test@example.com',
          expiresAt: Date.now() + 60_000,
        });
      }

      function exchange(headers: Record<string, string> = {}) {
        return buildApp().request('/connect/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ sessionId: SESSION_ID, code: 'any-code' }),
        });
      }

      beforeEach(() => {
        vi.stubEnv('PUBLIC_APP_URL', DASHBOARD_ORIGIN);
        vi.stubEnv('DASHBOARD_URL', '');
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it.each([
        ['the dashboard origin', DASHBOARD_ORIGIN, 'browser'],
        ['the Tauri macOS/Linux origin', 'tauri://localhost', 'viewer'],
        ['the Tauri Windows origin', 'http://tauri.localhost', 'viewer'],
        ['no Origin header', undefined, 'unknown'],
        ['the opaque origin "null"', 'null', 'unknown'],
        ['a foreign origin', 'https://evil.example.net', 'unknown'],
      ] as const)('mints the viewer token labelled for %s, and the exchange succeeds either way', async (_label, origin, expected) => {
        primeCode('user-origin');

        const res = await exchange(origin ? { Origin: origin } : {});

        expect(res.status).toBe(200);
        expect(createViewerAccessToken).toHaveBeenCalledWith(expect.objectContaining({
          sub: 'user-origin',
          sessionId: SESSION_ID,
          exchangeOrigin: expected,
        }));
      });

      it('marks a successful exchange no-store', async () => {
        primeCode('user-nostore');

        const res = await exchange({ Origin: DASHBOARD_ORIGIN });

        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      });

      it('marks a rejected code no-store', async () => {
        vi.mocked(consumeDesktopConnectCode).mockResolvedValue(null);

        const res = await exchange();

        expect(res.status).toBe(401);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      });

      it('marks a live-authorization denial no-store', async () => {
        primeCode('user-denied');
        authorizeLiveRemoteSessionAccessMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'site_denied' });

        const res = await exchange();

        expect(res.status).toBe(403);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      });
    });
  });

  describe('POST /:id/viewer/ws-ticket assurance', () => {
    function setupViewerTicketAccess(
      assurance: { mfaSatisfied: true; assuranceAbsoluteExpiresAt: number } | undefined,
      queueAccessRows = true,
    ) {
      const basePayload = {
        sub: 'viewer-user',
        email: 'viewer@example.com',
        sessionId: SESSION_ID,
        purpose: 'viewer',
        jti: 'viewer-jti',
        iat: 1_000,
        exp: 2_000,
      } as const;
      vi.mocked(verifyViewerAccessToken).mockResolvedValue(
        assurance ? { ...basePayload, ...assurance } : basePayload,
      );
      const rows = [{
        session: {
          id: SESSION_ID,
          type: 'desktop',
          userId: 'viewer-user',
          status: 'pending',
          deviceId: DEVICE_ID,
        },
        device: {
          id: DEVICE_ID,
          status: 'online',
          agentId: AGENT_ID,
        },
        user: {
          id: 'viewer-user',
          email: 'viewer@example.com',
          status: 'active',
        },
      }];
      authorizeLiveRemoteSessionAccessMock.mockResolvedValueOnce({
        ok: true,
        ...rows[0],
      });
      if (queueAccessRows) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue(rows),
                }),
              }),
            }),
          }),
        } as any);
      }
    }

    it('maps an assured viewer token to a normal V2 ticket', async () => {
      process.env.REMOTE_WS_AUTH_MODE = 'post_upgrade';
      setupViewerTicketAccess({
        mfaSatisfied: true,
        assuranceAbsoluteExpiresAt: 2_000,
      });
      vi.mocked(createWsTicket).mockResolvedValue({
        ticket: 'v2-ticket',
        expiresInSeconds: 60,
      });

      const res = await buildApp().request(`/${SESSION_ID}/viewer/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: 'Bearer viewer-token' },
      });

      expect(res.status).toBe(200);
      expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: SESSION_ID,
        sessionType: 'desktop',
        mfaSatisfied: true,
        agentId: AGENT_ID,
      }));
      expect(createLegacyViewerCompatibilityWsTicket).not.toHaveBeenCalled();
    });

    it('maps a legacy viewer token only to post-upgrade V1 compatibility', async () => {
      process.env.REMOTE_WS_AUTH_MODE = 'post_upgrade';
      setupViewerTicketAccess(undefined);
      vi.mocked(createWsTicket).mockResolvedValue({
        ticket: 'incorrect-v2-ticket',
        expiresInSeconds: 60,
      });
      vi.mocked(createLegacyViewerCompatibilityWsTicket).mockResolvedValue({
        ticket: 'v1-ticket',
        expiresInSeconds: 60,
      });

      const res = await buildApp().request(`/${SESSION_ID}/viewer/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: 'Bearer legacy-viewer-token' },
      });

      expect(res.status).toBe(200);
      expect(createLegacyViewerCompatibilityWsTicket).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'post_upgrade',
          sessionId: SESSION_ID,
          sessionType: 'desktop',
        }),
      );
      expect(createWsTicket).not.toHaveBeenCalled();
    });

    it('does not mint a WebSocket ticket after the viewer loses remote permission', async () => {
      process.env.REMOTE_WS_AUTH_MODE = 'post_upgrade';
      setupViewerTicketAccess({
        mfaSatisfied: true,
        assuranceAbsoluteExpiresAt: 2_000,
      });
      authorizeLiveRemoteSessionAccessMock.mockReset();
      authorizeLiveRemoteSessionAccessMock.mockResolvedValue({
        ok: false,
        status: 403,
        reason: 'permission_denied',
      });

      const res = await buildApp().request(`/${SESSION_ID}/viewer/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: 'Bearer viewer-token' },
      });

      expect(res.status).toBe(403);
      expect(createWsTicket).not.toHaveBeenCalled();
      expect(createLegacyViewerCompatibilityWsTicket).not.toHaveBeenCalled();
    });

    it('rejects a legacy viewer token in pre-upgrade mode', async () => {
      process.env.REMOTE_WS_AUTH_MODE = 'pre_upgrade';
      setupViewerTicketAccess(undefined, false);
      vi.mocked(createWsTicket).mockResolvedValue({
        ticket: 'incorrect-v2-ticket',
        expiresInSeconds: 60,
      });

      const res = await buildApp().request(`/${SESSION_ID}/viewer/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: 'Bearer legacy-viewer-token' },
      });

      expect(res.status).toBe(403);
      expect(isViewerJtiRevoked).not.toHaveBeenCalled();
      expect(isViewerSessionRevoked).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
      expect(createLegacyViewerCompatibilityWsTicket).not.toHaveBeenCalled();
      expect(createWsTicket).not.toHaveBeenCalled();
    });
  });

  // ==========================================
  // GET /health (HTTP endpoint)
  // ==========================================

  describe('GET /health', () => {
    it('returns ok', async () => {
      const app = buildApp();
      const res = await app.request('/health', { method: 'GET' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.route).toBe('desktop-ws');
    });
  });

  describe('viewer token lifecycle', () => {
    it('revokes desktop viewer tokens when the desktop WebSocket disconnects', async () => {
      setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();

      await handlers.onOpen({} as any, ws as any);
      await handlers.onClose({} as any, ws as any);

      expect(revokeViewerSession).toHaveBeenCalledWith(SESSION_ID);
    });

    it('revokes desktop viewer tokens when the desktop WebSocket errors', async () => {
      setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();

      await handlers.onOpen({} as any, ws as any);
      await handlers.onError(new Error('socket failed'), ws as any);

      expect(revokeViewerSession).toHaveBeenCalledWith(SESSION_ID);
    });

    it('rejects desktop viewer tokens after the bound session is revoked', async () => {
      vi.mocked(verifyViewerAccessToken).mockResolvedValue({
        sub: 'user-revoked',
        email: 'revoked@example.com',
        sessionId: SESSION_ID,
        purpose: 'viewer',
        jti: 'viewer-jti-revoked',
      });
      vi.mocked(isViewerSessionRevoked).mockResolvedValueOnce(true);
      vi.mocked(db.select).mockReturnValueOnce({
        from: () => ({ innerJoin: () => ({ innerJoin: () => ({ where: () => ({
          limit: async () => [{
            session: { id: SESSION_ID, type: 'desktop', status: 'active', userId: 'user-revoked' },
            device: { id: 'device-1' },
            user: { id: 'user-revoked', email: 'revoked@example.com', status: 'active' },
          }],
        }) }) }) }),
      } as never);

      const app = buildApp();
      const res = await app.request(`/${SESSION_ID}/viewer/session`, {
        headers: { Authorization: 'Bearer viewer-token' },
      });

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Session closed' });
      expect(authorizeLiveRemoteSessionAccessMock).toHaveBeenCalledWith(
        { sessionId: SESSION_ID, sessionType: 'desktop', userId: expect.any(String) },
        'failure-diagnostics',
      );
      expect(db.update).not.toHaveBeenCalled();
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });
  });

});

// ---------------------------------------------------------------------------
// Viewer-token revocation-lease renewal
// ---------------------------------------------------------------------------

describe('POST /:id/viewer/lease/renew', () => {
  const VIEWER_SESSION_ID = SESSION_ID;

  beforeEach(() => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValue({
      sub: 'viewer-user',
      email: 'viewer@example.com',
      sessionId: VIEWER_SESSION_ID,
      purpose: 'viewer',
      jti: 'viewer-jti',
      iat: 1_000,
      exp: 2_000,
    } as never);
    vi.mocked(isViewerJtiRevoked).mockResolvedValue(false);
    vi.mocked(renewRevocationLease).mockClear();
    vi.mocked(renewRevocationLease).mockResolvedValue({
      status: 'renewed',
      expiresAt: 111,
      hardDeadline: 222,
      renewEverySec: 25,
      graceSec: 90,
    } as never);
  });

  const call = () =>
    buildApp().request(`/${VIEWER_SESSION_ID}/viewer/lease/renew`, {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-token' },
    });

  it('renews for the session owner and binds the recheck to the token subject', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'renewed', expiresAt: 111, hardDeadline: 222, renewEverySec: 25, graceSec: 90,
    });
    expect(vi.mocked(renewRevocationLease)).toHaveBeenCalledWith(VIEWER_SESSION_ID, {
      expectUserId: 'viewer-user',
    });
  });

  it('answers 403 with the reason when the recheck revokes', async () => {
    vi.mocked(renewRevocationLease).mockResolvedValue({
      status: 'revoked', reason: 'site_scope_lost',
    } as never);
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ status: 'revoked', reason: 'site_scope_lost' });
  });

  it('answers 503 lease_unavailable on an infrastructure failure, never a revocation', async () => {
    vi.mocked(renewRevocationLease).mockResolvedValue({ status: 'unavailable' } as never);
    const res = await call();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('lease_unavailable');
  });

  it('rejects a token minted for a different session', async () => {
    vi.mocked(verifyViewerAccessToken).mockResolvedValue({
      sub: 'viewer-user',
      email: 'viewer@example.com',
      sessionId: '99999999-9999-4999-8999-999999999999',
      purpose: 'viewer',
      jti: 'viewer-jti',
      iat: 1_000,
      exp: 2_000,
    } as never);
    const res = await call();
    expect(res.status).toBe(401);
    expect(vi.mocked(renewRevocationLease)).not.toHaveBeenCalled();
  });

  it('rejects a revoked viewer JTI', async () => {
    vi.mocked(isViewerJtiRevoked).mockResolvedValue(true);
    const res = await call();
    expect(res.status).toBe(401);
    expect(vi.mocked(renewRevocationLease)).not.toHaveBeenCalled();
  });
});
