import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ME = 'user-123';
const ORG = '11111111-1111-4111-8111-111111111111';
const G1 = '6f1c1d36-3a4b-4c55-9a51-111111111111';
const G2 = '6f1c1d36-3a4b-4c55-9a51-222222222222';

const state = vi.hoisted(() => ({
  signedIn: true,
  denyPermission: false,
  scope: 'organization' as 'organization' | 'partner' | 'system',
  /** What each `db.select(...).from(...).where(...)` resolves to, in call order. */
  selects: [] as unknown[][],
  selectTables: [] as unknown[],
  updateResult: [] as unknown[],
  readable: new Set<string>(),
}));

const db = vi.hoisted(() => {
  const returning = vi.fn(async () => state.updateResult);
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));
  const select = vi.fn(() => ({
    from: (table: unknown) => {
      state.selectTables.push(table);
      return { where: async () => state.selects.shift() ?? [] };
    },
  }));
  return { update, set, where, returning, select };
});

vi.mock('../db', () => ({ db: { update: db.update, select: db.select } }));

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn((c: any, next: any) => {
      if (!state.signedIn) return c.json({ error: 'Unauthorized' }, 401);
      c.set('auth', {
        user: { id: ME },
        scope: state.scope,
        orgId: ORG,
        partnerId: null,
        accessibleOrgIds: [ORG],
        canAccessOrg: (orgId: string) => orgId === ORG,
        orgCondition: () => undefined,
      });
      return next();
    }),
    requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
      if (state.denyPermission || resource !== 'devices' || action !== 'read') return c.json({ error: 'Permission denied' }, 403);
      c.set('permissions', { permissions: [], orgId: ORG, scope: 'organization', allowedSiteIds: undefined });
      return next();
    }),
  };
});

const readableGroupIds = vi.hoisted(() => vi.fn(async (_tx: unknown, _auth: unknown, _perms: unknown, ids: readonly string[]) =>
  new Set(ids.filter((id) => state.readable.has(id)))));
vi.mock('../services/deviceListQuery/groups', () => ({ readableGroupIds }));

import { deviceGroups, users } from '../db/schema';
import { userDashboardGroupRoutes } from './userDashboardGroups';

