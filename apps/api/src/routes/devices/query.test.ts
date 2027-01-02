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

const run = vi.hoisted(() => ({ impl: null as null | ((...args: unknown[]) => Promise<unknown>) }));
vi.mock('../../services/deviceListQuery/run', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceListQuery/run')>();
  return {
    ...actual,
    runDeviceListQuery: vi.fn((...args: unknown[]) => (run.impl ? run.impl(...args) : actual.runDeviceListQuery(...(args as Parameters<typeof actual.runDeviceListQuery>)))),
  };
});

import { deviceQueryRoutes } from './query';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import { DeviceListQueryError, deviceGroupNotFound, listAccessDenied, listQueryTimeout } from '../../services/deviceListQuery/errors';

const PAGE = {
  data: [],
  pagination: { page: 1, pageSize: 50, total: 0 },
  appliedSort: null,
  evaluatedAt: '2026-12-12T00:00:00.000Z',
};
const QUERY = { scope: {}, class: 'agent', page: 1, pageSize: 50 };

function post(body: unknown, raw = false) {
  const app = new Hono();
  app.route('/devices', deviceQueryRoutes);
  return app.request('/devices/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.mocked(runDeviceListQuery).mockClear();
  run.impl = async () => PAGE;
  gates.denyPermission = false;
});

describe('POST /devices/query', () => {
  it('ok: 200 with the page, the parsed query and the caller passed through', async () => {
    const res = await post({ ...QUERY, search: '  web  ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PAGE);
    const [auth, permissions, query] = vi.mocked(runDeviceListQuery).mock.calls[0]!;
    expect(auth).toMatchObject({ orgId: ORG_A });
    expect(permissions).toMatchObject({ orgId: ORG_A });
    expect(query).toMatchObject({ search: 'web', class: 'agent' });
  });

  it('requires DEVICES_READ in organization, partner or system scope', () => {
    expect(gates.permissions).toContainEqual(['devices', 'read']);
    expect(gates.scopes).toContainEqual(['organization', 'partner', 'system']);
  });

  it('a caller without DEVICES_READ never reaches the query', async () => {
    gates.denyPermission = true;
    const res = await post(QUERY);
    expect(res.status).toBe(403);
    expect(runDeviceListQuery).not.toHaveBeenCalled();
  });

  it('schema: 400 INVALID_LIST_QUERY with details.path', async () => {
    const res = await post({ ...QUERY, pageSize: 500 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['pageSize'] } });
    expect(runDeviceListQuery).not.toHaveBeenCalled();
  });

  it('schema: a filter past its bounds is 400 with the path of the excess', async () => {
    const conditions = Array.from({ length: 21 }, () => ({ field: 'osType', operator: 'equals', value: 'windows' }));
    const res = await post({ ...QUERY, filter: { operator: 'AND', conditions } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 20] } });
  });

  it('a body that is not JSON is 400', async () => {
    const res = await post('{not json', true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
  });

  it("class 'all' with a sort key outside the common projection is 400 (real service)", async () => {
    run.impl = null; // the real service, which refuses before any read
    const res = await post({ ...QUERY, class: 'all', sort: { key: 'cpu', dir: 'asc' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } });
  });

  it('an unknown filter field is 400 with the condition path (real service)', async () => {
    run.impl = null;
    const res = await post({ ...QUERY, filter: { operator: 'AND', conditions: [{ field: 'nope', operator: 'equals', value: 'x' }] } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 0, 'field'] } });
  });

  it('an organization outside the caller is 403 ACCESS_DENIED (real service)', async () => {
    run.impl = null;
    const res = await post({ ...QUERY, scope: { orgIds: ['22222222-2222-4222-8222-222222222222'] } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it.each([
    ['site outside the allowlist', listAccessDenied('Access to this site denied'), 403, 'ACCESS_DENIED'],
    ['unreadable group', deviceGroupNotFound(), 404, 'DEVICE_GROUP_NOT_FOUND'],
    ['statement over budget', listQueryTimeout(), 503, 'LIST_QUERY_TIMEOUT'],
  ] as Array<[string, DeviceListQueryError, number, string]>)('%s: %i %s, never a partial page', async (_label, error, status, code) => {
    run.impl = async () => { throw error; };
    const res = await post(QUERY);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toMatchObject({ code });
    expect(body).not.toHaveProperty('data');
  });

  describe('the log line of a timeout', () => {
    const RING = '33333333-3333-4333-8333-333333333333';
    const logged = async (error: Error, body: unknown) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        run.impl = async () => { throw error; };
        const res = await post(body);
        return { res, lines: warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('device_list_query_timeout')) };
      } finally {
        warn.mockRestore();
      }
    };

    it('one line: the read, the projection names, the sort key and the time, and nothing the caller typed', async () => {
      const { res, lines } = await logged(listQueryTimeout(new Error('canceling statement'), 'page'), {
        ...QUERY,
        scope: { orgIds: [ORG_A] },
        search: 'secret-search',
        filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'secret-host' }] },
        include: [{ name: 'patch', args: { ringId: RING } }],
        sort: { key: 'patch.attention', dir: 'desc' },
      });
      expect(res.status).toBe(503);
      expect(await res.json()).not.toHaveProperty('read');
      expect(lines).toHaveLength(1);
      const { elapsedMs, ...line } = JSON.parse(lines[0]!);
      expect(line).toEqual({ event: 'device_list_query_timeout', read: 'page', cancelled: true, projections: ['patch'], sortKey: 'patch.attention' });
      expect(elapsedMs).toBeGreaterThanOrEqual(0);
      for (const text of ['secret', RING, ORG_A]) expect(lines[0]).not.toContain(text);
    });

    it('a custom field sort is logged without the field\'s name; no sort and no projection are empty', async () => {
      const custom = await logged(listQueryTimeout(undefined, 'counts'), { ...QUERY, sort: { key: 'custom.secret_field', dir: 'asc' } });
      expect(JSON.parse(custom.lines[0]!)).toMatchObject({ read: 'counts', cancelled: false, projections: [], sortKey: 'custom' });
      const plain = await logged(listQueryTimeout(), QUERY);
      expect(JSON.parse(plain.lines[0]!)).toMatchObject({ read: null, projections: [], sortKey: null });
    });

    it('any other refusal logs no such line', async () => {
      expect((await logged(deviceGroupNotFound(), QUERY)).lines).toEqual([]);
    });
  });

  it('an unexpected error is not turned into a list answer', async () => {
    run.impl = async () => { throw new Error('connection lost'); };
    const res = await post(QUERY);
    expect(res.status).toBe(500);
  });

  it('a scalar operand for in is 400 at its value, before any read (real service)', async () => {
    run.impl = null;
    const res = await post({ ...QUERY, filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'in', value: 'x' }] } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 0, 'value'] } });
  });
});
