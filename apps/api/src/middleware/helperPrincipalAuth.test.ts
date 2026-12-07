import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { helperRoutes } from '../routes/helper';
import { helperAuth } from './helperAuth';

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
