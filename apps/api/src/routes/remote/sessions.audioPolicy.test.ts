import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';

const mocks = vi.hoisted(() => ({
  findUnresolvedEpisode: vi.fn(),
  getSessionWithOrgCheck: vi.fn(),
  hasSessionOwnership: vi.fn(),
  resolveEffectiveConfig: vi.fn(),
  checkTurnCredentialMintRateLimit: vi.fn(),
  sendCommandToAgent: vi.fn(),
  commitDesktopStartIntent: vi.fn(),
  prepareRevocationLeaseForStart: vi.fn(),
  transaction: vi.fn(async (fn: (tx: { context: string }) => unknown) => fn({ context: 'request' })),
}));

vi.mock('../../db', () => ({
  db: {
    transaction: mocks.transaction,
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) })),
  },
  hasDbAccessContext: () => true,
  runAfterDbContextExit: (_label: string, work: () => unknown) => work(),
  runAfterDbContextCommit: (_label: string, work: () => unknown) => work(),
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: async <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../../services/networkIsolation/episodeStore', () => ({
  findUnresolvedEpisode: mocks.findUnresolvedEpisode,
}));
vi.mock('../../middleware/auth', () => ({
  requireScope: (): MiddlewareHandler => async (c, next) => {
    if (c.req.header('Authorization') !== 'Bearer test') return c.json({ error: 'Unauthorized' }, 401);
    c.set('auth', {
      user: { id: '33333333-3333-4333-8333-333333333333', email: 'tech@example.test', name: 'Tech', isPlatformAdmin: false },
      principal: { kind: 'user_session' },
      token: null,
      partnerId: null,
      accessibleOrgIds: ['44444444-4444-4444-8444-444444444444'],
      orgCondition: () => undefined,
      scope: 'organization',
      orgId: '44444444-4444-4444-8444-444444444444',
      canAccessOrg: (orgId: string) => orgId === '44444444-4444-4444-8444-444444444444',
    });
    const site = c.req.header('x-site');
    c.set('permissions', {
      permissions: [], partnerId: null, orgId: '44444444-4444-4444-8444-444444444444',
      roleId: 'role-test', scope: 'organization', allowedSiteIds: site ? [site] : undefined,
    });
    await next();
  },
  requirePermission: (): MiddlewareHandler => async (_c, next) => next(),
}));
vi.mock('./helpers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./helpers')>(),
  getSessionWithOrgCheck: mocks.getSessionWithOrgCheck,
  hasSessionOwnership: mocks.hasSessionOwnership,
  checkTurnCredentialMintRateLimit: mocks.checkTurnCredentialMintRateLimit,
  logSessionAudit: vi.fn(),
  buildRemoteSessionPromptPayload: vi.fn(async () => undefined),
  createDesktopStartCommandId: () => 'start-command',
}));
// The policy resolver is the real one; only the engine under it is replaced.
vi.mock('../../services/configurationPolicy', () => ({ resolveEffectiveConfig: mocks.resolveEffectiveConfig }));
vi.mock('../../services/remoteAccessPolicy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/remoteAccessPolicy')>(),
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('../agentWs', () => ({ sendCommandToAgent: mocks.sendCommandToAgent, sendDesktopIceCandidateToAgent: vi.fn() }));
vi.mock('../../services/remoteDesktopStartIntent', () => ({
  commitDesktopStartIntent: mocks.commitDesktopStartIntent,
  assertDesktopStartIntentCurrent: vi.fn(async () => ({ ok: true })),
  boundConsentUnavailableBehavior: () => undefined,
  formatDesktopGeneration: () => '1',
  startIntentDenialCode: vi.fn(),
  startIntentDenialMessage: vi.fn(),
}));
vi.mock('../../services/desktopStartInFlight', () => ({ releaseDesktopStartInFlight: vi.fn() }));
vi.mock('../../services/remoteRevocationLease', () => ({
  AGENT_UPGRADE_REQUIRED_CODE: 'agent_upgrade_required',
  AGENT_UPGRADE_REQUIRED_MESSAGE: 'upgrade required',
  isDesktopStartCapable: vi.fn(async () => true),
  prepareRevocationLeaseForStart: mocks.prepareRevocationLeaseForStart,
  renewRevocationLease: vi.fn(),
}));
vi.mock('../../services/remoteSessionAuth', () => ({ createDesktopConnectCode: vi.fn(), createWsTicket: vi.fn() }));
vi.mock('../../services/remoteSessionCreate', () => ({ createRemoteSession: vi.fn(), RemoteSessionDeniedError: class extends Error {} }));
vi.mock('../../services/remoteSessionTeardown', () => ({
  ACTIVE_REMOTE_SESSION_STATUSES: ['pending', 'connecting', 'active'],
  teardownDisconnectedSessions: vi.fn(),
}));
vi.mock('../../services/agentCommandRelay', () => ({ dispatchCommandToAgent: vi.fn() }));
vi.mock('../../services/viewerTokenRevocation', () => ({ revokeViewerSession: vi.fn() }));

