import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  devices: {
    id: 'devices.id',
    agentId: 'devices.agentId',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    hostname: 'devices.hostname',
    osType: 'devices.osType',
    osVersion: 'devices.osVersion',
    agentVersion: 'devices.agentVersion',
    helperTokenHash: 'devices.helperTokenHash',
    previousHelperTokenHash: 'devices.previousHelperTokenHash',
    previousHelperTokenExpiresAt: 'devices.previousHelperTokenExpiresAt',
    pendingHelperTokenHash: 'devices.pendingHelperTokenHash',
    pendingTokenExpiresAt: 'devices.pendingTokenExpiresAt',
    status: 'devices.status',
    agentTokenSuspendedAt: 'devices.agentTokenSuspendedAt',
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    type: 'organizations.type',
  },
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((...args: unknown[]) => ({ eq: args })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
}));

vi.mock('./agentAuth', () => ({
  matchAgentTokenHash: vi.fn(() => true),
}));

vi.mock('../services/tenantStatus', () => ({
  getAgentTenantState: vi.fn(async () => 'active'),
}));

vi.mock('../services/helperSettings', () => ({
  buildHelperConfigUpdate: vi.fn(),
}));

vi.mock('../services/credentialLookupSourceLimit', () => ({
  HELPER_SOURCE_LIMIT: { limit: 6000, windowSeconds: 60 },
  enforceCredentialLookupSourceLimit: vi.fn(async () => null),
}));

vi.mock('../services/serviceManagement', () => ({
  getServiceManagementMode: vi.fn(async () => 'native'),
}));

import { helperAuth, helperDbAccessContext } from './helperAuth';
import { buildHelperConfigUpdate } from '../services/helperSettings';
import { db, withDbAccessContext } from '../db';
import { getRequestStatementBudgetMs } from '../db/requestStatementBudget';
import { matchAgentTokenHash } from './agentAuth';
import { getAgentTenantState } from '../services/tenantStatus';
import { enforceCredentialLookupSourceLimit } from '../services/credentialLookupSourceLimit';
import { getServiceManagementMode } from '../services/serviceManagement';
import { allowAssistPrincipal } from './helperPrincipalAuth';

function mockDeviceRow(overrides: Record<string, unknown> = {}) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: 'dev-1',
            agentId: 'agent-1',
            orgId: 'org-1',
            siteId: 'site-1',
            hostname: 'host-1',
            osType: 'linux',
            osVersion: '6.8',
            agentVersion: '1.0.0',
            helperTokenHash: 'hash',
            previousHelperTokenHash: null,
            previousHelperTokenExpiresAt: null,
            status: 'online',
            agentTokenSuspendedAt: null,
            partnerId: 'partner-1',
            ...overrides,
          }]),
        }),
      }),
    }),
  } as never);
}

