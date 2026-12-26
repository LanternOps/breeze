import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const { authorizeLiveRemoteSessionAccessMock, resolveEffectiveConfig, findEpisode, tx, context } = vi.hoisted(() => ({
  resolveEffectiveConfig: vi.fn(),
  findEpisode: vi.fn(async () => null), tx: { marker: 'system transaction' }, context: { system: false },
  authorizeLiveRemoteSessionAccessMock: vi.fn(),
}));

// -------------------------------------------------------------------
// Mocks — must be declared before any import that triggers the modules.
// Shapes mirror desktopWs_lifecycle.test.ts so module resolution matches.
// -------------------------------------------------------------------

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    context.system = true;
    try { return await fn(); } finally { context.system = false; }
  }),
  db: {
    transaction: vi.fn(async (fn: (handle: typeof tx) => unknown) => {
      expect(context.system).toBe(true);
      return fn(tx);
    }),
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  },
  // remoteDesktopStartIntent.ts (real impl, not mocked in this file) throws
  // unless this reports an open db access context.
  hasDbAccessContext: vi.fn(() => true),
  runAfterDbContextExit: (_label: string, work: () => unknown) => work(),
  runAfterDbContextCommit: (_label: string, work: () => unknown) => work(),
}));

vi.mock('../db/schema', () => ({
  remoteSessions: {
    id: 'remoteSessions.id',
    deviceId: 'remoteSessions.deviceId',
    status: 'remoteSessions.status',
    userId: 'remoteSessions.userId',
    desktopStartCommandId: 'remoteSessions.desktopStartCommandId',
    desktopPromptMode: 'remoteSessions.desktopPromptMode',
    desktopStartGeneration: 'remoteSessions.desktopStartGeneration',
    terminalGeneration: 'remoteSessions.terminalGeneration',
    terminationPhase: 'remoteSessions.terminationPhase',
    type: 'remoteSessions.type',
    iceCandidates: 'remoteSessions.iceCandidates',
  },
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
  peripheralPolicies: {},
}));

vi.mock('../services/remoteSessionAuth', () => ({
  consumeWsTicket: vi.fn(),
  consumeDesktopConnectCode: vi.fn(),
  createWsTicket: vi.fn(async () => ({ ticket: 'tkt' })),
  getViewerAccessTokenExpirySeconds: vi.fn(() => 900),
}));

vi.mock('../services/jwt', () => ({
  createAccessToken: vi.fn(async () => 'mock-access-token-xyz'),
  createViewerAccessToken: vi.fn(async () => 'mock-viewer-token'),
  verifyViewerAccessToken: vi.fn(),
}));

vi.mock('../services/viewerTokenRevocation', () => ({
  isViewerJtiRevoked: vi.fn(async () => false),
  isViewerSessionRevoked: vi.fn(async () => false),
  revokeViewerSession: vi.fn(async () => undefined),
}));

// #10542: no reconnect hold in these suites.
vi.mock('../services/desktopReconnectGrace', () => ({
  markDesktopViewerReconnectIntent: vi.fn(async () => true),
  enforceExpiredDesktopReconnectHold: vi.fn(async () => 'none'),
}));

vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  sendDesktopIceCandidateToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true),
}));

// The policy resolver is the real one; only the engine under it is replaced.
vi.mock('../services/configurationPolicy', () => ({ resolveEffectiveConfig }));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  })),
}));

vi.mock('./remote/helpers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./remote/helpers')>(),
  logSessionAudit: vi.fn(async () => undefined),
  buildRemoteSessionPromptPayload: vi.fn(async () => undefined),
  createDesktopStartCommandId: vi.fn((sessionId: string) =>
    `desk-start-${sessionId}-22222222-2222-4222-8222-222222222222`
  ),
}));

// Permissive offer schema so zValidator('json', webrtcOfferSchema) passes and
// the route receives { offer, displayIndex?, targetSessionId? }.
vi.mock('./remote/schemas', () => ({
  webrtcOfferSchema: z.object({
    offer: z.any(),
    displayIndex: z.number().optional(),
    targetSessionId: z.string().optional(),
  }).passthrough(),
}));

vi.mock('../services/clientIp', () => ({
  getTrustedClientIp: vi.fn(() => '192.0.2.1'),
}));