import { DESKTOP_SOUND_MIN_AGENT_VERSION } from '@breeze/shared';
import { invalidateRemoteAccessCache } from '../../services/remoteAccessPolicy';
import { sessionRoutes } from './sessions';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION = { id: SESSION_ID, deviceId: DEVICE_ID, userId: USER_ID, type: 'desktop', status: 'pending' };
const DEVICE = {
  id: DEVICE_ID, agentId: 'agent-test', orgId: '44444444-4444-4444-8444-444444444444', siteId: null,
  agentVersion: DESKTOP_SOUND_MIN_AGENT_VERSION,
};
const app = new Hono().route('/remote', sessionRoutes);

const OFFER = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=recvonly\r\n';

/** Sends an offer and returns the payload of the start_desktop the agent was really sent. */
async function startPayload(): Promise<Record<string, unknown>> {
  const response = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ offer: OFFER }),
  });
  expect(response.status).toBe(200);
  expect(mocks.sendCommandToAgent).toHaveBeenCalledTimes(1);
  const command = mocks.sendCommandToAgent.mock.calls[0]![1] as { type: string; payload: Record<string, unknown> };
  expect(command.type).toBe('start_desktop');
  return command.payload;
}

const policy = (inlineSettings: Record<string, unknown>) => ({
  deviceId: DEVICE_ID,
  features: { remote_access: { inlineSettings, sourceLevel: 'organization', sourcePolicyId: 'policy-1', sourcePolicyName: 'P' } },
  inheritanceChain: [],
});

describe('JWT desktop offer: the sound policy the agent is sent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
    mocks.findUnresolvedEpisode.mockResolvedValue(null);
    mocks.getSessionWithOrgCheck.mockResolvedValue({
      session: SESSION,
      device: DEVICE,
    });
    mocks.hasSessionOwnership.mockReturnValue(true);
    mocks.checkTurnCredentialMintRateLimit.mockResolvedValue({ allowed: true });
    mocks.sendCommandToAgent.mockReturnValue(true);
    mocks.commitDesktopStartIntent.mockResolvedValue({ ok: true, generation: 1n });
    mocks.prepareRevocationLeaseForStart.mockResolvedValue({ ok: true, lease: { token: 'lease' } });
  });

  // The clipboard value is the opposite one, so neither can stand in for the other.
  it.each([true, false])('sends hostToViewer=%s when the policy says so', async (allowed) => {
    mocks.resolveEffectiveConfig.mockResolvedValue(policy({ audioHostToViewer: allowed, clipboardHostToViewer: !allowed }));
    const payload = await startPayload();
    expect(payload.audio).toEqual({ hostToViewer: allowed });
    expect(payload.offer).toBe(allowed ? OFFER : OFFER.replace('recvonly', 'inactive'));
    expect(payload.clipboard).toEqual({ hostToViewer: !allowed, viewerToHost: true });
  });

  it.each(['0.133.0', null])('keeps the sound out of the offer for an agent of version %s', async (agentVersion) => {
    mocks.getSessionWithOrgCheck.mockResolvedValue({ session: SESSION, device: { ...DEVICE, agentVersion } });
    mocks.resolveEffectiveConfig.mockResolvedValue(policy({ audioHostToViewer: true }));
    const payload = await startPayload();
    expect(payload.audio).toEqual({ hostToViewer: false });
    expect(payload.offer).toBe(OFFER.replace('recvonly', 'inactive'));
  });

  it('sends not allowed when the policy cannot be resolved', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.resolveEffectiveConfig.mockRejectedValue(new Error('policy lookup failed'));
    expect((await startPayload()).audio).toEqual({ hostToViewer: false });
    error.mockRestore();
  });
});
