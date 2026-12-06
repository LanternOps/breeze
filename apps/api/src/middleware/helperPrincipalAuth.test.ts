import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { helperRoutes } from '../routes/helper';
import { helperAuth } from './helperAuth';

const { live, settings, state } = vi.hoisted(() => ({
  live: vi.fn(), settings: vi.fn(), state: { status: 'online', organizationType: 'customer' },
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
  ...await original<typeof import('../services/tenantStatus')>(), getAgentTenantState: async () => 'active',
}));

const app = new Hono().route('/helper', helperRoutes);
const headers = { authorization: 'Bearer brz_p_' + 'a'.repeat(64) };
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { status: 'online', organizationType: 'customer' });
  live.mockResolvedValue({ id: 'issuance', deviceId: 'device', orgId: 'org', agentId: 'agent',
    ownershipEpoch: 1, principalKey: 'win:S-1-5-1001', principalKind: 'windows_sid', displayUsername: 'Alice' });
  settings.mockResolvedValue({ enabled: false });
});
it.each([
  ['decommissioned', 'unassigned_pool', 'decommissioned'],
  ['online', 'unassigned_pool', 'device_pending_assignment'],
  ['online', 'customer', 'helper_disabled'],
])('a brz_p_ token passes the same lifecycle, parked and enabled gates (%s, %s)', async (status, organizationType, body) => {
  Object.assign(state, { status, organizationType });
  const response = await app.request('/helper/chat/sessions', { headers });
  expect(response.status).toBe(403);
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
