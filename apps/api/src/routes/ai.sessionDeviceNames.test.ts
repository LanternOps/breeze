import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { eq, type Column, type SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  listSessions: vi.fn(),
  searchSessions: vi.fn(),
  select: vi.fn(),
  permissions: { value: [] as Array<{ resource: string; action: string }> },
  auth: { value: {} as Record<string, unknown> },
}));

vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  db: { select: h.select },
}));
vi.mock('../services/aiAgent', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listSessions: h.listSessions,
  searchSessions: h.searchSessions,
}));
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  authMiddleware: async (c: any, next: any) => { c.set('auth', h.auth.value); await next(); },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (c: any, next: any) => { c.set('permissions', { permissions: h.permissions.value }); await next(); },
}));

import { aiRoutes } from './ai';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const session = (over: Record<string, unknown> = {}) => ({ id: 's1', title: 'Disk', orgId: ORG_A, deviceId: DEVICE, status: 'active', type: 'general', ...over });
const device = (over: Record<string, unknown> = {}) => ({ id: DEVICE, orgId: ORG_A, siteId: 'site-1', hostname: 'WKS-042', displayName: null, ...over });

let where: SQL | undefined;
function devicesAnswer(rows: unknown[]) {
  const chain = { from: () => chain, where: async (predicate: SQL) => { where = predicate; return rows; } };
  h.select.mockReturnValue(chain);
}
const app = () => new Hono().route('/ai', aiRoutes);

beforeEach(() => {
  h.select.mockReset();
  where = undefined;
  h.permissions.value = [{ resource: 'devices', action: 'read' }];
  h.auth.value = {
    user: { id: 'u1' }, scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A],
    orgCondition: (column: Column) => eq(column, ORG_A),
    canAccessOrg: () => true, canAccessSite: () => true,
  };
  h.listSessions.mockResolvedValue([session(), session({ id: 's2', deviceId: null })]);
  h.searchSessions.mockResolvedValue({ results: [session()], truncated: true });
});

describe('device names of past conversations', () => {
  it('names the device in the list, inside the organization filter', async () => {
    devicesAnswer([device({ displayName: 'Front desk' })]);
    const body = await (await app().request('/ai/sessions?status=active')).json();
    expect(body.data.map((row: { deviceName: string | null }) => row.deviceName)).toEqual(['Front desk', null]);
    expect(new PgDialect().sqlToQuery(where!).sql).toContain('"org_id"');
  });

  it('names it in the search, which also says when matches were left out', async () => {
    devicesAnswer([device()]);
    const body = await (await app().request('/ai/sessions/search?q=disk')).json();
    expect(body.data[0].deviceName).toBe('WKS-042');
    expect(body.truncated).toBe(true);
  });

  it('reads and sends no name without devices:read', async () => {
    h.permissions.value = [{ resource: 'ai_sessions', action: 'use' }];
    devicesAnswer([device()]);
    const body = await (await app().request('/ai/sessions')).json();
    expect(body.data[0].deviceName).toBeNull();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('sends no name of a device outside the sites of the caller', async () => {
    h.auth.value = { ...h.auth.value, canAccessSite: () => false };
    devicesAnswer([device()]);
    const body = await (await app().request('/ai/sessions')).json();
    expect(body.data[0].deviceName).toBeNull();
  });

  it('sends no name of a device that has moved to another organization', async () => {
    devicesAnswer([device({ orgId: ORG_B })]);
    const body = await (await app().request('/ai/sessions')).json();
    expect(body.data[0].deviceName).toBeNull();
  });
});
