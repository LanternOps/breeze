import { Hono, type MiddlewareHandler } from 'hono';
import { expect, it, vi } from 'vitest';
import { helperRoutes } from './index';

const { auth, insert } = vi.hoisted(() => ({
  auth: vi.fn<MiddlewareHandler>(), insert: vi.fn(),
}));
vi.mock('../../middleware/helperAuth', async original => ({
  ...await original<typeof import('../../middleware/helperAuth')>(), helperAuth: auth,
}));
vi.mock('../../db', async original => ({
  ...await original<typeof import('../../db')>(), db: { insert },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../../services/aiModels/sessionModel', () => ({
  chooseSessionModel: async () => ({ model: 'test', offeringId: 'off', offeringPartnerId: 'partner', options: null }),
}));
vi.mock('../../services/helperPermissions', () => ({ resolveHelperPermissionLevelForDevice: async () => 'basic' }));
vi.mock('../../services/effectiveSettings', async original => ({
  ...await original<typeof import('../../services/effectiveSettings')>(), getEffectiveAiBudget: async () => ({ maxTurnsPerSession: 10 }),
}));

const app = new Hono().route('/helper', helperRoutes);
const device = { id: 'device', orgId: 'org', hostname: 'workstation', assistIdentityEnforcedAt: new Date() };
const principal = { id: 'issue', principalKey: 'win:S-1-5-1001', principalKind: 'windows_sid' as const, displayUsername: 'Alice' };

function authenticate(owner: typeof principal | null) {
  auth.mockImplementation(async (c, next) => {
    c.set('helperDevice', device as never);
    c.set('auth', { helperDevicePartnerId: 'partner' } as never);
    c.set('helperPrincipal', owner);
    await next();
  });
}

it('binds the newly created session to the attested principal independent of typed helperUser', async () => {
  authenticate(principal);
  const values = vi.fn(() => ({ returning: async () => [{ id: 'session' }] }));
  insert.mockReturnValue({ values });
  const response = await app.request('/helper/chat/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ principalKey: 'win:S-1-5-2002', helperUser: 'Bob' }),
  });
  expect(response.status).toBe(201);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({
    contextSnapshot: expect.objectContaining({ principalKey: principal.principalKey, helperUser: 'Bob' }),
  }));
});

it('requires a principal on every personal route of an enforced device before any credential has been minted', async () => {
  authenticate(null);
  const routes = new Map(helperRoutes.routes.filter(r => r.method !== 'ALL' && /^(?:\/chat\/|\/screenshots$)/.test(r.path))
    .map(r => [r.method + r.path, r]));
  expect(routes.size).toBeGreaterThanOrEqual(8);
  for (const route of routes.values()) {
    const response = await app.request('/helper' + route.path.replace(':id', 'session'), { method: route.method });
    expect([route.path, response.status, await response.text()]).toEqual([
      route.path, 401, expect.stringContaining('principal_required'),
    ]);
  }
});
