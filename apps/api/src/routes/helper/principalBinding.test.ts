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
vi.mock('../../services/promptIdentity', () => ({ resolvePromptIdentity: async (_orgId: string) => null }));
vi.mock('../../services/helperPermissions', () => ({ resolveHelperPermissionLevelForDevice: async () => 'basic' }));
vi.mock('../../services/effectiveSettings', async original => ({
  ...await original<typeof import('../../services/effectiveSettings')>(), getEffectiveAiBudget: async () => ({ maxTurnsPerSession: 10 }),
}));

vi.mock('../../services', async original => ({
  ...await original<typeof import('../../services')>(), getRedis: () => ({}), rateLimiter: vi.fn(),
}));
vi.mock('../../services/screenshotStorage', async original => ({
  ...await original<typeof import('../../services/screenshotStorage')>(), storeScreenshot: async () => ({ id: 'shot' }),
}));

const app = new Hono().route('/helper', helperRoutes);
const device = { id: 'device', orgId: 'org', hostname: 'workstation', assistIdentityEnforcedAt: new Date() };
const principal = { id: 'issue', principalKey: 'win:S-1-5-1001', principalKind: 'windows_sid' as const, displayUsername: 'Alice' };

type Owner = Omit<typeof principal, 'displayUsername'> & { displayUsername: string | null };

function authenticate(owner: Owner | null) {
  auth.mockImplementation(async (c, next) => {
    c.set('helperDevice', device as never);
    c.set('auth', { helperDevicePartnerId: 'partner' } as never);
    c.set('helperPrincipal', owner);
    await next();
  });
}

it.each(['Alice', null])('stores and returns the attested session owner name (%s)', async displayUsername => {
  authenticate({ ...principal, displayUsername });
  const values = vi.fn(() => ({ returning: async () => [{ id: 'session' }] }));
  insert.mockReturnValue({ values });
  const response = await app.request('/helper/chat/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ principalKey: 'win:S-1-5-2002', helperUser: 'someone-else' }),
  });
  expect(response.status).toBe(201);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({
    contextSnapshot: expect.objectContaining({ principalKey: principal.principalKey, helperUser: displayUsername }),
  }));
  expect(await response.json()).toMatchObject({ helperUser: displayUsername });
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

it('isolates screenshot upload budgets by owner and preserves the budget across token rotation', async () => {
  const { rateLimiter } = await import('../../services');
  const seen = new Set<string>();
  vi.mocked(rateLimiter).mockImplementation(async (_redis, key) => {
    const allowed = !seen.has(key);
    seen.add(key);
    return { allowed, remaining: 0, resetAt: new Date() };
  });
  const upload = () => app.request('/helper/screenshots', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: 'eA==', width: 1, height: 1 }),
  });
  authenticate(principal);
  expect((await upload()).status).toBe(200);
  authenticate({ ...principal, id: 'replacement' });
  expect((await upload()).status).toBe(429);
  authenticate({ ...principal, id: 'other', principalKey: 'win:S-1-5-2002' });
  expect((await upload()).status).toBe(200);
});