vi.mock('../services/auditService', () => ({
  createAuditLogAsync: vi.fn(),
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

vi.mock('../services/networkIsolation/episodeStore', () => ({ findUnresolvedEpisode: findEpisode }));
vi.mock('../services/remoteDesktopStartIntent', () => ({
  commitDesktopStartIntent: vi.fn(async () => ({ ok: true, generation: 1n })),
  assertDesktopStartIntentCurrent: vi.fn(async () => ({ ok: true })),
  formatDesktopGeneration: (value: bigint) => value.toString(),
  boundConsentUnavailableBehavior: vi.fn(),
}));
import { DESKTOP_SOUND_MIN_AGENT_VERSION } from '@breeze/shared';
import { createDesktopWsRoutes } from './desktopWs';
import { verifyViewerAccessToken } from '../services/jwt';
import { sendCommandToAgent } from './agentWs';
import { invalidateRemoteAccessCache } from '../services/remoteAccessPolicy';

const sessionId = '11111111-1111-4111-8111-111111111111';
const deviceId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';
const session = { id: sessionId, deviceId, userId, type: 'desktop', status: 'pending' };
const device = { id: deviceId, agentId: 'agent', orgId: '44444444-4444-4444-8444-444444444444', agentVersion: DESKTOP_SOUND_MIN_AGENT_VERSION };
const user = { id: userId, email: 'tech@example.test', status: 'active' };

const OFFER = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=recvonly\r\n';

/** Sends an offer and returns the payload of the start_desktop the agent was really sent. */
async function startPayload(): Promise<Record<string, unknown>> {
  const response = await createDesktopWsRoutes(vi.fn() as never).request(`/${sessionId}/viewer/offer`, {
    method: 'POST',
    headers: { Authorization: 'Bearer viewer', 'content-type': 'application/json' },
    body: JSON.stringify({ offer: OFFER }),
  });
  expect(response.status).toBe(200);
  expect(sendCommandToAgent).toHaveBeenCalledTimes(1);
  const command = vi.mocked(sendCommandToAgent).mock.calls[0]![1];
  expect(command.type).toBe('start_desktop');
  return command.payload as Record<string, unknown>;
}

const policy = (inlineSettings: Record<string, unknown>) => ({
  deviceId,
  features: { remote_access: { inlineSettings, sourceLevel: 'organization', sourcePolicyId: 'policy-1', sourcePolicyName: 'P' } },
  inheritanceChain: [],
});

describe('viewer-token desktop offer: the sound policy the agent is sent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
    vi.mocked(verifyViewerAccessToken).mockResolvedValue({ sub: userId, email: user.email, sessionId, jti: 'token' } as never);
    authorizeLiveRemoteSessionAccessMock.mockResolvedValue({ ok: true, session, device, user });
  });

  // The clipboard value is the opposite one, so neither can stand in for the other.
  it.each([true, false])('sends hostToViewer=%s when the policy says so', async (allowed) => {
    resolveEffectiveConfig.mockResolvedValue(policy({ audioHostToViewer: allowed, clipboardHostToViewer: !allowed }));
    const payload = await startPayload();
    expect(payload.audio).toEqual({ hostToViewer: allowed });
    expect(payload.offer).toBe(allowed ? OFFER : OFFER.replace('recvonly', 'inactive'));
    expect(payload.clipboard).toEqual({ hostToViewer: !allowed, viewerToHost: true });
  });

  it.each(['0.133.0', null])('keeps the sound out of the offer for an agent of version %s', async (agentVersion) => {
    authorizeLiveRemoteSessionAccessMock.mockResolvedValue({ ok: true, session, device: { ...device, agentVersion }, user });
    resolveEffectiveConfig.mockResolvedValue(policy({ audioHostToViewer: true }));
    const payload = await startPayload();
    expect(payload.audio).toEqual({ hostToViewer: false });
    expect(payload.offer).toBe(OFFER.replace('recvonly', 'inactive'));
  });

  it('sends not allowed when the policy cannot be resolved', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    resolveEffectiveConfig.mockRejectedValue(new Error('policy lookup failed'));
    expect((await startPayload()).audio).toEqual({ hostToViewer: false });
    error.mockRestore();
  });
});