const app = new Hono().route('/users', userDashboardGroupRoutes);
const PATH = '/users/me/preferences/dashboard-groups';
const render = (value: unknown) => new PgDialect().sqlToQuery(value as SQL);
const storedPrefs = (value: unknown) => [{ preferences: value }];
const groupRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Group ${id.slice(-4)}`,
  orgId: ORG,
  partnerId: null,
  siteId: null,
  type: 'static',
  filterConditions: null,
  filterRevision: 1,
  evaluatedRevision: 1,
  evaluatedAt: null,
  evaluationFailedOrgs: 0,
  evaluationFailedAt: null,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.signedIn = true;
  state.denyPermission = false;
  state.scope = 'organization';
  state.selects = [];
  state.selectTables = [];
  state.updateResult = [];
  state.readable = new Set();
});

describe('dashboard group routes', () => {
  it('answers 401 without a session', async () => {
    state.signedIn = false;
    expect((await app.request(PATH)).status).toBe(401);
    expect((await app.request(`${PATH}/${G1}`, { method: 'PUT' })).status).toBe(401);
    expect((await app.request(`${PATH}/${G1}`, { method: 'DELETE' })).status).toBe(401);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('answers 403 without devices read', async () => {
    state.denyPermission = true;
    expect((await app.request(PATH)).status).toBe(403);
    expect((await app.request(`${PATH}/${G1}`, { method: 'PUT' })).status).toBe(403);
    expect((await app.request(`${PATH}/${G1}`, { method: 'DELETE' })).status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('PUT on an unreadable group is 404 DEVICE_GROUP_NOT_FOUND and writes nothing', async () => {
    state.selects = [storedPrefs({ dashboardGroups: { v: 1, groupIds: [] } })];
    const res = await app.request(`${PATH}/${G1}`, { method: 'PUT' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('PUT writes one statement keyed on the caller, with both caps, and answers the stored ids', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({ dashboardGroups: { v: 1, groupIds: [G2] } })];
    state.updateResult = [{ groupIds: [G1] }];
    const res = await app.request(`${PATH}/${G1.toUpperCase()}`, { method: 'PUT' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { groupIds: [G1] } });
    expect(db.update).toHaveBeenCalledTimes(1);
    // G2 is stored but no longer readable: the write removes it.
    expect(readableGroupIds.mock.calls[0]![3]).toEqual([G1, G2]);
    const next = render((db.set.mock.calls[0] as unknown as [{ preferences: unknown }])[0].preferences);
    expect(next.params).toContain(G1);
    expect(next.params).toContain(JSON.stringify([G2]));
    const condition = render((db.where.mock.calls[0] as unknown[])[0]);
    expect(condition.params).toContain(ME);
    expect(condition.sql).toContain('octet_length');
    expect(condition.sql).toContain('jsonb_array_length');
  });

  it('PUT answers 409 DASHBOARD_GROUPS_LIMIT when the write matched no row because of the group cap', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({}), [{ groupsFit: false, bytesFit: true }]];
    const res = await app.request(`${PATH}/${G1}`, { method: 'PUT' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'DASHBOARD_GROUPS_LIMIT' });
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('PUT answers 400 PREFERENCES_TOO_LARGE when the write matched no row because of the size cap', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({}), [{ groupsFit: true, bytesFit: false }]];
    const res = await app.request(`${PATH}/${G1}`, { method: 'PUT' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PREFERENCES_TOO_LARGE' });
  });

  it('PUT asks the row why the write was refused with the statement it wrote', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({}), [{ groupsFit: false, bytesFit: true }]];
    await app.request(`${PATH}/${G1}`, { method: 'PUT' });
    expect(state.selectTables).toEqual([users, users]);
  });

  it('PUT writes again once when the row changed between the write and the check', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({}), [{ groupsFit: true, bytesFit: true }]];
    db.returning.mockResolvedValueOnce([]).mockResolvedValueOnce([{ groupIds: [G1] }]);
    const res = await app.request(`${PATH}/${G1}`, { method: 'PUT' });
    expect(res.status).toBe(200);
    expect(db.update).toHaveBeenCalledTimes(2);
  });

  it('PUT answers 404 when the user row is gone', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({}), []];
    expect((await app.request(`${PATH}/${G1}`, { method: 'PUT' })).status).toBe(404);
  });

  it('GET answers 404 when the user row is gone', async () => {
    state.selects = [[]];
    expect((await app.request(PATH)).status).toBe(404);
  });

  it('rejects a group id that is not a uuid without reading or writing', async () => {
    expect((await app.request(`${PATH}/nope`, { method: 'PUT' })).status).toBe(400);
    expect((await app.request(`${PATH}/nope`, { method: 'DELETE' })).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('DELETE does not read the group', async () => {
    state.updateResult = [{ groupIds: [] }];
    const res = await app.request(`${PATH}/${G1}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { groupIds: [] } });
    expect(readableGroupIds).not.toHaveBeenCalled();
    expect(state.selectTables).not.toContain(deviceGroups);
    expect(render((db.set.mock.calls[0] as unknown as [{ preferences: unknown }])[0].preferences).params).toContain(JSON.stringify([G1]));
    expect(render((db.where.mock.calls[0] as unknown[])[0]).params).toContain(ME);
  });

  it('DELETE answers 404 when it matched no row', async () => {
    expect((await app.request(`${PATH}/${G1}`, { method: 'DELETE' })).status).toBe(404);
  });

  it.each([
    ['a version other than 1', { dashboardGroups: { v: 2, groupIds: [G1] } }],
    ['a non-uuid id', { dashboardGroups: { v: 1, groupIds: ['nope'] } }],
    ['a duplicate id', { dashboardGroups: { v: 1, groupIds: [G1, G1] } }],
    ['a string', { dashboardGroups: 'x' }],
    ['preferences that are not an object', ['x']],
  ])('a malformed stored value (%s) reads as []', async (_name, preferences) => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs(preferences)];
    const res = await app.request(PATH);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('GET answers the readable groups in stored order and writes nothing', async () => {
    state.readable = new Set([G1, G2]);
    state.selects = [
      storedPrefs({ dashboardGroups: { v: 1, groupIds: [G2, G1] } }),
      [groupRow(G1), groupRow(G2, { orgId: null, partnerId: 'p-1', type: 'dynamic' })],
    ];
    const res = await app.request(PATH);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.map((group: { id: string }) => group.id)).toEqual([G2, G1]);
    expect(data[0]).toMatchObject({ ownerScope: 'partner', orgId: null, type: 'dynamic', evaluation: null });
    expect(data[1]).toMatchObject({ ownerScope: 'organization', orgId: ORG, type: 'static', evaluation: { state: 'current' } });
    expect(state.selectTables).toEqual([users, deviceGroups]);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('GET leaves out a stored group the caller cannot read', async () => {
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({ dashboardGroups: { v: 1, groupIds: [G2, G1] } }), [groupRow(G1)]];
    const { data } = await (await app.request(PATH)).json();
    expect(data.map((group: { id: string }) => group.id)).toEqual([G1]);
  });

  it('GET answers a partner group unredacted in a partner session', async () => {
    state.scope = 'partner';
    state.readable = new Set([G1]);
    state.selects = [storedPrefs({ dashboardGroups: { v: 1, groupIds: [G1] } }), [groupRow(G1, { orgId: null, partnerId: 'p-1' })]];
    const { data } = await (await app.request(PATH)).json();
    expect(data[0].evaluation).not.toBeNull();
  });

  it('is mounted before userRoutes in index.ts', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const mine = index.indexOf("api.route('/users', userDashboardGroupRoutes)");
    expect(mine).toBeGreaterThan(-1);
    expect(mine).toBeLessThan(index.indexOf("api.route('/users', userRoutes)"));
  });

  it('runs its auth middleware on its own paths only', async () => {
    const { authMiddleware } = await import('../middleware/auth');
    const shared = new Hono()
      .route('/users', userDashboardGroupRoutes)
      .route('/users', new Hono().get('/me', (c) => c.text('ok')));
    await shared.request('/users/me');
    expect(authMiddleware).not.toHaveBeenCalled();
  });
});
