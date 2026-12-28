import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, inArray, type SQL } from 'drizzle-orm';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '11111111-1111-4111-8111-999999999999';
const SITE_A = '22222222-2222-4222-8222-222222222221';
const DEVICE_A = '33333333-3333-4333-8333-333333333331';

const listStorageRunwayMock = vi.hoisted(() => vi.fn());
vi.mock('../services/storageRunway', () => ({
  listStorageRunway: listStorageRunwayMock,
  STORAGE_RUNWAY_MAX_LIMIT: 100,
}));

const requireScopeMock = vi.hoisted(() => vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()));
const requirePermissionMock = vi.hoisted(() => vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()));
vi.mock('../middleware/auth', () => ({
  requireScope: requireScopeMock,
  requirePermission: requirePermissionMock,
}));

import { analyticsStorageRunwayRoutes } from './analyticsStorageRunway';

type Caller = {
  auth: Record<string, unknown>;
  permissions?: { allowedSiteIds?: string[] };
};

let caller: Caller;

function orgCaller(extra: Record<string, unknown> = {}): Caller {
  return {
    auth: {
      scope: 'organization',
      orgId: ORG_ID,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: undefined,
      ...extra,
    },
  };
}

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, caller.auth as never);
    if (caller.permissions) c.set('permissions' as never, caller.permissions as never);
    await next();
  });
  app.route('/analytics', analyticsStorageRunwayRoutes);
  return app;
}

const dialect = new PgDialect();
/** The SQL text and bound values the scope conditions render to. */
function renderScope(scope: ReadonlyArray<SQL | undefined>): { sql: string; params: unknown[] } {
  const combined = and(...scope);
  if (!combined) return { sql: '', params: [] };
  return dialect.sqlToQuery(combined);
}

const EMPTY = { data: [], pagination: { page: 1, limit: 50, total: 0 }, gatheringCount: 0 };

describe('GET /analytics/storage-runway', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T23:59:59Z'));
    listStorageRunwayMock.mockReset();
    listStorageRunwayMock.mockResolvedValue(EMPTY);
    caller = orgCaller();
  });

  it('requires organization, partner or system scope and devices.read', () => {
    expect(requireScopeMock).toHaveBeenCalledWith('organization', 'partner', 'system');
    expect(requirePermissionMock).toHaveBeenCalledWith('devices', 'read');
  });

  it('defaults to 90 days, page 1, limit 50', async () => {
    const res = await buildApp().request('/analytics/storage-runway');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(EMPTY);
    expect(listStorageRunwayMock).toHaveBeenCalledTimes(1);
    const params = listStorageRunwayMock.mock.calls[0]![0];
    expect(params).toMatchObject({ withinDays: 90, page: 1, limit: 50, today: '2026-12-03' });
    const scope = renderScope(params.scope);
    expect(scope.sql).toContain('"device_volumes"."org_id" = $1');
    expect(scope.params).toEqual([ORG_ID]);
  });

  it.each([
    ['withinDays=30', 30], ['withinDays=180', 180], ['withinDays=all', 'all'],
  ] as const)('passes %s through', async (q, expected) => {
    const res = await buildApp().request(`/analytics/storage-runway?${q}&page=3&limit=100`);
    expect(res.status).toBe(200);
    expect(listStorageRunwayMock.mock.calls[0]![0]).toMatchObject({ withinDays: expected, page: 3, limit: 100 });
  });

  it.each([
    ['withinDays=45'], ['withinDays=ALL'], ['limit=101'], ['limit=0'], ['limit=abc'], ['limit=2.5'],
    ['page=0'], ['page=1.5'], ['page='], ['page=-1'], ['orgId=nope'], ['orgId='],
  ])('rejects %s with 400 and never queries', async (q) => {
    const res = await buildApp().request(`/analytics/storage-runway?${q}`);
    expect(res.status).toBe(400);
    expect(listStorageRunwayMock).not.toHaveBeenCalled();
  });

  it('rejects an orgId the caller cannot reach with 403 and never queries', async () => {
    const res = await buildApp().request(`/analytics/storage-runway?orgId=${OTHER_ORG}`);
    expect(res.status).toBe(403);
    expect(listStorageRunwayMock).not.toHaveBeenCalled();
  });

  it('narrows a partner caller to the selected org, keeping the token reach', async () => {
    caller = {
      auth: {
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [ORG_ID, OTHER_ORG],
        canAccessOrg: (id: string) => [ORG_ID, OTHER_ORG].includes(id),
        // A real token condition, so the render shows the selection is ANDed with it.
        orgCondition: (col: PgColumn) => inArray(col, [ORG_ID, OTHER_ORG]),
      },
    };
    const res = await buildApp().request(`/analytics/storage-runway?orgId=${OTHER_ORG}`);
    expect(res.status).toBe(200);
    const scope = renderScope(listStorageRunwayMock.mock.calls[0]![0].scope);
    expect(scope.params).toEqual([OTHER_ORG, ORG_ID, OTHER_ORG]);
  });

  it('an empty site list returns an empty page without querying', async () => {
    caller.permissions = { allowedSiteIds: [] };
    const res = await buildApp().request('/analytics/storage-runway?page=2&limit=10');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], pagination: { page: 2, limit: 10, total: 0 }, gatheringCount: 0 });
    expect(listStorageRunwayMock).not.toHaveBeenCalled();
  });

  it('a malformed site list fails closed', async () => {
    caller.permissions = { allowedSiteIds: null as never };
    const res = await buildApp().request('/analytics/storage-runway');
    expect(await res.json()).toEqual(EMPTY);
    expect(listStorageRunwayMock).not.toHaveBeenCalled();
  });

  it('passes the site allowlist as a condition on the device\'s site', async () => {
    caller.permissions = { allowedSiteIds: [SITE_A] };
    await buildApp().request('/analytics/storage-runway');
    const scope = renderScope(listStorageRunwayMock.mock.calls[0]![0].scope);
    expect(scope.sql).toContain('"devices"."site_id" in ($2)');
    expect(scope.params).toEqual([ORG_ID, SITE_A]);
  });

  it('passes the exact-device allowlist as a condition', async () => {
    caller = orgCaller({ allowedDeviceIds: [DEVICE_A] });
    await buildApp().request('/analytics/storage-runway');
    const scope = renderScope(listStorageRunwayMock.mock.calls[0]![0].scope);
    expect(scope.sql).toContain('"device_volumes"."device_id" in ($2)');
    expect(scope.params).toEqual([ORG_ID, DEVICE_A]);
  });

  it('an empty exact-device allowlist returns an empty page without querying', async () => {
    caller = orgCaller({ allowedDeviceIds: [] });
    const res = await buildApp().request('/analytics/storage-runway');
    expect(await res.json()).toEqual(EMPTY);
    expect(listStorageRunwayMock).not.toHaveBeenCalled();
  });

  it('a failed read is a 500, not an empty page', async () => {
    listStorageRunwayMock.mockRejectedValue(new Error('boom'));
    const app = buildApp();
    app.onError((_err, c) => c.json({ error: 'Internal Server Error' }, 500));
    const res = await app.request('/analytics/storage-runway');
    expect(res.status).toBe(500);
  });
});
