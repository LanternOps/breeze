import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { state, select, listFlows, flowsEnabled } = vi.hoisted(() => ({
  state: { auth: {} as Record<string, unknown> },
  select: vi.fn(),
  listFlows: vi.fn(),
  flowsEnabled: vi.fn(() => true),
}));
vi.mock('../db', () => ({
  db: { select, execute: vi.fn(async () => [{ prior_ms: '60000' }]) },
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../services/flows/service', () => ({ listFlows }));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  flowsEnabled,
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: (c: any, next: any) => {
    c.set('auth', state.auth);
    return next();
  },
}));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(),
}));

import { getUserPermissions } from '../services/permissions';
import { searchRoutes } from './search';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const flow = { id: 'flow-1', name: 'Nightly cleanup', orgId: ORG_A, status: 'paused' };

function perms(...resources: string[]) {
  vi.mocked(getUserPermissions).mockResolvedValue({
    permissions: resources.map((resource) => ({ resource, action: 'read' })), partnerId: 'p', orgId: null, roleId: 'r', scope: 'partner',
  } as never);
}

describe('GET /search?include=flows', () => {
  let app: Hono;
  beforeEach(() => {
    vi.clearAllMocks();
    flowsEnabled.mockReturnValue(true);
    listFlows.mockResolvedValue({ flows: [flow, { ...flow, id: 'flow-2', orgId: null, status: 'draft' }], total: 2 });
    select.mockReturnValue({ from: () => ({ where: async () => [{ id: ORG_A, name: 'Acme' }] }) });
    state.auth = {
      user: { id: 'u' }, scope: 'partner', orgId: null, partnerId: 'p', accessibleOrgIds: [ORG_A, ORG_B],
      canAccessOrg: (id: string) => id === ORG_A || id === ORG_B, orgCondition: () => undefined,
    };
    perms('automations');
    app = new Hono().route('/search', searchRoutes);
  });

  it('returns the flows of the list, with status, link and organization', async () => {
    const res = await app.request(`/search?q=nightly&include=flows&orgId=${ORG_A}&preferOrgId=${ORG_B}&limit=8`);
    expect(res.status).toBe(200);
    expect(listFlows).toHaveBeenCalledExactlyOnceWith(state.auth, { search: 'nightly', orgId: ORG_A, preferOrgId: ORG_B, limit: 3 });
    expect((await res.json()).results).toEqual([
      { id: 'flow-1', type: 'flows', title: 'Nightly cleanup', description: 'paused', href: '/flows/flow-1', orgId: ORG_A, orgName: 'Acme' },
      { id: 'flow-2', type: 'flows', title: 'Nightly cleanup', description: 'draft', href: '/flows/flow-2', orgId: null, orgName: null },
    ]);
  });

  it.each([
    ['without the parameter', '/search?q=nightly', () => {}],
    ['while flows are switched off', '/search?q=nightly&include=flows', () => flowsEnabled.mockReturnValue(false)],
    ['without automations:read', '/search?q=nightly&include=flows', () => perms('reports')],
    ['for an automation principal, which the flow routes refuse', '/search?q=nightly&include=flows', () => { Object.assign(state.auth, { principal: { kind: 'flow' } }); }],
  ])('has no flows %s', async (_name, path, arrange) => {
    arrange();
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [] });
    expect(listFlows).not.toHaveBeenCalled();
  });

  it('says that there are more flows than it gives', async () => {
    listFlows.mockResolvedValue({ flows: [1, 2, 3].map((n) => ({ ...flow, id: `flow-${n}` })), total: 3 });
    const body = await (await app.request('/search?q=nightly&include=flows&limit=8')).json();
    expect(body.results.map((r: { id: string }) => r.id)).toEqual(['flow-1', 'flow-2']);
    expect(body.more).toEqual(['flows']);
  });

  it('says that flows are missing when they cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    listFlows.mockRejectedValue(new Error('boom'));
    const res = await app.request('/search?q=nightly&include=flows');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [], incomplete: ['flows'] });
    log.mockRestore();
  });

  it('refuses an unknown kind', async () => {
    expect((await app.request('/search?q=nightly&include=secrets')).status).toBe(400);
  });
});
