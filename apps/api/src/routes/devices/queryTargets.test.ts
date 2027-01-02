import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {},
}));

const gates = vi.hoisted(() => ({ scopes: [] as string[][], permissions: [] as string[][], denyPermission: false }));

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_A,
        partnerId: null,
        accessibleOrgIds: [ORG_A],
        canAccessOrg: (orgId: string) => orgId === ORG_A,
        orgCondition: () => undefined,
      });
      return next();
    }),
    requireScope: vi.fn((...scopes: string[]) => {
      gates.scopes.push(scopes);
      return async (_c: any, next: any) => next();
    }),
    requirePermission: vi.fn((...permission: string[]) => {
      gates.permissions.push(permission);
      return async (c: any, next: any) => {
        if (gates.denyPermission) return c.json({ error: 'Permission denied' }, 403);
        c.set('permissions', { permissions: [], orgId: ORG_A, scope: 'organization', allowedSiteIds: undefined });
        return next();
      };
    }),
  };
});

const svc = vi.hoisted(() => ({ calls: [] as Array<{ kind: string; request: unknown }> }));
vi.mock('../../services/deviceListQuery/targets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceListQuery/targets')>();
  return {
    ...actual,
    preflightMatchingTargets: vi.fn(async (_a: unknown, _p: unknown, request: unknown) => {
      svc.calls.push({ kind: 'preflight', request });
      return { counts: {} };
    }),
    resolveMatchingTargets: vi.fn(async (...args: unknown[]) => {
      svc.calls.push({ kind: 'resolve', request: args[2] });
      // The real service for refusals the route must map (unknown action, 403s).
      return actual.resolveMatchingTargets(...(args as Parameters<typeof actual.resolveMatchingTargets>));
    }),
  };
});

import { deviceQueryTargetsRoutes } from './queryTargets';
import { PERMISSIONS } from '../../services/permissions';

const app = new Hono().route('/devices', deviceQueryTargetsRoutes);
const QUERY = { scope: {}, class: 'agent', page: 1, pageSize: 50 };
const post = (body: unknown) => app.request('/devices/query/targets', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

beforeEach(() => {
  svc.calls.length = 0;
  gates.denyPermission = false;
});

describe('POST /devices/query/targets', () => {
  it('requires DEVICES_READ and an organization, partner or system scope', async () => {
    expect(gates.permissions).toContainEqual([PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action]);
    expect(gates.scopes).toContainEqual(['organization', 'partner', 'system']);
    gates.denyPermission = true;
    expect((await post({ query: QUERY, countOnly: true, actions: ['reboot'] })).status).toBe(403);
    expect(svc.calls).toHaveLength(0);
  });

  it('countOnly goes to the preflight, action to the resolution', async () => {
    expect((await post({ query: QUERY, countOnly: true, actions: ['reboot', 'wake'] })).status).toBe(200);
    expect(svc.calls[0]).toMatchObject({ kind: 'preflight', request: { actions: ['reboot', 'wake'], excluded: [] } });
  });

  it('a body that is not JSON, both shapes at once, a bad row id or more than 1,000 excluded rows is 400', async () => {
    const bad = [
      '{not json',
      { query: QUERY, countOnly: true, actions: ['reboot'], action: 'reboot' },
      { query: QUERY, action: 'reboot', excluded: ['agent:not-a-uuid'] },
      { query: QUERY, action: 'reboot', excluded: Array.from({ length: 1001 }, (_, i) => `agent:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) },
      { query: { ...QUERY, pageSize: 7 }, action: 'reboot' },
      { query: QUERY, countOnly: true, actions: [] },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
    }
    expect(svc.calls).toHaveLength(0);
  });

  it('an unknown action and compare are 400 from the service, an organization outside the caller is 403', async () => {
    for (const action of ['format-disk', 'compare']) {
      const res = await post({ query: QUERY, action });
      expect(res.status, action).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['action'] } });
    }
    const res = await post({ query: { ...QUERY, scope: { orgIds: ['33333333-3333-4333-8333-333333333333'] } }, action: 'reboot' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('a scalar operand for in is 400 at its value, for the resolution (real service)', async () => {
    const query = { ...QUERY, filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'in', value: 'x' }] } };
    for (const body of [{ query, action: 'reboot' }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 0, 'value'] } });
    }
  });
});