describe('helperAuth middleware', () => {
  const app = new Hono();
  app.use('*', helperAuth);
  app.get('/probe', (c) => {
    const device = c.get('helperDevice');
    const auth = c.get('auth');
    return c.json({
      deviceId: device.id,
      orgId: auth.orgId,
      helperDeviceId: auth.helperDeviceId,
      helperDevicePartnerId: auth.helperDevicePartnerId,
      scope: auth.scope,
      partnerId: auth.partnerId,
      tokenPartnerId: auth.token?.partnerId,
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(matchAgentTokenHash).mockReturnValue(true as never);
    vi.mocked(getAgentTenantState).mockResolvedValue('active');
    vi.mocked(buildHelperConfigUpdate).mockResolvedValue({ enabled: true } as never);
  });

  it('meters the source before looking the token up, and a refused source never reaches the device table', async () => {
    vi.mocked(enforceCredentialLookupSourceLimit).mockImplementationOnce(async (c) =>
      c.json({ error: 'Too many requests from this address; retry later' }, 429));

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });

    expect(res.status).toBe(429);
    expect(db.select).not.toHaveBeenCalled();
    expect(enforceCredentialLookupSourceLimit).toHaveBeenCalledWith(
      expect.anything(),
      'helper-auth',
      { limit: 6000, windowSeconds: 60 },
    );
  });

  it('charges the source budget for a valid helper token too, then authenticates it', async () => {
    mockDeviceRow();
    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(200);
    expect(enforceCredentialLookupSourceLimit).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing bearer token', async () => {
    const res = await app.request('/probe');
    expect(res.status).toBe(401);
  });

  it('rejects a non-brz token', async () => {
    const res = await app.request('/probe', { headers: { Authorization: 'Bearer eyJhbGciOi' } });
    expect(res.status).toBe(401);
  });

  it('rejects a token that matches no device', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    } as never);

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(401);
  });

  it('rejects when the token hash does not match', async () => {
    mockDeviceRow();
    vi.mocked(matchAgentTokenHash).mockReturnValue(null as never);

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(401);
  });

  // Pre-assignment: a device parked in its partner's
  // holding org gets credential rotation and nothing else. A Helper session is
  // interactive AI/remote surface, so its helper token is refused.
  it('refuses a helper token for a device parked in a holding org', async () => {
    mockDeviceRow({ organizationType: 'unassigned_pool' });

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'device_pending_assignment' });
    expect(withDbAccessContext).not.toHaveBeenCalled();
  });

  it('admits a helper token for a device in a regular org (positive control)', async () => {
    mockDeviceRow({ organizationType: 'customer' });

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });

    expect(res.status).toBe(200);
  });

  it('sets helperDevice and synthetic org auth for a valid token', async () => {
    mockDeviceRow();

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      deviceId: 'dev-1',
      orgId: 'org-1',
      helperDeviceId: 'dev-1',
      helperDevicePartnerId: 'partner-1',
      scope: 'organization',
      partnerId: null,
      tokenPartnerId: null,
    });
    expect(withDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'organization',
        orgId: 'org-1',
        accessibleOrgIds: ['org-1'],
      }),
      expect.any(Function),
    );
  });

  it('rejects decommissioned devices with 403', async () => {
    mockDeviceRow({ status: 'decommissioned' });

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(403);
  });

  it('rejects quarantined devices with 403', async () => {
    mockDeviceRow({ status: 'quarantined' });

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(403);
  });
  it('rejects a suspended agent token with an opaque 401', async () => {
    mockDeviceRow({ agentTokenSuspendedAt: new Date('2026-09-01T00:00:00Z') });

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid agent credentials' });
  });

  it('rejects a helper token whose tenant is suspended or severed', async () => {
    mockDeviceRow();
    vi.mocked(getAgentTenantState).mockResolvedValue(null);

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid agent credentials' });
  });

  it('rejects a helper token whose tenant is draining (offboarding)', async () => {
    mockDeviceRow();
    vi.mocked(getAgentTenantState).mockResolvedValue('draining');

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(401);
  });

  it('never grants the partner-axis WRITE branch: accessiblePartnerIds is empty', async () => {
    mockDeviceRow();

    const res = await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });
    expect(res.status).toBe(200);
    const ctx = vi.mocked(withDbAccessContext).mock.calls[0]?.[0] as {
      accessiblePartnerIds: string[];
      currentPartnerId: string | null;
    };
    expect(ctx.accessiblePartnerIds).toEqual([]);
    // read-only partner axis is unchanged
    expect(ctx.currentPartnerId).toBe('partner-1');
  });

  // #3127 — the chat message-send route may wait (bounded) for a turn blocked
  // on approvals to conclude. It is registered in selfManagedDbContextRoutes, so
  // helperAuth must NOT wrap it in a request transaction: the handler opens its
  // own short contexts (via helperDbAccessContext) around that wait.
  describe('self-managed DB context routes (#3127)', () => {
    const SID = '11111111-1111-4111-8111-111111111111';
    const selfManagedApp = new Hono();
    selfManagedApp.use('*', helperAuth);
    selfManagedApp.post('/api/v1/helper/chat/sessions/:id/messages', (c) => c.json({
      deviceId: c.get('helperDevice').id,
      orgId: c.get('auth').orgId,
    }));
    selfManagedApp.get('/api/v1/helper/chat/sessions/:id/messages', (c) => c.json({ ok: true }));

    it('authenticates but opens no request transaction for the message-send POST', async () => {
      mockDeviceRow();

      const res = await selfManagedApp.request(`/api/v1/helper/chat/sessions/${SID}/messages`, {
        method: 'POST',
        headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deviceId: 'dev-1', orgId: 'org-1' });
      expect(withDbAccessContext).not.toHaveBeenCalled();
    });

    it('still wraps sibling routes in the request transaction', async () => {
      mockDeviceRow();

      const res = await selfManagedApp.request(`/api/v1/helper/chat/sessions/${SID}/messages`, {
        headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) },
      });

      expect(res.status).toBe(200);
      expect(withDbAccessContext).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the request-long wrap', 'GET'],
      ['the self-managed message send', 'POST'],
    ])('never enters the request statement budget (device client): %s', async (_label, method) => {
      const original = process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS;
      process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS = '4321';
      try {
        mockDeviceRow();
        const budgetApp = new Hono();
        budgetApp.use('*', helperAuth);
        budgetApp.on(method, '/api/v1/helper/chat/sessions/:id/messages', (c) =>
          c.json({ budget: getRequestStatementBudgetMs() ?? null }));

        const res = await budgetApp.request(`/api/v1/helper/chat/sessions/${SID}/messages`, {
          method,
          headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) },
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ budget: null });
      } finally {
        if (original === undefined) delete process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS;
        else process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS = original;
      }
    });

    it('helperDbAccessContext is exactly the context the middleware opens', async () => {
      mockDeviceRow();

      await app.request('/probe', { headers: { Authorization: 'Bearer brz_' + 'a'.repeat(64) } });

      const middlewareCtx = vi.mocked(withDbAccessContext).mock.calls[0]?.[0];
      expect(middlewareCtx).toEqual(helperDbAccessContext({ orgId: 'org-1', partnerId: 'partner-1' }));
    });
  });
  // GET /helper/config answers requests.state for the device credential too
  // (the released Assist sends the device credential on /config). The partner's
  // Service Management mode is read only for that route, and only for a device
  // that signs people in per person inside the requests rollout.
  describe('Service Management mode on the device credential', () => {
    const TOKEN = { Authorization: 'Bearer brz_' + 'a'.repeat(64) };
    const ENFORCED = new Date('2026-12-01T00:00:00Z');
    const modeApp = new Hono();
    const probe = (c: import('hono').Context) => c.json({
      mode: c.get('helperDevice').serviceManagementMode,
      protocol: c.get('helperDevice').assistPrincipalProtocolVersion,
      principal: c.get('helperPrincipal'),
    });
    modeApp.use('/api/v1/helper/config', allowAssistPrincipal);
    modeApp.use('/api/v1/helper/requests/*', allowAssistPrincipal);
    modeApp.use('*', helperAuth);
    modeApp.get('/api/v1/helper/config', probe);
    modeApp.get('/api/v1/helper/device-info', probe);
    modeApp.get('/api/v1/helper/requests', probe);
    modeApp.get('/api/v1/extensions/acme/helper/config', probe);

    beforeEach(() => {
      vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
      vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
      vi.mocked(getServiceManagementMode).mockResolvedValue('external');
    });
    afterEach(() => vi.unstubAllEnvs());

    it('loads the mode for GET /helper/config on an enforced device that reports protocol 1', async () => {
      mockDeviceRow({ assistIdentityEnforcedAt: ENFORCED, assistPrincipalProtocolVersion: 1 });
      const res = await modeApp.request('/api/v1/helper/config', { headers: TOKEN });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ mode: 'external', protocol: 1, principal: null });
      expect(getServiceManagementMode).toHaveBeenCalledWith('partner-1');
    });

    it.each([
      ['protocol 0 (re-enrolled with an older agent)', { assistIdentityEnforcedAt: ENFORCED, assistPrincipalProtocolVersion: 0 }, 0],
      ['a device that is not enforced', { assistIdentityEnforcedAt: null, assistPrincipalProtocolVersion: 1 }, 1],
    ])('does not load the mode for GET /helper/config on %s', async (_label, overrides, protocol) => {
      mockDeviceRow(overrides);
      const res = await modeApp.request('/api/v1/helper/config', { headers: TOKEN });
      expect(await res.json()).toEqual({ mode: null, protocol, principal: null });
      expect(getServiceManagementMode).not.toHaveBeenCalled();
    });

    it('does not load the mode for GET /helper/config when the requests rollout is off', async () => {
      vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
      mockDeviceRow({ assistIdentityEnforcedAt: ENFORCED, assistPrincipalProtocolVersion: 1 });
      const res = await modeApp.request('/api/v1/helper/config', { headers: TOKEN });
      expect((await res.json()).mode).toBeNull();
      expect(getServiceManagementMode).not.toHaveBeenCalled();
    });

    it.each([
      '/api/v1/helper/device-info',
      '/api/v1/helper/requests',
      '/api/v1/extensions/acme/helper/config',
    ])('does not load the mode for the device credential on %s', async (path) => {
      mockDeviceRow({ assistIdentityEnforcedAt: ENFORCED, assistPrincipalProtocolVersion: 1 });
      const res = await modeApp.request(path, { headers: TOKEN });
      expect(res.status).toBe(200);
      expect((await res.json()).mode).toBeNull();
      expect(getServiceManagementMode).not.toHaveBeenCalled();
    });
  });

  describe('Helper disabled by policy', () => {
    const TOKEN = { Authorization: 'Bearer brz_' + 'a'.repeat(64) };
    const disabledApp = new Hono();
    disabledApp.use('*', helperAuth);
    disabledApp.get('/api/v1/helper/config', (c) => c.json({ ok: true, deviceId: c.get('helperDevice').id }));
    disabledApp.get('/api/v1/helper/chat/sessions', (c) => c.json({ ok: true }));
    disabledApp.get('/api/v1/extensions/acme/helper/config', (c) => c.json({ ok: true }));

    beforeEach(() => {
      vi.mocked(buildHelperConfigUpdate).mockResolvedValue({ enabled: false } as never);
    });

    it('resolves a disabled device credential without credential writes when rollout is off', async () => {
      vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'off');
      try {
        mockDeviceRow();
        expect((await disabledApp.request('/api/v1/helper/chat/sessions', { headers: TOKEN })).status).toBe(403);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(buildHelperConfigUpdate).toHaveBeenCalledWith('dev-1', 'org-1', { revokeOnDisable: false });
    });

    it('refuses an ordinary helper route with 403 helper_disabled', async () => {
      mockDeviceRow();
      const res = await disabledApp.request('/api/v1/helper/chat/sessions', { headers: TOKEN });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'Breeze Helper is disabled for this device by policy',
        code: 'helper_disabled',
      });
      expect(withDbAccessContext).not.toHaveBeenCalled();
    });

    it('refuses GET /helper/config too (no route is exempt)', async () => {
      mockDeviceRow();
      const res = await disabledApp.request('/api/v1/helper/config', { headers: TOKEN });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'helper_disabled' });
    });

    it('refuses extension /helper/* routes', async () => {
      mockDeviceRow();
      const res = await disabledApp.request('/api/v1/extensions/acme/helper/config', { headers: TOKEN });
      expect(res.status).toBe(403);
    });

    it('admits ordinary routes when the effective setting is enabled (control)', async () => {
      vi.mocked(buildHelperConfigUpdate).mockResolvedValue({ enabled: true } as never);
      mockDeviceRow();
      const res = await disabledApp.request('/api/v1/helper/chat/sessions', { headers: TOKEN });
      expect(res.status).toBe(200);
    });

    it('answers 503 when the effective setting cannot be resolved', async () => {
      vi.mocked(buildHelperConfigUpdate).mockRejectedValue(new Error('db down'));
      mockDeviceRow();
      const res = await disabledApp.request('/api/v1/helper/chat/sessions', { headers: TOKEN });
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('30');
    });
  });
});
