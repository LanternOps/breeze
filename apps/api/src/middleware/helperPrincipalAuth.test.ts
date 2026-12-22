import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { helperRoutes } from '../routes/helper';
import { helperAuth } from './helperAuth';
import { allowAssistPrincipal, requireAssistPrincipal } from './helperPrincipalAuth';

const { live, settings, state, tenantState } = vi.hoisted(() => ({
  live: vi.fn(), settings: vi.fn(), tenantState: vi.fn(), state: { status: 'online', organizationType: 'customer' },
}));
vi.mock('../services/helperPrincipalTokens', async original => ({
  ...await original<typeof import('../services/helperPrincipalTokens')>(), lookupLivePrincipalToken: live,
}));
vi.mock('../db', async original => ({
  ...await original<typeof import('../db')>(),
  db: { select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{
    ...state, id: 'device', orgId: 'org', agentId: 'agent', ownershipEpoch: 1, helperTokenHash: null,
  }] }) }) }) }) },
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  withDbAccessContext: (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
}));
// The per-source budget fails closed without Redis; these cases are about the checks after it.
vi.mock('../services/credentialLookupSourceLimit', async original => ({
  ...await original<typeof import('../services/credentialLookupSourceLimit')>(),
  enforceCredentialLookupSourceLimit: vi.fn(async () => null),
}));
vi.mock('../services/promptIdentity', () => ({ resolveDevicePromptIdentity: async () => ({ state: 'cleared' }) }));
vi.mock('../services/helperSettings', () => ({ buildHelperConfigUpdate: settings }));
vi.mock('../services/tenantStatus', async original => ({
  ...await original<typeof import('../services/tenantStatus')>(), getAgentTenantState: tenantState,
}));

const app = new Hono().route('/helper', helperRoutes);
const headers = { authorization: 'Bearer brz_p_' + 'a'.repeat(64) };
beforeEach(() => {
  vi.clearAllMocks();
  tenantState.mockResolvedValue('active');
  Object.assign(state, { status: 'online', organizationType: 'customer' });
  live.mockResolvedValue({ id: 'issuance', deviceId: 'device', orgId: 'org', agentId: 'agent',
    ownershipEpoch: 1, principalKey: 'win:S-1-5-1001', principalKind: 'windows_sid', displayUsername: 'Alice' });
  settings.mockResolvedValue({ enabled: false });
});
it.each([
  ['decommissioned', 'unassigned_pool', false, 'active', 403, 'decommissioned'],
  ['quarantined', 'unassigned_pool', false, 'active', 403, 'quarantined'],
  ['quarantined', 'unassigned_pool', true, 'active', 401, 'Invalid agent credentials'],
  ['online', 'unassigned_pool', false, null, 401, 'Invalid agent credentials'],
  ['online', 'unassigned_pool', false, 'active', 403, 'device_pending_assignment'],
  ['online', 'customer', false, 'active', 403, 'helper_disabled'],
] as const)('checks status %s, org %s, suspension %s and tenant state %s in order', async (status, organizationType, suspended, tenant, code, body) => {
  Object.assign(state, { status, organizationType, agentTokenSuspendedAt: suspended ? new Date() : null });
  tenantState.mockResolvedValue(tenant);
  const response = await app.request('/helper/chat/sessions', { headers });
  expect(response.status).toBe(code);
  expect(await response.text()).toContain(body);
  expect(settings).toHaveBeenCalledTimes(body === 'helper_disabled' ? 1 : 0);
});
it('a revoked credential is refused at tool-results mid-conversation', async () => {
  live.mockResolvedValue(null);
  const response = await app.request('/helper/chat/sessions/session/tool-results', { method: 'POST', headers });
  expect(response.status).toBe(401);
  expect(live).toHaveBeenCalledOnce();
  expect(settings).not.toHaveBeenCalled();
});
it('extension helper auth keeps its own credential surface', async () => {
  const extension = new Hono().use('*', helperAuth).get('/probe', c => c.text('ok'));
  expect((await extension.request('/probe', { headers })).status).toBe(401);
  expect(live).not.toHaveBeenCalled();
});

it('checks the current partner mode and verified owner when a personal chat turn displays a card', async () => {
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
  vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  try {
    settings.mockResolvedValue({ enabled: true, showRequestSupport: true });
    const probe = new Hono().use('*', allowAssistPrincipal, helperAuth, requireAssistPrincipal).post('/helper/chat/sessions/:id/messages', async c => {
      expect(c.get('allowAssistPrincipal')).toBe(true);
      expect(c.get('helperPrincipal')?.id).toBe('issuance');
      const canDisplay = c.get('helperCanProposeRequest');
      expect(c.get('helperDevice').serviceManagementMode).toBe('native');
      expect(await canDisplay?.()).toBe(true);
      expect(settings).toHaveBeenLastCalledWith('device', 'org', {
        skipCacheRead: true, skipCacheWrite: true, revokeOnDisable: false,
      });
      settings.mockResolvedValue({ enabled: true, showRequestSupport: false });
      expect(await canDisplay?.()).toBe(false);
      settings.mockResolvedValue({ enabled: true, showRequestSupport: true });
      live.mockResolvedValue(null);
      expect(await canDisplay?.()).toBe(false);
      return c.text('ok');
    });
    expect((await probe.request('/helper/chat/sessions/session/messages', { method: 'POST', headers })).status).toBe(200);
  } finally {
    vi.unstubAllEnvs();
  }
});
