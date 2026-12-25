import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Hoist mock values so they're available in vi.mock factories
const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  validateFeaturePolicyExistsMock,
  removeFeatureLinkMock,
  invalidateRemoteAccessCacheMock,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  validateFeaturePolicyExistsMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  invalidateRemoteAccessCacheMock: vi.fn(),
}));

vi.mock('../../services/remoteAccessPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/remoteAccessPolicy')>()),
  invalidateRemoteAccessCache: invalidateRemoteAccessCacheMock,
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: removeFeatureLinkMock,
    listFeatureLinks: vi.fn(),
    validateFeaturePolicyExists: validateFeaturePolicyExistsMock,
  };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  // See featureLinks.siteScope.test.ts for why this export is required now
  // that the route imports services/monitors/monitorService.
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => true),
}));

import { featureLinkRoutes } from './featureLinks';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const LINK_ID = '44444444-4444-4444-4444-444444444444';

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

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', makeAuth());
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const STUB_POLICY = {
  id: POLICY_ID,
  orgId: ORG_ID,
  name: 'Test Policy',
  featureLinks: [],
};

const STUB_POLICY_WITH_REMOTE_ACCESS_LINK = {
  ...STUB_POLICY,
  featureLinks: [{ id: LINK_ID, featureType: 'remote_access' }],
};

describe('featureLinks routes — remote_access inlineSettings validation', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
  });

  // ============================================================
  // POST /:id/features — remote_access inlineSettings validation
  // ============================================================

  describe('POST /:id/features — remote_access inlineSettings validation', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'remote_access' });
    });

    it('rejects remote_access inlineSettings with invalid sessionPromptMode → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: { sessionPromptMode: 'nope' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/remote access/i);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects remote_access inlineSettings with invalid consentUnavailableBehavior → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: { consentUnavailableBehavior: 'invalid_value' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/remote access/i);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects remote_access inlineSettings with notifyOnSessionEnd as string "true" → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: { notifyOnSessionEnd: 'true' },
        }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts remote_access inlineSettings with sessionPromptMode: "consent" → 201', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: { sessionPromptMode: 'consent' },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('accepts remote_access inlineSettings with all valid fields → 201', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: {
            sessionPromptMode: 'notify',
            consentUnavailableBehavior: 'block',
            notifyOnSessionEnd: false,
            showActiveIndicator: false,
            technicianIdentityLevel: 'name',
          },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('accepts the capability payload the RemoteAccessTab sends → 201 (#2320 regression)', async () => {
      // Exact shape the web Remote Access tab submits (and what pre-#1694
      // policies have stored). The consent-only .strict() schema used to 400
      // this with "Unrecognized keys: webrtcDesktop, ...".
      const capabilitySettings = {
        webrtcDesktop: true,
        vncRelay: false,
        remoteTools: true,
        clipboardHostToViewer: true,
        audioHostToViewer: true,
        clipboardViewerToHost: true,
        enableProxy: false,
        defaultAllowedPorts: [80, 443, 8080, 8443],
        autoEnableProxy: false,
        maxConcurrentTunnels: 5,
        idleTimeoutMinutes: 5,
        maxSessionDurationHours: 8,
      };
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: capabilitySettings,
        }),
      });

      expect(res.status).toBe(201);
      // The capability fields must survive validation verbatim — they are what
      // resolveRemoteAccessForDevice reads back from the JSONB mirror.
      expect(addFeatureLinkMock).toHaveBeenCalledWith(
        POLICY_ID,
        'remote_access',
        undefined,
        capabilitySettings,
        // #5511 W02: the route hands every feature-link write its consent actor
        // out of band; the service only reads it for warranty.
        { userId: 'user-1' }
      );
    });

    it('rejects capability fields with invalid values → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: { webrtcDesktop: 'yes' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/remote access/i);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts remote_access inlineSettings: {} (all defaults) → 201', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'remote_access',
          inlineSettings: {},
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });
  });

  // ============================================================
  // PATCH /:id/features/:linkId — remote_access inlineSettings validation
  // ============================================================

  describe('PATCH /:id/features/:linkId — remote_access inlineSettings validation', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_REMOTE_ACCESS_LINK);
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'remote_access' });
    });

    it('rejects update remote_access inlineSettings with invalid sessionPromptMode → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { sessionPromptMode: 'nope' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/remote access/i);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts update remote_access inlineSettings with sessionPromptMode: "off" → 200', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { sessionPromptMode: 'off' },
        }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalled();
    });

    it('accepts an update with mixed capability + consent fields → 200 (#2320 regression)', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: {
            webrtcDesktop: false,
            remoteTools: true,
            idleTimeoutMinutes: 10,
            sessionPromptMode: 'consent',
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledWith(
        LINK_ID,
        expect.objectContaining({
          inlineSettings: {
            webrtcDesktop: false,
            remoteTools: true,
            idleTimeoutMinutes: 10,
            sessionPromptMode: 'consent',
          },
        }),
        POLICY_ID,
        { userId: 'user-1' },
        undefined,
        { onLockedPrevious: expect.any(Function) },
      );
    });

    it('accepts update remote_access inlineSettings with technicianIdentityLevel: "generic" → 200', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { technicianIdentityLevel: 'generic' },
        }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalled();
    });
  });

  // #8053 — the heartbeat serves `vncRelay` from the remote-access cache for up
  // to HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS, so the link writes that change it
  // must drop that cache, as the policy CRUD and assignment routes do.
  describe('remote access cache invalidation (#8053)', () => {
    it('adding a remote_access link drops the cache', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'remote_access' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'remote_access', inlineSettings: { vncRelay: false } }),
      });
      expect(res.status).toBe(201);
      expect(invalidateRemoteAccessCacheMock).toHaveBeenCalledTimes(1);
    });

    it('updating a remote_access link drops the cache', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_REMOTE_ACCESS_LINK);
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'remote_access' });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { vncRelay: false } }),
      });
      expect(res.status).toBe(200);
      expect(invalidateRemoteAccessCacheMock).toHaveBeenCalledTimes(1);
    });

    it('removing a remote_access link drops the cache', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_REMOTE_ACCESS_LINK);
      removeFeatureLinkMock.mockResolvedValue({ featureType: 'remote_access' });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(invalidateRemoteAccessCacheMock).toHaveBeenCalledTimes(1);
    });

    it('a write to another feature type leaves the cache alone', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'event_log' }] });
      removeFeatureLinkMock.mockResolvedValue({ featureType: 'event_log' });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(invalidateRemoteAccessCacheMock).not.toHaveBeenCalled();
    });
  });
});
