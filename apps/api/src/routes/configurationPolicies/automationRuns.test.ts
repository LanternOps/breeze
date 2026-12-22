import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { readableMock, listMock, state } = vi.hoisted(() => ({
  readableMock: vi.fn(),
  listMock: vi.fn(),
  state: { permissions: new Set<string>(), allowedSiteIds: undefined as string[] | undefined },
}));

vi.mock('../../services/configPolicyAutomationRuns', () => ({
  readableConfigPolicy: readableMock,
  listConfigPolicyAutomationRuns: listMock,
  CONFIG_POLICY_RUN_PAGE_DEFAULT: 25,
  CONFIG_POLICY_RUN_PAGE_MAX: 100,
}));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: (_c: any, next: any) => next(),
  requireScope: () => (_c: any, next: any) => next(),
  requirePermission: (resource: string, action: string) => (c: any, next: any) =>
    state.permissions.has(`${resource}.${action}`) ? next() : c.json({ error: 'Permission denied' }, 403),
}));

import { automationRunRoutes } from './automationRuns';

const ORG = '11111111-1111-4111-8111-111111111111';
const POLICY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RUN_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RUN_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AUTH = { scope: 'organization', orgId: ORG, user: { id: 'u1', email: 'u@example.com' } };

function makeApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', AUTH as any);
    c.set('permissions', (state.allowedSiteIds ? { allowedSiteIds: state.allowedSiteIds } : {}) as any);
    await next();
  });
  app.route('/', automationRunRoutes);
  return app;
}

function listItem(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    automationId: null,
    configPolicyId: POLICY,
    itemKey: ITEM_KEY,
    itemName: 'Nightly cleanup',
    triggeredBy: 'schedule:slot',
    status: 'success',
    skipReason: null,
    devicesNotAdmitted: null,
    devicesTargeted: 2,
    devicesSucceeded: 2,
    devicesFailed: 0,
    logs: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = new Set(['devices.read', 'automations.read']);
  state.allowedSiteIds = undefined;
  readableMock.mockResolvedValue({ id: POLICY, orgId: ORG, partnerId: null });
  listMock.mockResolvedValue({ data: [listItem(RUN_1), listItem(RUN_2)], nextCursor: RUN_2 });
});

describe('GET /:id/automation-runs', () => {
  it('lists runs of one item key newest first with keyset paging', async () => {
    const res = await makeApp().request(`/${POLICY}/automation-runs?itemKey=${ITEM_KEY}&cursor=${RUN_1}&limit=2`);
    expect(res.status).toBe(200);
    expect(listMock).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'organization', allowedSiteIds: undefined }),
      { policyId: POLICY, itemKey: ITEM_KEY, cursor: RUN_1, limit: 2 },
    );
    const body = await res.json();
    expect(body.data.map((run: { id: string }) => run.id)).toEqual([RUN_1, RUN_2]);
    expect(body.pagination).toEqual({ limit: 2, nextCursor: RUN_2 });
  });

  it('without itemKey lists every run of the policy, older name-only runs included', async () => {
    listMock.mockResolvedValue({ data: [listItem(RUN_1, { itemKey: null })], nextCursor: null });
    const res = await makeApp().request(`/${POLICY}/automation-runs`);
    expect(res.status).toBe(200);
    expect(listMock).toHaveBeenCalledWith(expect.anything(), { policyId: POLICY, limit: 25 });
    const body = await res.json();
    expect(body.data).toEqual([expect.objectContaining({ id: RUN_1, itemKey: null, itemName: 'Nightly cleanup' })]);
    expect(body.pagination).toEqual({ limit: 25, nextCursor: null });
  });

  it('404 for a policy the caller cannot read', async () => {
    readableMock.mockResolvedValue(null);
    const res = await makeApp().request(`/${POLICY}/automation-runs?itemKey=${ITEM_KEY}`);
    expect(res.status).toBe(404);
    expect(listMock).not.toHaveBeenCalled();
  });

  it('a site-restricted reader sees counts but only devices in their sites', async () => {
    // The projection itself is covered against a database in
    // configPolicyAutomationRunList.integration.test.ts; the route must hand
    // the reader's site grant to it.
    state.allowedSiteIds = ['site-a'];
    const res = await makeApp().request(`/${POLICY}/automation-runs?itemKey=${ITEM_KEY}`);
    expect(res.status).toBe(200);
    expect(listMock).toHaveBeenCalledWith(
      expect.objectContaining({ allowedSiteIds: ['site-a'] }),
      expect.anything(),
    );
  });

  it('400 for a malformed item key, cursor or limit', async () => {
    for (const query of ['itemKey=nope', 'cursor=nope', 'limit=0', 'limit=101', 'limit=abc']) {
      const res = await makeApp().request(`/${POLICY}/automation-runs?${query}`);
      expect(res.status, query).toBe(400);
    }
    expect((await makeApp().request('/not-a-uuid/automation-runs')).status).toBe(400);
    expect(listMock).not.toHaveBeenCalled();
  });

  it('400 when the cursor is not a run of this list', async () => {
    listMock.mockResolvedValue('invalid_cursor');
    const res = await makeApp().request(`/${POLICY}/automation-runs?cursor=${RUN_1}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_cursor' });
  });

  it('needs the policy read and the automation read permission', async () => {
    state.permissions = new Set(['devices.read']);
    expect((await makeApp().request(`/${POLICY}/automation-runs`)).status).toBe(403);
    state.permissions = new Set(['automations.read']);
    expect((await makeApp().request(`/${POLICY}/automation-runs`)).status).toBe(403);
    expect(readableMock).not.toHaveBeenCalled();
  });
});
